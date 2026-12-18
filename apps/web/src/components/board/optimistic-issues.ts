import { useCallback } from "react";
import { useRouter } from "@tanstack/react-router";
import { compareRankedCards, rankBetween, spreadTiedRanks, type RankedCard } from "@kompast/core/rank";
import { createOptimisticStore, createSaveQueue } from "@/lib/optimistic";
import { invalidateContent } from "@/lib/invalidate-content";

/**
 * Edits to issues, shown before the server answers (see lib/optimistic.ts for
 * when they go away). One store and one save queue serve the board, the table
 * and the issue page, so an edit made on one is visible on the others and the
 * server sees edits in the order they were made.
 *
 * Every function here is pure and mirrors what packages/core does, so a card
 * lands where the server will put it. Applying a change to data that already
 * contains it is harmless.
 */

export interface IssuePatch {
  title?: string;
  assigneeId?: string | null;
  priority?: string;
  typeId?: string;
  epicId?: string | null;
  storyPoints?: number | null;
  dueDate?: Date | null;
  startDate?: Date | null;
  labels?: string[];
  /** Merged into the issue's custom fields, key by key, like the server. */
  customFields?: Record<string, unknown>;
  sprintId?: string | null;
}

export type IssueChange =
  | { kind: "patch"; issueId: string; patch: IssuePatch }
  /** `beforeIssueId` is the card above the drop spot (predecessor), `afterIssueId` the card below. */
  | { kind: "move"; issueId: string; toStatusId: string; beforeIssueId?: string; afterIssueId?: string; assigneeId?: string | null; movedAt?: Date }
  | { kind: "bulkMove"; issueIds: string[]; toStatusId: string; position: "top" | "bottom"; edgeIssueId?: string; movedAt?: Date }
  | { kind: "archive"; issueId: string }
  | { kind: "tableView"; viewId: string; config: unknown }
  | { kind: "sprintRank"; sprintId: string; issueId: string; beforeIssueId?: string; afterIssueId?: string };

interface RankedIssue extends RankedCard {
  statusId: string;
}
interface ColumnShape {
  statusIds: string[];
  issues: RankedIssue[];
}
export interface BoardShape {
  columns: ColumnShape[];
  tableView?: { id: string; config: unknown };
  users?: { id: string; name: string }[];
  orgMembers?: { userId: string; name: string }[];
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) return a != null && b != null && new Date(a as Date).getTime() === new Date(b as Date).getTime();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
  return false;
};

/** `issue` with the patch's fields. Fields the issue doesn't carry (a board card has no startDate) are skipped. */
function patchFields<T extends object>(issue: T, patch: IssuePatch): T {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || !(key in issue)) continue;
    const current = (issue as Record<string, unknown>)[key];
    if (key === "customFields") {
      const merged = { ...(current as Record<string, unknown> | null), ...(value as Record<string, unknown>) };
      const before = (current ?? {}) as Record<string, unknown>;
      const keys = Object.keys(merged);
      if (keys.length !== Object.keys(before).length || keys.some((k) => !sameValue(merged[k], before[k]))) next[key] = merged;
    } else if (!sameValue(current, value)) next[key] = value;
  }
  return Object.keys(next).length === 0 ? issue : { ...issue, ...next };
}

/** `list.map(fn)`, or `list` itself when no item changed. */
function mapKeep<T>(list: T[], fn: (item: T) => T): T[] {
  const next = list.map(fn);
  return next.every((item, i) => item === list[i]) ? list : next;
}

/** The rank the server's moveIssue/reorderSprintIssue computes; null if it can't (rankBetween throws on crossed neighbours), and the caller keeps the old one. */
function newRank(before: string | null | undefined, after: string | null | undefined): string | null {
  try {
    return rankBetween(before ?? null, after ?? null);
  } catch {
    return null;
  }
}

function place<C extends ColumnShape>(
  columns: C[],
  m: { issueId: string; toStatusId: string; beforeIssueId?: string; afterIssueId?: string; assigneeId?: string | null; movedAt: Date },
): C[] {
  // Like the server: cards with equal ranks are told apart before one lands between them.
  if (m.beforeIssueId && m.afterIssueId) {
    const all = columns.flatMap((c) => c.issues);
    const tied = all.find((i) => i.id === m.beforeIssueId)?.rank;
    if (tied !== undefined && tied === all.find((i) => i.id === m.afterIssueId)?.rank) {
      const spread = spreadTiedRanks(all, tied);
      columns = columns.map((c) => ({ ...c, issues: c.issues.map((i) => (spread.has(i.id) ? { ...i, rank: spread.get(i.id)! } : i)) }));
    }
  }
  const ranks = new Map<string, string>();
  let issue: RankedIssue | undefined;
  let from: C | undefined;
  for (const col of columns) {
    for (const i of col.issues) {
      ranks.set(i.id, i.rank);
      if (i.id === m.issueId) {
        issue = i;
        from = col;
      }
    }
  }
  const target = columns.find((c) => c.statusIds.includes(m.toStatusId));
  if (!issue || !from || !target) return columns;

  const moved: RankedIssue & Record<string, unknown> = {
    ...issue,
    statusId: m.toStatusId,
    rank: newRank(m.beforeIssueId ? ranks.get(m.beforeIssueId) : null, m.afterIssueId ? ranks.get(m.afterIssueId) : null) ?? issue.rank,
  };
  if (m.assigneeId !== undefined) moved.assigneeId = m.assigneeId;
  // The stuck badge counts from here.
  if (issue.statusId !== m.toStatusId) moved.statusEnteredAt = m.movedAt;

  return columns.map((c) => {
    if (c !== target && c !== from) return c;
    const rest = c.issues.filter((i) => i.id !== m.issueId);
    return { ...c, issues: c === target ? [...rest, moved].sort(compareRankedCards) : rest };
  });
}

