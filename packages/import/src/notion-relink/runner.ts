import * as Y from "yjs";
import { and, eq, inArray, isNull, schema, type Json } from "@kompast/db";
import {
  canAccessPage,
  claimNotionRelinkRun,
  completeImportRun,
  DOC_FRAGMENT,
  failImportRun,
  findNotionLinkIds,
  linkEntities,
  notionLinkSpaceOf,
  requirePageImportTarget,
  resolveImportedNotionPages,
  type AnyDb,
  type AuthContext,
  type ClaimedNotionRelinkRun,
  type NotionRelinkCounts,
  type RelinkTarget,
  type Tx,
} from "@kompast/core";

/**
 * The worker side of "Fix links to Notion" (packages/core/src/notion-relink.ts).
 * For one claimed run: list the pages of the space as the person who asked
 * (their RLS view), find the stored docs that link to Notion, resolve each
 * Notion id to the page it was imported as (resolveImportedNotionPages: same
 * space, else Workspace), and have apps/collab make the edit on the live
 * document. Pages they may not edit are left alone. The stored state is only
 * read here, to find candidates: collab re-reads the live document before it
 * changes anything.
 */

export interface NotionRelinkApplyInput {
  pageId: string;
  userId: string;
  organizationId: string;
  targets: Record<string, RelinkTarget>;
}

export interface NotionRelinkRunnerDeps {
  /** Admin connection: the claim (a scan across every workspace) and recording a failure. */
  adminDb: AnyDb;
  /** Runs `fn` in a tenant-scoped transaction as `ctx.userId`. withAuthorizedTenant in production. */
  withTenantAs: <T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>) => Promise<T>;
  /** Makes the edit on the page's live document. The worker calls apps/collab (createCollabRelinkClient); tests apply it in process. */
  applyRelink: (input: NotionRelinkApplyInput) => Promise<{ replaced: number; mentionedPageIds: string[] }>;
  sleep?: (ms: number) => Promise<void>;
  /** Scopes the claim to these runs (tests sharing one database). */
  onlyIds?: string[];
}

/** Pages read per transaction while scanning. */
const SCAN_BATCH = 50;
/** Report notes kept (one per page with links left on Notion). */
const NOTE_LIMIT = 500;
/** Tries per page before collab counts as unreachable and the run fails. */
const APPLY_ATTEMPTS = 3;

interface PlannedEdit {
  pageId: string;
  title: string;
  targets: Map<string, RelinkTarget>;
}

