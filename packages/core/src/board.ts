import { and, asc, desc, eq, inArray, isNull, ne, schema } from "@kompast/db";
import type { Tx } from "./types";
import { getChecklistSummaries } from "./checklist";
import { InvalidInputError } from "./errors";

/**
 * Board data shaped for the kanban UI: columns in display order, each with
 * its issues in rank order. One query per table, joined in memory — the
 * board itself is small (columns: tens, issues: hundreds) so this reads
 * far more clearly than one deep SQL join and is cheap enough not to matter.
 */
export async function getBoard(tx: Tx, boardId: string) {
  const columns = await tx
    .select()
    .from(schema.boardColumn)
    .where(eq(schema.boardColumn.boardId, boardId))
    .orderBy(asc(schema.boardColumn.order));

  if (columns.length === 0) return { columns: [] };

  const columnStatuses = await tx
    .select()
    .from(schema.boardColumnStatus)
    .where(
      inArray(
        schema.boardColumnStatus.boardColumnId,
        columns.map((c) => c.id),
      ),
    );

  const statusIds = columnStatuses.map((cs) => cs.workflowStatusId);
  const statusToColumn = new Map(columnStatuses.map((cs) => [cs.workflowStatusId, cs.boardColumnId]));

  const issues =
    statusIds.length > 0
      ? await tx
          .select({
            id: schema.issue.id,
            keySeq: schema.issue.keySeq,
            projectId: schema.issue.projectId,
            statusId: schema.issue.statusId,
            typeId: schema.issue.typeId,
            title: schema.issue.title,
            assigneeId: schema.issue.assigneeId,
            epicId: schema.issue.epicId,
            priority: schema.issue.priority,
            storyPoints: schema.issue.storyPoints,
            dueDate: schema.issue.dueDate,
            rank: schema.issue.rank,
            labels: schema.issue.labels,
            customFields: schema.issue.customFields,
            createdAt: schema.issue.createdAt,
          })
          .from(schema.issue)
          .where(and(inArray(schema.issue.statusId, statusIds), isNull(schema.issue.archivedAt)))
          // Same tie-break as compareRankedCards, so cards with equal ranks keep their place between loads.
          .orderBy(asc(schema.issue.rank), asc(schema.issue.keySeq))
      : [];

  const checklists = await getChecklistSummaries(
    tx,
    issues.map((i) => i.id),
  );
  // Only the stuck badge reads statusEnteredAt, and it needs a threshold on the column.
  // Done issues pile up, so without one they skip the history lookup.
  const statusCategory = new Map<string, string>();
  if (statusIds.length > 0) {
    const rows = await tx
      .select({ id: schema.workflowStatus.id, category: schema.workflowStatus.category })
      .from(schema.workflowStatus)
      .where(inArray(schema.workflowStatus.id, statusIds));
    for (const r of rows) statusCategory.set(r.id, r.category);
  }
  const stuckColumns = new Set(columns.filter((c) => c.stuckAfterDays !== null).map((c) => c.id));
  const needsEnteredAt = issues.filter((i) => statusCategory.get(i.statusId) !== "done" || stuckColumns.has(statusToColumn.get(i.statusId) ?? ""));
  const statusEntered = await getStatusEnteredAt(
    tx,
    needsEnteredAt.map((i) => i.id),
  );
  const withChecklist = issues.map((i) => ({
    ...i,
    checklist: checklists.get(i.id) ?? null,
    // Latest status-history row, else the issue's creation time (a never-moved issue has no status row).
    statusEnteredAt: statusEntered.get(i.id) ?? i.createdAt,
  }));

  const issuesByColumn = new Map<string, typeof withChecklist>();
  for (const issue of withChecklist) {
    const columnId = statusToColumn.get(issue.statusId);
    if (!columnId) continue;
    const bucket = issuesByColumn.get(columnId) ?? [];
    bucket.push(issue);
    issuesByColumn.set(columnId, bucket);
  }

  return {
    columns: columns.map((col) => ({
      ...col,
      statusIds: columnStatuses.filter((cs) => cs.boardColumnId === col.id).map((cs) => cs.workflowStatusId),
      issues: issuesByColumn.get(col.id) ?? [],
    })),
  };
}

/**
 * When each issue last entered its current status: the newest `status`
 * history row per issue. Issues with no status row (never moved) are absent
 * from the map — the caller falls back to createdAt, as does any issue the
 * caller left out of `issueIds`. Backdated rows from recordHistoricalStatusChange
 * count, since they are real history.
 */