function addKnownAssignees<B extends BoardShape>(board: B, ids: string[]): B {
  if (!board.users || !board.orgMembers || ids.length === 0) return board;
  const known = new Set(board.users.map((u) => u.id));
  const add = [...new Set(ids)].filter((id) => !known.has(id)).flatMap((id) => {
    const member = board.orgMembers!.find((m) => m.userId === id);
    return member ? [{ id, name: member.name }] : [];
  });
  return add.length === 0 ? board : { ...board, users: [...board.users, ...add] };
}

/** Board data (columns, saved view) with the changes drawn on it. Returns `board` itself when nothing applies. */
export function applyIssueChangesToBoard<B extends BoardShape>(board: B, changes: IssueChange[], now: Date = new Date()): B {
  let columns = board.columns;
  let tableView = board.tableView;
  const assignees: string[] = [];
  for (const c of changes) {
    if (c.kind === "patch") {
      if (c.patch.assigneeId) assignees.push(c.patch.assigneeId);
      columns = mapKeep(columns, (col) => {
        const at = col.issues.findIndex((i) => i.id === c.issueId);
        if (at < 0) return col;
        const next = patchFields(col.issues[at]!, c.patch);
        return next === col.issues[at] ? col : { ...col, issues: col.issues.map((i, k) => (k === at ? next : i)) };
      });
    } else if (c.kind === "move") {
      if (c.assigneeId) assignees.push(c.assigneeId);
      columns = place(columns, { ...c, movedAt: c.movedAt ?? now });
    } else if (c.kind === "bulkMove") {
      // The server moves one card at a time, each reading the ranks the previous one wrote.
      const ids = [...new Set(c.issueIds)];
      const edgeIssueId = c.edgeIssueId && ids.includes(c.edgeIssueId) ? undefined : c.edgeIssueId;
      const base = { toStatusId: c.toStatusId, movedAt: c.movedAt ?? now };
      if (c.position === "bottom") {
        let prev = edgeIssueId;
        for (const issueId of ids) {
          columns = place(columns, { ...base, issueId, beforeIssueId: prev });
          prev = issueId;
        }
      } else {
        let next = edgeIssueId;
        for (const issueId of [...ids].reverse()) {
          columns = place(columns, { ...base, issueId, afterIssueId: next });
          next = issueId;
        }
      }
    } else if (c.kind === "archive") {
      columns = mapKeep(columns, (col) => (col.issues.some((i) => i.id === c.issueId) ? { ...col, issues: col.issues.filter((i) => i.id !== c.issueId) } : col));
    } else if (c.kind === "tableView") {
      if (tableView && tableView.id === c.viewId) tableView = { ...tableView, config: c.config };
    }
  }
  if (columns === board.columns && tableView === board.tableView) return board;
  return addKnownAssignees({ ...board, columns, tableView }, assignees);
}

interface IssueDetailShape {
  issue: { id: string; statusId: string; typeId: string; epicId: string | null };
  type?: unknown;
  status?: unknown;
  epic?: unknown;
  allTypes: { id: string }[];
  statuses: { id: string }[];
  candidateEpics: { id: string; keySeq: number; title: string }[];
}

/** One issue's page data with the changes to that issue drawn on it, including what is looked up from its fields (type, status, epic). */
export function applyIssueChangesToDetail<D extends IssueDetailShape>(data: D, changes: IssueChange[]): D {
  const id = data.issue.id;
  let issue = data.issue as D["issue"] & Record<string, unknown>;
  for (const c of changes) {
    if (c.kind === "patch" && c.issueId === id) issue = patchFields(issue, c.patch);
    else if (c.kind === "move" && c.issueId === id) {
      if (data.statuses.some((s) => s.id === c.toStatusId) && issue.statusId !== c.toStatusId) issue = { ...issue, statusId: c.toStatusId };
      if (c.assigneeId !== undefined) issue = patchFields(issue, { assigneeId: c.assigneeId });
    } else if (c.kind === "bulkMove" && c.issueIds.includes(id) && data.statuses.some((s) => s.id === c.toStatusId) && issue.statusId !== c.toStatusId) {
      issue = { ...issue, statusId: c.toStatusId };
    }
  }
  if (issue === data.issue) return data;
  const next = { ...data, issue } as D & Record<string, unknown>;
  if (issue.typeId !== data.issue.typeId) next.type = data.allTypes.find((t) => t.id === issue.typeId) ?? data.type;
  if (issue.statusId !== data.issue.statusId) next.status = data.statuses.find((s) => s.id === issue.statusId) ?? data.status;
  if (issue.epicId !== data.issue.epicId) {
    const epic = issue.epicId ? data.candidateEpics.find((e) => e.id === issue.epicId) : undefined;
    next.epic = epic ? { id: epic.id, keySeq: epic.keySeq, title: epic.title } : null;
  }
  return next;
}