/** Claims and processes one relink run. False when there was none to claim. */
export async function runNotionRelinkTick(deps: NotionRelinkRunnerDeps): Promise<boolean> {
  const run = await claimNotionRelinkRun(deps.adminDb, deps.onlyIds);
  if (!run) return false;
  try {
    await processRun(deps, run);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[worker] notion relink ${run.id} failed:`, err);
    await failImportRun(deps.adminDb, run.id, message);
  }
  return true;
}

function spaceFilter(run: ClaimedNotionRelinkRun) {
  const { target } = run;
  if (target === "private") return eq(schema.page.privateOwnerId, run.createdBy);
  if (target === "workspace") return and(isNull(schema.page.teamId), isNull(schema.page.privateOwnerId), isNull(schema.page.projectId));
  return and(eq(schema.page.teamId, target.team), isNull(schema.page.projectId));
}

function notionUrlOf(notionId: string): string {
  return `https://www.notion.so/${notionId.replace(/-/g, "")}`;
}

async function processRun(deps: NotionRelinkRunnerDeps, run: ClaimedNotionRelinkRun): Promise<void> {
  const ctx: AuthContext = { userId: run.createdBy, organizationId: run.organizationId };
  const counts: NotionRelinkCounts = { pagesScanned: 0, pagesWithLinks: 0, pagesChanged: 0, linksReplaced: 0, linksLeft: 0, pagesNotEditable: 0 };
  const notes: { page: string; pageId: string; error: string }[] = [];
  const edits: PlannedEdit[] = [];

  // Membership can change between the request and the run: the same check as the request, again.
  const pageIds = await deps.withTenantAs(ctx, async (tx) => {
    await requirePageImportTarget(tx, ctx, run.target);
    const rows = await tx
      .select({ id: schema.page.id })
      .from(schema.page)
      .where(and(eq(schema.page.organizationId, run.organizationId), isNull(schema.page.archivedAt), spaceFilter(run)));
    return rows.map((r) => r.id);
  });

  for (let i = 0; i < pageIds.length; i += SCAN_BATCH) {
    const batch = pageIds.slice(i, i + SCAN_BATCH);
    await deps.withTenantAs(ctx, async (tx) => {
      const rows = await tx
        .select({
          id: schema.page.id,
          title: schema.page.title,
          projectId: schema.page.projectId,
          teamId: schema.page.teamId,
          privateOwnerId: schema.page.privateOwnerId,
          state: schema.ydocState.state,
        })
        .from(schema.page)
        .innerJoin(schema.ydocState, eq(schema.ydocState.pageId, schema.page.id))
        .where(inArray(schema.page.id, batch));
      counts.pagesScanned += batch.length;
      for (const row of rows) {
        const doc = new Y.Doc();
        try {
          Y.applyUpdate(doc, row.state);
        } catch {
          continue;
        }
        const linked = findNotionLinkIds(doc.getXmlFragment(DOC_FRAGMENT));
        doc.destroy();
        if (linked.length === 0) continue;
        counts.pagesWithLinks++;
        if (!(await canAccessPage(tx, row.id, ctx, "edit"))) {
          counts.pagesNotEditable++;
          continue;
        }
        const resolved = await resolveImportedNotionPages(tx, run.organizationId, linked, notionLinkSpaceOf(row));
        // A link to the page itself would become a self-mention; leave it.
        for (const [notionId, target] of resolved) if (target.pageId === row.id) resolved.delete(notionId);
        const left = linked.filter((notionId) => !resolved.has(notionId));
        counts.linksLeft += left.length;
        const title = row.title || "Untitled";
        if (left.length > 0 && notes.length < NOTE_LIMIT) {
          notes.push({ page: title, pageId: row.id, error: `Links to Notion pages that aren't in Kompast: ${left.map(notionUrlOf).join(", ")}` });
        }
        if (resolved.size > 0) edits.push({ pageId: row.id, title, targets: resolved });
      }
    });
  }

  const errors: { page: string; pageId: string; error: string }[] = [];
  for (const edit of edits) {
    let result: { replaced: number; mentionedPageIds: string[] };
    try {
      result = await applyWithRetry(deps, { pageId: edit.pageId, userId: ctx.userId, organizationId: ctx.organizationId, targets: Object.fromEntries(edit.targets) });
    } catch (err) {
      // Collab answered but refused or failed this one page: report it and go on, so one bad page can't block the space.
      // Not reaching collab at all (network, timeout) still fails the run, in applyWithRetry.
      if (!(err instanceof CollabRelinkError)) throw err;
      if (errors.length < NOTE_LIMIT) errors.push({ page: edit.title, pageId: edit.pageId, error: `Links not changed: ${err.message} (${err.status})` });
      continue;
    }
    if (result.replaced > 0) {
      counts.pagesChanged++;
      counts.linksReplaced += result.replaced;
    }
    // Backlinks for the mentions, the same `link` rows the editor writes when a mention is inserted. Written whenever the
    // doc now mentions a target, not only when this call replaced something: a call that timed out after collab made
    // the edit is retried, and the retry finds nothing left to replace.
    const wanted = new Set([...edit.targets.values()].map((t) => t.pageId));
    const mentioned = result.mentionedPageIds.filter((pageId) => wanted.has(pageId));
    if (mentioned.length > 0) {
      await deps.withTenantAs(ctx, async (tx) => {
        for (const toId of mentioned) {
          await linkEntities(tx, { organizationId: ctx.organizationId, fromType: "page", fromId: edit.pageId, toType: "page", toId, kind: "mention" });
        }
      });
    }
  }

  await deps.withTenantAs(ctx, (tx) => completeImportRun(tx, run.id, counts as unknown as Json, errors as unknown as Json, notes as unknown as Json));
}

/**
 * Calls collab for one page, retrying what may pass on a second try (a 5xx, a dropped connection, a timeout). A page
 * that went away since the scan (404) is skipped. Another 4xx, or a 5xx that persists, throws CollabRelinkError for the
 * caller to report on that page. Not reaching collab at all, after the retries, throws a plain Error that fails the run.
 */
async function applyWithRetry(deps: NotionRelinkRunnerDeps, input: NotionRelinkApplyInput) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= APPLY_ATTEMPTS; attempt++) {
    try {
      return await deps.applyRelink(input);
    } catch (err) {
      if (err instanceof CollabRelinkError && err.status === 404) return { replaced: 0, mentionedPageIds: [] };
      if (err instanceof CollabRelinkError && err.status < 500) throw err;
      lastError = err;
      if (attempt < APPLY_ATTEMPTS) await sleep(attempt * 2000);
    }
  }
  if (lastError instanceof CollabRelinkError) throw lastError;
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Couldn't reach the collaboration server to edit the pages (${detail}). Pages before that point were changed; run it again once collab is up.`);
}

/** A non-2xx answer from collab's relink route. */
export class CollabRelinkError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CollabRelinkError";
  }
}

/**
 * The worker's applyRelink: POSTs to apps/collab's internal route with a
 * short-lived token signed for this one page and purpose.
 */
export function createCollabRelinkClient(options: {
  baseUrl: string;
  signToken: (payload: { purpose: "notion-relink"; userId: string; organizationId: string; pageId: string }) => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): NotionRelinkRunnerDeps["applyRelink"] {
  const fetchFn = options.fetch ?? fetch;
  return async (input) => {
    const token = options.signToken({ purpose: "notion-relink", userId: input.userId, organizationId: input.organizationId, pageId: input.pageId });
    const res = await fetchFn(`${options.baseUrl}/internal/notion-relink`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ pageId: input.pageId, targets: input.targets }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { replaced?: number; mentionedPageIds?: string[]; error?: string };
    if (!res.ok) throw new CollabRelinkError(res.status, body.error ?? `collab answered ${res.status}`);
    return { replaced: body.replaced ?? 0, mentionedPageIds: body.mentionedPageIds ?? [] };
  };
}