async function getStatusEnteredAt(tx: Tx, issueIds: string[]): Promise<Map<string, Date>> {
  const map = new Map<string, Date>();
  if (issueIds.length === 0) return map;
  const rows = await tx
    .selectDistinctOn([schema.issueHistory.issueId], {
      issueId: schema.issueHistory.issueId,
      createdAt: schema.issueHistory.createdAt,
    })
    .from(schema.issueHistory)
    .where(and(inArray(schema.issueHistory.issueId, issueIds), eq(schema.issueHistory.field, "status")))
    .orderBy(schema.issueHistory.issueId, desc(schema.issueHistory.createdAt));
  for (const row of rows) map.set(row.issueId, row.createdAt);
  return map;
}

/** Stuck-card threshold for a board column (days in the same status); mirrored as literals in apps/web's board-columns server fn. */
export const STUCK_AFTER_DAYS_RANGE = { min: 1, max: 365 } as const;

/**
 * The status a backlog issue moves into when pulled into a sprint: the
 * first non-backlog column on this board (board_column.order), and the
 * first status mapped to it. Mirrors the UI's own `columns.find(c =>
 * !c.isBacklog)` heuristic (apps/web's Board tab) so client and server
 * never disagree about what "the active column" means.
 */
export async function getDefaultActiveStatusId(tx: Tx, boardId: string): Promise<string | null> {
  const [column] = await tx
    .select({ id: schema.boardColumn.id })
    .from(schema.boardColumn)
    .where(and(eq(schema.boardColumn.boardId, boardId), eq(schema.boardColumn.isBacklog, false)))
    .orderBy(asc(schema.boardColumn.order))
    .limit(1);
  if (!column) return null;

  const [status] = await tx
    .select({ workflowStatusId: schema.boardColumnStatus.workflowStatusId })
    .from(schema.boardColumnStatus)
    .where(eq(schema.boardColumnStatus.boardColumnId, column.id))
    .limit(1);
  return status?.workflowStatusId ?? null;
}

/**
 * board/board_column/board_column_status have NO RLS (a pre-existing gap —
 * see packages/db/rls.sql, absent from its enable list). Every function
 * below does its own explicit ownership join (column -> board -> project)
 * before writing — not optional defense-in-depth, the only thing stopping
 * a caller who legitimately administers project A from mutating a column
 * belonging to project B by guessing/enumerating a columnId.
 */
async function requireColumnInProject(tx: Tx, columnId: string, projectId: string): Promise<void> {
  const [row] = await tx
    .select({ id: schema.boardColumn.id })
    .from(schema.boardColumn)
    .innerJoin(schema.board, eq(schema.board.id, schema.boardColumn.boardId))
    .where(and(eq(schema.boardColumn.id, columnId), eq(schema.board.projectId, projectId)))
    .limit(1);
  if (!row) throw new Error(`Column ${columnId} not found in project ${projectId}`);
}

export interface UpdateBoardColumnInput {
  projectId: string;
  columnId: string;
  name?: string;
  color?: string;
  /** undefined = leave unchanged; null = clear to unlimited ("∞" in the UI) */
  wipLimit?: number | null;
  /** undefined = leave unchanged; null = off (no stuck highlighting); 1–365 days otherwise. */
  stuckAfterDays?: number | null;
}

export async function updateBoardColumn(tx: Tx, input: UpdateBoardColumnInput): Promise<void> {
  await requireColumnInProject(tx, input.columnId, input.projectId);
  const set: Partial<{ name: string; color: string; wipLimit: number | null; stuckAfterDays: number | null }> = {};
  if (input.name !== undefined) set.name = input.name;
  if (input.color !== undefined) set.color = input.color;
  if (input.wipLimit !== undefined) set.wipLimit = input.wipLimit;
  if (input.stuckAfterDays !== undefined) {
    const n = input.stuckAfterDays;
    if (n !== null && (!Number.isInteger(n) || n < STUCK_AFTER_DAYS_RANGE.min || n > STUCK_AFTER_DAYS_RANGE.max)) {
      throw new InvalidInputError(`stuckAfterDays must be a whole number from ${STUCK_AFTER_DAYS_RANGE.min} to ${STUCK_AFTER_DAYS_RANGE.max}`);
    }
    set.stuckAfterDays = n;
  }
  if (Object.keys(set).length === 0) return;
  await tx.update(schema.boardColumn).set(set).where(eq(schema.boardColumn.id, input.columnId));
}

export interface DeleteBoardColumnInput {
  projectId: string;
  columnId: string;
}

/**
 * "todo" is deliberately NOT in this set, even though the spec's own
 * wording ("any of the three required categories") might suggest it
 * should be: the Backlog column permanently covers "todo" by design (it
 * can never be deleted, see the isBacklog check below) and is the only
 * thing that needs to. Adding "todo" here would make the "other columns"
 * check below (which deliberately excludes Backlog — see its own comment)
 * incorrectly block deleting any OTHER, ordinary "todo"-category column
 * (e.g. the default seed's "To Do"), which must stay freely deletable.
 */
const REQUIRED_CATEGORIES = new Set(["in_progress", "done"]);

