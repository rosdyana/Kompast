import { and, asc, desc, eq, ilike, isNull, ne, or, schema, sql } from "@kompast/db";
import type { Tx } from "./types";
import { getProjectByTeamAndKey } from "./project";
import { filterAccessiblePages } from "./page-permission";

export interface WorkspaceSearchResult {
  issues: Array<{
    id: string;
    projectKey: string;
    keySeq: number;
    title: string;
    statusName: string;
    teamId: string | null;
    teamName: string | null;
  }>;
  people: Array<{ id: string; name: string; email: string }>;
}

export type IssueSearchHit = WorkspaceSearchResult["issues"][number];
export type PersonSearchHit = WorkspaceSearchResult["people"][number];
export interface PageSearchHit {
  id: string;
  title: string;
  icon: string | null;
}

/**
 * Scoped to issues + people (page title search is searchPages). Trigram ILIKE
 * rather than tsvector FTS: titles mix Indonesian and English freely, and
 * trigram handles substring matches with no per-language tokenizer to get wrong.
 */
export async function searchWorkspace(
  tx: Tx,
  organizationId: string,
  queryText: string,
  limit = 8,
): Promise<WorkspaceSearchResult> {
  const q = queryText.trim();
  if (q.length < 2) return { issues: [], people: [] };
  // Sequential on purpose: one tx is one connection, so Promise.all would not run them in parallel anyway.
  const issues = await searchIssues(tx, organizationId, q, limit);
  const people = await searchPeople(tx, organizationId, q, limit);
  return { issues, people };
}

/** Escapes LIKE wildcards so a typed "%" or "_" matches literally. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Non-archived issues whose title contains the query, or whose key is the
 * query ("KEY-12"). The caller decides the minimum query length.
 */
export async function searchIssues(tx: Tx, organizationId: string, queryText: string, limit = 8): Promise<IssueSearchHit[]> {
  const q = queryText.trim();
  if (!q) return [];
  const keyMatch = /^([a-zA-Z]+)-(\d+)$/.exec(q);
  const pattern = likePattern(q);
  return tx
    .select({
      id: schema.issue.id,
      keySeq: schema.issue.keySeq,
      title: schema.issue.title,
      projectKey: schema.project.key,
      statusName: schema.workflowStatus.name,
      teamId: schema.project.teamId,
      teamName: schema.team.name,
    })
    .from(schema.issue)
    .innerJoin(schema.project, eq(schema.project.id, schema.issue.projectId))
    .innerJoin(schema.workflowStatus, eq(schema.workflowStatus.id, schema.issue.statusId))
    .leftJoin(schema.team, eq(schema.team.id, schema.project.teamId))
    .where(
      and(
        eq(schema.issue.organizationId, organizationId),
        isNull(schema.issue.archivedAt),
        keyMatch
          ? or(
              ilike(schema.issue.title, pattern),
              and(ilike(schema.project.key, keyMatch[1]!), eq(schema.issue.keySeq, Number(keyMatch[2]))),
            )
          : ilike(schema.issue.title, pattern),
      ),
    )
    .orderBy(desc(schema.issue.updatedAt))
    .limit(limit);
}

/**
 * Workspace members whose name, or the part of their email before the "@",
 * contains the query. Only the local part: in a one-domain org any piece of
 * the domain would match everyone. Ranked: name starts with the query, then a
 * later word of the name does, then the name contains it, then the email, so
 * "@an" puts "Anita" above "Rian". Works from one character, since CJK names
 * are often two or three.
 */
export async function searchPeople(tx: Tx, organizationId: string, queryText: string, limit = 8): Promise<PersonSearchHit[]> {
  const q = queryText.trim();
  if (!q) return [];
  const pattern = likePattern(q);
  const startsWith = pattern.slice(1);
  const wordStart = `% ${startsWith}`;
  const emailLocal = sql`split_part(${schema.user.email}, '@', 1)`;
  return tx
    .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email })
    .from(schema.user)
    .innerJoin(schema.member, eq(schema.member.userId, schema.user.id))
    .where(and(eq(schema.member.organizationId, organizationId), or(ilike(schema.user.name, pattern), sql`${emailLocal} ilike ${pattern}`)))
    .orderBy(
      sql`case when ${schema.user.name} ilike ${startsWith} then 0 when ${schema.user.name} ilike ${wordStart} then 1 when ${schema.user.name} ilike ${pattern} then 2 else 3 end`,
      asc(schema.user.name),
    )
    .limit(limit);
}

/**
 * Pages (Workspace and team spaces, templates included, as the editor's page tree lists them)
 * whose title contains the query, filtered to the ones the caller may view.
 * Over-fetches before the access filter so restricted pages don't use up the
 * slots. Selects only what a picker shows, never the whole page row.
 */
export async function searchPages(
  tx: Tx,
  ctx: { userId: string; organizationId: string },
  queryText: string,
  options: { limit?: number; excludePageId?: string } = {},
): Promise<PageSearchHit[]> {
  const q = queryText.trim();
  if (!q) return [];
  const limit = options.limit ?? 8;
  const rows = await tx
    .select({ id: schema.page.id, title: schema.page.title, icon: schema.page.icon })
    .from(schema.page)
    .where(
      and(
        eq(schema.page.organizationId, ctx.organizationId),
        isNull(schema.page.archivedAt),
        isNull(schema.page.projectId),
        ilike(schema.page.title, likePattern(q)),
        options.excludePageId ? ne(schema.page.id, options.excludePageId) : undefined,
      ),
    )
    .orderBy(sql`case when ${schema.page.title} ilike ${likePattern(q).slice(1)} then 0 else 1 end`, desc(schema.page.updatedAt))
    .limit(limit * 4);
  const visible = await filterAccessiblePages(tx, rows, ctx);
  return visible.slice(0, limit);
}

export interface ResolvedIssueRef {
  issueId: string;
  projectKey: string;
  keySeq: number;
  teamId: string | null;
  title: string;
}

/**
 * Looks up the issue an issue URL points at (/issues/:teamId/:projectKey/:keySeq),
 * through the caller's tx so RLS decides visibility. Returns null when the
 * project or issue doesn't exist, is archived, or isn't visible to the caller,
 * so a pasted link to something the reader can't see never leaks its title.
 */
export async function resolveIssueRef(
  tx: Tx,
  input: { organizationId: string; teamId: string | null; projectKey: string; keySeq: number },
): Promise<ResolvedIssueRef | null> {
  // An ambiguous key (two projects on one team) throws in getProjectByTeamAndKey; for a paste that just means "can't resolve".
  const project = await getProjectByTeamAndKey(tx, { organizationId: input.organizationId, teamId: input.teamId, key: input.projectKey }).catch(() => null);
  if (!project) return null;
  const [issue] = await tx
    .select({ id: schema.issue.id, title: schema.issue.title })
    .from(schema.issue)
    .where(and(eq(schema.issue.projectId, project.id), eq(schema.issue.keySeq, input.keySeq), isNull(schema.issue.archivedAt)))
    .limit(1);
  if (!issue) return null;
  return { issueId: issue.id, projectKey: project.key, keySeq: input.keySeq, teamId: project.teamId, title: issue.title };
}
