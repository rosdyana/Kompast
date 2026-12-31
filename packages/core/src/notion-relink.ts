import { and, desc, eq, inArray, schema, sql, type Json } from "@kompast/db";
import type { AnyDb, Tx } from "./types";
import { id } from "./ids";
import { NotFoundError } from "./errors";
import type { AuthContext } from "./permissions";
import { pageImportTargetKey, requirePageImportTarget, type PageImportTarget } from "./import";

/**
 * "Fix links to Notion" for one docs space: a background pass that turns links
 * to Notion pages into mentions of the Kompast pages they were imported as.
 * One import_run row per request (source "notion", config.via "relink"), the
 * same outbox shape as the migrations: the request writes the row, and
 * apps/worker claims pending rows and does the work (packages/import's
 * notion-relink runner, editing each page's live document through
 * apps/collab). The report is that row's counts and notes.
 *
 * Every Notion migration run queues one for each space it imported into
 * (markNotionMigrationDone's caller), so re-running a migration after a fix
 * also repairs the links in pages it skipped.
 */

export interface NotionRelinkConfig {
  via: "relink";
  target: PageImportTarget;
}

export interface NotionRelinkCounts {
  pagesScanned: number;
  /** Pages with at least one link to Notion. */
  pagesWithLinks: number;
  pagesChanged: number;
  linksReplaced: number;
  /** Links to Notion pages that aren't in Kompast (in this space or Workspace): they stay as they are. */
  linksLeft: number;
  /** Pages with links the requester may not edit. Left alone. */
  pagesNotEditable: number;
}

export interface NotionRelinkRunView {
  id: string;
  status: "pending" | "running" | "completed" | "failed";
  target: PageImportTarget;
  counts: NotionRelinkCounts | null;
  /** One entry per page with links left on Notion: which page, and the Notion URLs. Capped. */
  notes: { page: string; pageId: string; error: string }[];
  /** Pages collab refused or failed to edit (left as they were), or the run's own failure (no page). Capped. */
  errors: { page?: string; pageId?: string; error: string }[];
  createdAt: string;
  completedAt: string | null;
}

/** A relink run claimed by the worker past this is taken to be abandoned (the worker died) and is claimed again. */
export const NOTION_RELINK_STALE_MS = 30 * 60_000;

function isRelinkConfig(raw: unknown): raw is NotionRelinkConfig {
  return !!raw && typeof raw === "object" && (raw as { via?: unknown }).via === "relink";
}

function toView(row: typeof schema.importRun.$inferSelect): NotionRelinkRunView {
  const config = row.config as unknown as NotionRelinkConfig;
  return {
    id: row.id,
    status: row.status,
    target: config.target,
    counts: (row.counts as unknown as NotionRelinkCounts | null) ?? null,
    notes: (row.notes as unknown as NotionRelinkRunView["notes"] | null) ?? [],
    errors: (row.errors as unknown as NotionRelinkRunView["errors"] | null) ?? [],
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

/**
 * Queues a relink run without a permission check, for callers that already
 * made one (the migration runner, as its creator, for the spaces it was
 * allowed to import into). A pending run for the same person and space is
 * reused rather than queued twice.
 */
export async function queueNotionRelink(tx: Tx, input: { organizationId: string; userId: string; target: PageImportTarget }): Promise<{ importRunId: string }> {
  const key = pageImportTargetKey(input.target, input.userId);
  const pending = await tx
    .select()
    .from(schema.importRun)
    .where(
      and(
        eq(schema.importRun.organizationId, input.organizationId),
        eq(schema.importRun.createdBy, input.userId),
        eq(schema.importRun.source, "notion"),
        eq(schema.importRun.status, "pending"),
        sql`${schema.importRun.config}->>'via' = 'relink'`,
      ),
    );
  const same = pending.find((row) => isRelinkConfig(row.config) && pageImportTargetKey(row.config.target, input.userId) === key);
  if (same) return { importRunId: same.id };

  const importRunId = id("imprun");
  await tx.insert(schema.importRun).values({
    id: importRunId,
    organizationId: input.organizationId,
    projectId: null,
    source: "notion",
    dryRun: false,
    config: { via: "relink", target: input.target } as unknown as Json,
    createdBy: input.userId,
  });
  return { importRunId };
}

/**
 * Asks for the links to Notion in one space to be fixed. The same rule as
 * importing into that space (requirePageImportTarget): Workspace needs a
 * workspace admin, a team space a team admin, and Private is the caller's own.
 */
export async function requestNotionRelink(tx: Tx, ctx: AuthContext, target: PageImportTarget): Promise<{ importRunId: string }> {
  await requirePageImportTarget(tx, ctx, target);
  return queueNotionRelink(tx, { organizationId: ctx.organizationId, userId: ctx.userId, target });
}

/** A relink run the caller asked for (RLS shows a run without a project to its creator only). */
export async function getNotionRelinkRun(tx: Tx, importRunId: string): Promise<NotionRelinkRunView> {
  const [row] = await tx.select().from(schema.importRun).where(eq(schema.importRun.id, importRunId));
  if (!row || !isRelinkConfig(row.config)) throw new NotFoundError("Relink run not found");
  return toView(row);
}

/** The caller's most recent relink run for a space, or null. */
export async function latestNotionRelinkRun(tx: Tx, ctx: AuthContext, target: PageImportTarget): Promise<NotionRelinkRunView | null> {
  const key = pageImportTargetKey(target, ctx.userId);
  const rows = await tx
    .select()
    .from(schema.importRun)
    .where(
      and(
        eq(schema.importRun.organizationId, ctx.organizationId),
        eq(schema.importRun.createdBy, ctx.userId),
        eq(schema.importRun.source, "notion"),
        sql`${schema.importRun.config}->>'via' = 'relink'`,
      ),
    )
    .orderBy(desc(schema.importRun.createdAt))
    .limit(20);
  const match = rows.find((row) => isRelinkConfig(row.config) && pageImportTargetKey(row.config.target, ctx.userId) === key);
  return match ? toView(match) : null;
}

export interface ClaimedNotionRelinkRun {
  id: string;
  organizationId: string;
  createdBy: string;
  target: PageImportTarget;
}

/**
 * Claims one pending relink run (or one a dead worker left running past
 * NOTION_RELINK_STALE_MS) and marks it running. `FOR UPDATE SKIP LOCKED`
 * keeps two workers off one run. Admin connection only: a system-wide scan
 * across every workspace. `onlyIds` scopes the claim, for tests that share
 * one database.
 */
export async function claimNotionRelinkRun(db: AnyDb, onlyIds?: string[]): Promise<ClaimedNotionRelinkRun | null> {
  const claimed = await db.execute<{ id: string }>(
    sql`update import_run
        set status = 'running', started_at = now()
        where id in (
          select id from import_run
          where source = 'notion'
            and config->>'via' = 'relink'
            and created_by is not null
            and (status = 'pending' or (status = 'running' and started_at < now() - (${NOTION_RELINK_STALE_MS}::int * interval '1 millisecond')))
            ${onlyIds ? sql`and id in (${sql.join(onlyIds.map((i) => sql`${i}`), sql`, `)})` : sql``}
          order by created_at
          limit 1
          for update skip locked
        )
        returning id`,
  );
  const runId = claimed[0]?.id;
  if (!runId) return null;
  const [row] = await db.select().from(schema.importRun).where(inArray(schema.importRun.id, [runId]));
  if (!row || !row.createdBy || !isRelinkConfig(row.config)) return null;
  return { id: row.id, organizationId: row.organizationId, createdBy: row.createdBy, target: row.config.target };
}