/**
 * Never touches an issue row (matches this file's own getBoard comment:
 * "reordering or renaming a column never touches an issue row"). "Tickets
 * return to Backlog" is implemented by repointing board_column_status rows
 * from the doomed column to the board's Backlog column — one UPDATE,
 * independent of ticket count, leaving issue.statusId/history/burndown
 * completely untouched.
 */
export async function deleteBoardColumn(tx: Tx, input: DeleteBoardColumnInput): Promise<void> {
  const [column] = await tx
    .select({ id: schema.boardColumn.id, boardId: schema.boardColumn.boardId, isBacklog: schema.boardColumn.isBacklog })
    .from(schema.boardColumn)
    .innerJoin(schema.board, eq(schema.board.id, schema.boardColumn.boardId))
    .where(and(eq(schema.boardColumn.id, input.columnId), eq(schema.board.projectId, input.projectId)))
    .limit(1);
  if (!column) throw new Error(`Column ${input.columnId} not found in project ${input.projectId}`);
  if (column.isBacklog) throw new Error("The Backlog column cannot be deleted");

  const thisColumnStatusRows = await tx
    .select({ workflowStatusId: schema.boardColumnStatus.workflowStatusId })
    .from(schema.boardColumnStatus)
    .where(eq(schema.boardColumnStatus.boardColumnId, input.columnId));

  if (thisColumnStatusRows.length > 0) {
    const thisStatuses = await tx
      .select({ category: schema.workflowStatus.category })
      .from(schema.workflowStatus)
      .where(inArray(schema.workflowStatus.id, thisColumnStatusRows.map((r) => r.workflowStatusId)));
    const categoriesHere = [...new Set(thisStatuses.map((s) => s.category))].filter((c) => REQUIRED_CATEGORIES.has(c));

    if (categoriesHere.length > 0) {
      // Backlog is deliberately excluded from "other" coverage: it's the
      // fallback/orphan bucket for the todo category (this same function's
      // own reassignment step folds a deleted column's statuses onto it),
      // and must never silently satisfy a DIFFERENT required category's
      // presence — the user asked for backlog/in_progress/done as three
      // distinct, always-present columns, not one that can absorb another.
      const otherColumnStatusRows = await tx
        .select({ workflowStatusId: schema.boardColumnStatus.workflowStatusId })
        .from(schema.boardColumnStatus)
        .innerJoin(schema.boardColumn, eq(schema.boardColumn.id, schema.boardColumnStatus.boardColumnId))
        .where(
          and(
            eq(schema.boardColumn.boardId, column.boardId),
            ne(schema.boardColumnStatus.boardColumnId, input.columnId),
            eq(schema.boardColumn.isBacklog, false),
          ),
        );
      const otherCategories =
        otherColumnStatusRows.length > 0
          ? new Set(
              (
                await tx
                  .select({ category: schema.workflowStatus.category })
                  .from(schema.workflowStatus)
                  .where(inArray(schema.workflowStatus.id, otherColumnStatusRows.map((r) => r.workflowStatusId)))
              ).map((s) => s.category),
            )
          : new Set<string>();

      for (const category of categoriesHere) {
        if (!otherCategories.has(category)) {
          throw new Error(`Cannot delete the last column mapped to the "${category}" category`);
        }
      }
    }
  }

  const [backlog] = await tx
    .select({ id: schema.boardColumn.id })
    .from(schema.boardColumn)
    .where(and(eq(schema.boardColumn.boardId, column.boardId), eq(schema.boardColumn.isBacklog, true)))
    .limit(1);
  if (!backlog) throw new Error(`Board ${column.boardId} has no Backlog column`);

  await tx
    .update(schema.boardColumnStatus)
    .set({ boardColumnId: backlog.id })
    .where(eq(schema.boardColumnStatus.boardColumnId, input.columnId));
  await tx.delete(schema.boardColumn).where(eq(schema.boardColumn.id, input.columnId));
}

/**
 * Standup column filters, stored on board.standup_settings. Empty list = the
 * default rule for that section. Ids of deleted columns may linger in storage;
 * readers (getStandupDigest, the standup dialog) ignore ids that no longer exist.
 */
export interface StandupSettings {
  didColumnIds: string[];
  todayColumnIds: string[];
}

/** Tolerant reader for the raw jsonb: anything that isn't an array of strings reads as []. */
export function parseStandupSettings(json: unknown): StandupSettings {
  const obj = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  const strings = (v: unknown): string[] => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : []);
  return { didColumnIds: strings(obj.didColumnIds), todayColumnIds: strings(obj.todayColumnIds) };
}

