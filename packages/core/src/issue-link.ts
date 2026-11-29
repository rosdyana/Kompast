import { and, eq, inArray, or, schema } from "@kompast/db";
import type { Tx } from "./types";
import { id } from "./ids";
import { ConflictError, InvalidInputError, NotFoundError } from "./errors";

export type IssueLinkType = "blocks" | "relates" | "duplicates" | "clones";

export interface LinkIssuesInput {
  fromIssueId: string;
  toIssueId: string;
  type: IssueLinkType;
}

/**
 * Directional (fromIssueId "blocks" toIssueId, not symmetric) — matching JIRA's own issuelinks model, which the importer maps directly onto this.
 *
 * Both issues are looked up through `tx` first: the FK check bypasses RLS and
 * issue_link's policy only checks from_issue_id, so without this a caller could
 * link to an issue in a team they can't see by passing its raw id.
 */
export async function linkIssues(tx: Tx, input: LinkIssuesInput) {
  if (input.fromIssueId === input.toIssueId) throw new InvalidInputError("An issue can't be linked to itself");
  const visible = await tx
    .select({ id: schema.issue.id })
    .from(schema.issue)
    .where(inArray(schema.issue.id, [input.fromIssueId, input.toIssueId]));
  if (visible.length !== 2) throw new NotFoundError("Issue not found");
  const [existing] = await tx
    .select({ id: schema.issueLink.id })
    .from(schema.issueLink)
    .where(
      and(
        eq(schema.issueLink.fromIssueId, input.fromIssueId),
        eq(schema.issueLink.toIssueId, input.toIssueId),
        eq(schema.issueLink.type, input.type),
      ),
    );
  if (existing) throw new ConflictError("These issues are already linked that way");
  const linkId = id("ilink");
  await tx.insert(schema.issueLink).values({ id: linkId, fromIssueId: input.fromIssueId, toIssueId: input.toIssueId, type: input.type });
  return { linkId };
}

/** Removes one link. RLS hides links whose from-issue the caller can't see, so those read as not found. */
export async function unlinkIssue(tx: Tx, linkId: string) {
  const deleted = await tx.delete(schema.issueLink).where(eq(schema.issueLink.id, linkId)).returning({ id: schema.issueLink.id });
  if (deleted.length === 0) throw new NotFoundError("Link not found");
  return { ok: true as const };
}

/** Every link touching this issue, from either side. */
export async function listIssueLinks(tx: Tx, issueId: string) {
  return tx
    .select()
    .from(schema.issueLink)
    .where(or(eq(schema.issueLink.fromIssueId, issueId), eq(schema.issueLink.toIssueId, issueId)));
}

export interface IssueLinkDetail {
  linkId: string;
  type: IssueLinkType;
  /** "outward": this issue is the link's from side ("blocks"); "inward": the other issue points at this one ("is blocked by"). */
  direction: "outward" | "inward";
  issue: {
    id: string;
    keySeq: number;
    title: string;
    projectKey: string;
    teamId: string | null;
    statusName: string;
    statusCategory: string;
    typeName: string;
    typeColor: string | null;
    hierarchyLevel: number;
    isSubtask: boolean;
  };
}

/**
 * Links touching this issue, each joined to the other issue's key, title, status and type
 * for display. The join runs through `tx`, so a linked issue the caller can't see drops out.
 */
export async function listIssueLinksDetailed(tx: Tx, issueId: string): Promise<IssueLinkDetail[]> {
  const links = await listIssueLinks(tx, issueId);
  if (links.length === 0) return [];
  const otherIds = [...new Set(links.map((l) => (l.fromIssueId === issueId ? l.toIssueId : l.fromIssueId)))];
  const others = await tx
    .select({
      id: schema.issue.id,
      keySeq: schema.issue.keySeq,
      title: schema.issue.title,
      projectKey: schema.project.key,
      teamId: schema.project.teamId,
      statusName: schema.workflowStatus.name,
      statusCategory: schema.workflowStatus.category,
      typeName: schema.issueType.name,
      typeColor: schema.issueType.color,
      hierarchyLevel: schema.issueType.hierarchyLevel,
      isSubtask: schema.issueType.isSubtask,
    })
    .from(schema.issue)
    .innerJoin(schema.project, eq(schema.project.id, schema.issue.projectId))
    .innerJoin(schema.workflowStatus, eq(schema.workflowStatus.id, schema.issue.statusId))
    .innerJoin(schema.issueType, eq(schema.issueType.id, schema.issue.typeId))
    .where(inArray(schema.issue.id, otherIds));
  const byId = new Map(others.map((o) => [o.id, o]));
  return links.flatMap((l) => {
    const outward = l.fromIssueId === issueId;
    const other = byId.get(outward ? l.toIssueId : l.fromIssueId);
    return other ? [{ linkId: l.id, type: l.type, direction: outward ? ("outward" as const) : ("inward" as const), issue: other }] : [];
  });
}