/** The sprint's rows with manual drags drawn on them. Rows keep their order; the table sorts by rank. */
export function applyIssueChangesToSprintRanks<T extends { id: string; sprintRank: string | null }>(rows: T[], sprintId: string, changes: IssueChange[]): T[] {
  let out = rows;
  for (const c of changes) {
    if (c.kind !== "sprintRank" || c.sprintId !== sprintId) continue;
    const row = out.find((r) => r.id === c.issueId);
    if (!row) continue;
    const rankOf = (issueId: string | undefined) => (issueId ? (out.find((r) => r.id === issueId)?.sprintRank ?? null) : null);
    const rank = newRank(rankOf(c.beforeIssueId), rankOf(c.afterIssueId));
    if (rank === null || rank === row.sprintRank) continue;
    out = out.map((r) => (r.id === c.issueId ? { ...r, sprintRank: rank } : r));
  }
  return out;
}

interface Neighbours {
  /** The card above the landing spot (predecessor). */
  beforeIssueId?: string;
  /** The card below it (successor). */
  afterIssueId?: string;
}

/**
 * The neighbours to send for a card landing right above or below `anchorId`.
 * `column` is the target column's whole list in display order (cards hidden by
 * a filter, swimlane or sprint too), so the card keeps its place when they show.
 */
export function cardDropNeighbours(column: { id: string }[], draggedId: string, anchorId: string, placement: "above" | "below"): Neighbours {
  const others = column.filter((i) => i.id !== draggedId);
  const at = others.findIndex((i) => i.id === anchorId);
  if (at < 0) return {};
  return placement === "above"
    ? { beforeIssueId: others[at - 1]?.id, afterIssueId: anchorId }
    : { beforeIssueId: anchorId, afterIssueId: others[at + 1]?.id };
}

/**
 * Where a card dropped on another one lands, the same rule as the table: below
 * a card further down in its own cell, above any other card.
 */
export function cardDropPlacement(cell: { id: string }[], draggedId: string, anchorId: string): "above" | "below" {
  const from = cell.findIndex((i) => i.id === draggedId);
  return from >= 0 && cell.findIndex((i) => i.id === anchorId) > from ? "below" : "above";
}

/**
 * Neighbours for a card sent to the top or bottom of a column: `edgeId` is the
 * first (top) or last (bottom) card the user sees. None means an empty cell.
 */
export function columnEdgeNeighbours(column: { id: string }[], draggedId: string, position: "top" | "bottom", edgeId: string | undefined): Neighbours {
  if (!edgeId) return {};
  return cardDropNeighbours(column, draggedId, edgeId, position === "top" ? "above" : "below");
}

const store = createOptimisticStore<IssueChange>();
const queue = createSaveQueue();

/** The changes a load with this `loadSeq` doesn't contain yet. */
export const useIssueChanges = store.useMissing;

/** Reloads asked for by saves still in the queue; they run once it drains. */
const extraReloads = new Set<() => unknown>();

/**
 * Draws the changes now, runs the request after any earlier one, takes the
 * changes back and rethrows if it fails. When nothing else is queued, reloads
 * the pages' data in the background (nothing waits for it). `reload` adds a
 * reload of data kept outside the router (the sprint table's ranks).
 */
export async function saveIssueChanges<T>(
  router: Parameters<typeof invalidateContent>[0],
  changes: IssueChange | IssueChange[],
  run: () => Promise<T>,
  opts: { reload?: () => unknown } = {},
): Promise<T> {
  const stamp = (c: IssueChange): IssueChange => ((c.kind === "move" || c.kind === "bulkMove") && !c.movedAt ? { ...c, movedAt: new Date() } : c);
  const shown = (Array.isArray(changes) ? changes : [changes]).map((c) => store.show(stamp(c)));
  if (opts.reload) extraReloads.add(opts.reload);
  try {
    const result = await queue.enqueue(run);
    shown.forEach((s) => s.confirm());
    return result;
  } catch (err) {
    shown.forEach((s) => s.drop());
    throw err;
  } finally {
    if (!queue.hasMore()) {
      void invalidateContent(router);
      const reloads = [...extraReloads];
      extraReloads.clear();
      for (const r of reloads) void Promise.resolve().then(r).catch(() => undefined);
    }
  }
}

/** `save(change, run)`, see saveIssueChanges. */
export function useIssueSaves() {
  const router = useRouter();
  return useCallback(
    <T>(changes: IssueChange | IssueChange[], run: () => Promise<T>, opts?: { reload?: () => unknown }) => saveIssueChanges(router, changes, run, opts),
    [router],
  );
}