export interface UpdateBoardSettingsInput {
  projectId: string;
  boardId: string;
  newIssuePosition?: "top" | "bottom";
  /** Cards a swimlane shows before it scrolls on its own; 1–50. */
  swimlaneMaxCards?: number;
  /** Standup "Did" filter: column ids whose status moves count. [] clears it. */
  standupDidColumnIds?: string[];
  /** Standup "Today" filter: column ids whose assigned issues are listed. [] clears it. */
  standupTodayColumnIds?: string[];
}

export const SWIMLANE_MAX_CARDS_RANGE = { min: 1, max: 50 } as const;

/** Deduped column ids; every one must be a column on this board. */
async function validateStandupColumnIds(tx: Tx, boardId: string, requested: string[]): Promise<string[]> {
  const ids = [...new Set(requested)];
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: schema.boardColumn.id })
    .from(schema.boardColumn)
    .where(and(eq(schema.boardColumn.boardId, boardId), inArray(schema.boardColumn.id, ids)));
  const found = new Set(rows.map((r) => r.id));
  const bad = ids.filter((id) => !found.has(id));
  if (bad.length > 0) throw new InvalidInputError(`Standup column ids not on this board: ${bad.join(", ")}`);
  return ids;
}

export async function updateBoardSettings(tx: Tx, input: UpdateBoardSettingsInput): Promise<void> {
  const [board] = await tx
    .select({ id: schema.board.id, standupSettings: schema.board.standupSettings })
    .from(schema.board)
    .where(and(eq(schema.board.id, input.boardId), eq(schema.board.projectId, input.projectId)))
    .limit(1);
  if (!board) throw new Error(`Board ${input.boardId} not found in project ${input.projectId}`);

  const set: Partial<{ newIssuePosition: "top" | "bottom"; swimlaneMaxCards: number; standupSettings: { didColumnIds: string[]; todayColumnIds: string[] } }> = {};
  if (input.newIssuePosition !== undefined) set.newIssuePosition = input.newIssuePosition;
  if (input.swimlaneMaxCards !== undefined) {
    const n = input.swimlaneMaxCards;
    if (!Number.isInteger(n) || n < SWIMLANE_MAX_CARDS_RANGE.min || n > SWIMLANE_MAX_CARDS_RANGE.max) {
      throw new InvalidInputError(`swimlaneMaxCards must be a whole number from ${SWIMLANE_MAX_CARDS_RANGE.min} to ${SWIMLANE_MAX_CARDS_RANGE.max}`);
    }
    set.swimlaneMaxCards = n;
  }
  if (input.standupDidColumnIds !== undefined || input.standupTodayColumnIds !== undefined) {
    // Merge: only the list(s) provided are overwritten; the other keeps its stored value.
    const current = parseStandupSettings(board.standupSettings);
    const next: StandupSettings = { ...current };
    if (input.standupDidColumnIds !== undefined) {
      next.didColumnIds = await validateStandupColumnIds(tx, input.boardId, input.standupDidColumnIds);
    }
    if (input.standupTodayColumnIds !== undefined) {
      next.todayColumnIds = await validateStandupColumnIds(tx, input.boardId, input.standupTodayColumnIds);
    }
    set.standupSettings = { didColumnIds: next.didColumnIds, todayColumnIds: next.todayColumnIds };
  }
  if (Object.keys(set).length === 0) return;
  await tx.update(schema.board).set(set).where(eq(schema.board.id, input.boardId));
}

export interface ReorderBoardColumnsInput {
  projectId: string;
  boardId: string;
  /** Full new order for every column on this board; must include exactly the board's current column-id set. */
  orderedColumnIds: string[];
}

export async function reorderBoardColumns(tx: Tx, input: ReorderBoardColumnsInput): Promise<void> {
  const [board] = await tx
    .select({ id: schema.board.id })
    .from(schema.board)
    .where(and(eq(schema.board.id, input.boardId), eq(schema.board.projectId, input.projectId)))
    .limit(1);
  if (!board) throw new Error(`Board ${input.boardId} not found in project ${input.projectId}`);

  const columns = await tx
    .select({ id: schema.boardColumn.id, isBacklog: schema.boardColumn.isBacklog })
    .from(schema.boardColumn)
    .where(eq(schema.boardColumn.boardId, input.boardId));

  const currentIds = new Set(columns.map((c) => c.id));
  const requestedIds = new Set(input.orderedColumnIds);
  if (currentIds.size !== requestedIds.size || [...currentIds].some((id) => !requestedIds.has(id))) {
    throw new Error("orderedColumnIds must include exactly the board's current columns, no more and no less");
  }

  const backlogId = columns.find((c) => c.isBacklog)?.id;
  if (backlogId && input.orderedColumnIds[0] !== backlogId) {
    throw new Error("The Backlog column must stay first");
  }

  for (const [index, columnId] of input.orderedColumnIds.entries()) {
    await tx.update(schema.boardColumn).set({ order: index }).where(eq(schema.boardColumn.id, columnId));
  }
}
