import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, inArray, schema, type Json } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import type { Tx } from "./types";
import { id } from "./ids";
import { notify, notifyMentionedUsers } from "./notification";
import { extractMentionedUserIds } from "./rich-text";
import { emitAutomationEvent, type AutomationContext } from "./automation-events";
import { enqueueReindex } from "./rag";
import { NotFoundError } from "./errors";
import { ForbiddenError } from "./permissions";

export interface AddCommentInput {
  issueId: string;
  authorId: string;
  bodyJson: Json;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
  automationContext?: AutomationContext;
  /** Backdates the comment — for the importer, preserving a JIRA/Notion comment's real timestamp. Omit for a real-time comment (defaults to now). */
  createdAt?: Date;
  parentCommentId?: string;
}

/**
 * Notifies the issue's assignee and reporter (never the commenter about
 * their own comment, and never the same person twice if they're both),
 * plus anyone @mentioned in the comment body who isn't already one of
 * those recipients, and returns the issue row read along the way so
 * addComment can reuse it for emitAutomationEvent instead of a second
 * query. Best-effort: a missing project/user row here would be a
 * data-integrity bug elsewhere, not something a comment should fail over,
 * so this reads what it needs directly rather than requiring the caller
 * to already have it (addComment is called from REST/MCP/UI alike, not
 * all of which have project key/title in hand).
 */
async function loadCommentIssueRow(tx: Tx, issueId: string) {
  const [row] = await tx
    .select({
      organizationId: schema.issue.organizationId,
      projectId: schema.issue.projectId,
      title: schema.issue.title,
      keySeq: schema.issue.keySeq,
      statusId: schema.issue.statusId,
      typeId: schema.issue.typeId,
      priority: schema.issue.priority,
      assigneeId: schema.issue.assigneeId,
      reporterId: schema.issue.reporterId,
      projectKey: schema.project.key,
      teamId: schema.project.teamId,
    })
    .from(schema.issue)
    .innerJoin(schema.project, eq(schema.project.id, schema.issue.projectId))
    .where(eq(schema.issue.id, issueId));
  return row ?? null;
}

/**
 * Sends the "you were mentioned" notification for a set of users already
 * filtered by the caller. Shared by addComment and updateComment so an edit
 * notifies new mentions exactly the way a fresh comment does.
 */
async function notifyIssueMentions(
  tx: Tx,
  row: { organizationId: string; projectKey: string; keySeq: number; teamId: string | null; title: string },
  issueId: string,
  mentionedUserIds: string[],
) {
  if (mentionedUserIds.length === 0) return;
  const issueKey = `${row.projectKey}-${row.keySeq}`;
  const actionUrl = `${loadEnv().APP_URL}/issues/${row.teamId ?? "none"}/${row.projectKey}/${row.keySeq}`;
  await notifyMentionedUsers(tx, {
    organizationId: row.organizationId,
    entityId: issueId,
    mentionedUserIds,
    title: `You were mentioned in a comment on ${issueKey}`,
    body: row.title,
    actionUrl,
  });
}

async function notifyCommentParticipants(tx: Tx, issueId: string, authorId: string, bodyJson: Json) {
  const row = await loadCommentIssueRow(tx, issueId);
  if (!row) return null;

  const recipients = [...new Set([row.assigneeId, row.reporterId].filter((userId): userId is string => !!userId && userId !== authorId))];
  const issueKey = `${row.projectKey}-${row.keySeq}`;
  const actionUrl = `${loadEnv().APP_URL}/issues/${row.teamId ?? "none"}/${row.projectKey}/${row.keySeq}`;

  if (recipients.length > 0) {
    const users = await tx.select({ id: schema.user.id, email: schema.user.email }).from(schema.user).where(inArray(schema.user.id, recipients));
    const emailByUserId = new Map(users.map((u) => [u.id, u.email]));
    for (const userId of recipients) {
      const email = emailByUserId.get(userId);
      await notify(tx, {
        organizationId: row.organizationId,
        userId,
        eventType: "issue.commented",
        entityType: "issue",
        entityId: issueId,
        title: `New comment on ${issueKey}`,
        body: row.title,
        email: email ? { to: email, actionUrl, actionLabel: "View issue" } : undefined,
      });
    }
  }

  const mentionedUserIds = extractMentionedUserIds(bodyJson).filter((userId) => userId !== authorId && !recipients.includes(userId));
  await notifyIssueMentions(tx, row, issueId, mentionedUserIds);

  return row;
}

export async function addComment(tx: Tx, input: AddCommentInput) {
  const commentId = id("comment");

  let depth = 0;
  if (input.parentCommentId) {
    const [parent] = await tx
      .select({ depth: schema.issueComment.depth })
      .from(schema.issueComment)
      .where(and(eq(schema.issueComment.id, input.parentCommentId), eq(schema.issueComment.issueId, input.issueId)));
    if (!parent) throw new Error(`Parent comment ${input.parentCommentId} not found`);
    if (parent.depth >= 2) throw new Error("Replies can only be nested 3 levels deep");
    depth = parent.depth + 1;
  }

  await tx.insert(schema.issueComment).values({
    id: commentId,
    issueId: input.issueId,
    authorId: input.authorId,
    bodyJson: input.bodyJson,
    origin: input.origin ?? "user",
    originClient: input.originClient,
    parentCommentId: input.parentCommentId,
    depth,
    ...(input.createdAt ? { createdAt: input.createdAt, updatedAt: input.createdAt } : {}),
  });

  // Enqueued regardless of origin — see createIssue's identical reasoning.
  // A standalone lookup (not notifyCommentParticipants' own select below,
  // which import comments skip entirely) since this must run either way.
  const [issueOrg] = await tx.select({ organizationId: schema.issue.organizationId }).from(schema.issue).where(eq(schema.issue.id, input.issueId));
  if (issueOrg) await enqueueReindex(tx, { organizationId: issueOrg.organizationId, entityType: "comment", entityId: commentId });

  // Historical bulk-loaded data (origin "import") never notifies or fires
  // automation — see createIssue's identical gate for why.
  if (input.origin === "import") return { commentId };

  const issue = await notifyCommentParticipants(tx, input.issueId, input.authorId, input.bodyJson);
  if (issue) {
    await emitAutomationEvent(tx, {
      organizationId: issue.organizationId,
      projectId: issue.projectId,
      eventType: "issue.commented",
      entityId: input.issueId,
      payload: { statusId: issue.statusId, typeId: issue.typeId, priority: issue.priority, assigneeId: issue.assigneeId, projectId: issue.projectId, commentAuthorId: input.authorId },
      automationContext: input.automationContext,
    });
  }
  return { commentId };
}

export async function listComments(tx: Tx, issueId: string) {
  return tx
    .select()
    .from(schema.issueComment)
    .where(eq(schema.issueComment.issueId, issueId))
    .orderBy(asc(schema.issueComment.createdAt));
}

export interface UpdateCommentInput {
  commentId: string;
  actorId: string;
  bodyJson: Json;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
}

/**
 * Edits an issue comment's body. Author only. The superseded body is kept as
 * an issue_comment_revision row, the edit is written to the issue history
 * feed, and only mentions absent from the previous body notify (the actor and
 * the issue's assignee/reporter are skipped, as in addComment). An edit is not
 * a new comment, so no issue.commented automation event fires.
 */
export async function updateComment(tx: Tx, input: UpdateCommentInput): Promise<{ commentId: string; edited: boolean }> {
  const [comment] = await tx
    .select({
      issueId: schema.issueComment.issueId,
      authorId: schema.issueComment.authorId,
      bodyJson: schema.issueComment.bodyJson,
    })
    .from(schema.issueComment)
    .where(eq(schema.issueComment.id, input.commentId));
  if (!comment) throw new NotFoundError(`Comment ${input.commentId} not found`);
  if (comment.authorId !== input.actorId) throw new ForbiddenError("Only the author can edit this comment");
  // Compared structurally: jsonb reorders object keys, so the stored body never stringifies the same as the incoming one.
  if (isDeepStrictEqual(comment.bodyJson, input.bodyJson)) return { commentId: input.commentId, edited: false };

  const now = new Date();
  const origin = input.origin ?? "user";
  await tx.insert(schema.issueCommentRevision).values({
    id: id("crev"),
    commentId: input.commentId,
    bodyJson: comment.bodyJson,
    editedById: input.actorId,
    origin,
    originClient: input.originClient,
    createdAt: now,
  });
  await tx
    .update(schema.issueComment)
    .set({ bodyJson: input.bodyJson, editedAt: now, updatedAt: now })
    .where(eq(schema.issueComment.id, input.commentId));

  await tx.insert(schema.issueHistory).values({
    id: id("hist"),
    issueId: comment.issueId,
    actorId: input.actorId,
    origin,
    originClient: input.originClient,
    field: "comment_edited",
    fromValue: null,
    toValue: input.commentId,
  });

  const [issueOrg] = await tx.select({ organizationId: schema.issue.organizationId }).from(schema.issue).where(eq(schema.issue.id, comment.issueId));
  if (issueOrg) await enqueueReindex(tx, { organizationId: issueOrg.organizationId, entityType: "comment", entityId: input.commentId });

  // Historical bulk-loaded data never notifies, same gate as addComment.
  if (input.origin !== "import") {
    const previouslyMentioned = new Set(extractMentionedUserIds(comment.bodyJson));
    const newlyMentioned = extractMentionedUserIds(input.bodyJson).filter((userId) => !previouslyMentioned.has(userId) && userId !== input.actorId);
    if (newlyMentioned.length > 0) {
      const row = await loadCommentIssueRow(tx, comment.issueId);
      if (row) {
        const alreadyNotified = [row.assigneeId, row.reporterId];
        await notifyIssueMentions(
          tx,
          row,
          comment.issueId,
          newlyMentioned.filter((userId) => !alreadyNotified.includes(userId)),
        );
      }
    }
  }

  return { commentId: input.commentId, edited: true };
}

/** Prior bodies of an issue comment, newest first. RLS scopes this to the comment's issue visibility. */
export async function listCommentRevisions(tx: Tx, commentId: string) {
  return tx
    .select({
      id: schema.issueCommentRevision.id,
      bodyJson: schema.issueCommentRevision.bodyJson,
      editedById: schema.issueCommentRevision.editedById,
      editedByName: schema.user.name,
      origin: schema.issueCommentRevision.origin,
      originClient: schema.issueCommentRevision.originClient,
      createdAt: schema.issueCommentRevision.createdAt,
    })
    .from(schema.issueCommentRevision)
    .innerJoin(schema.user, eq(schema.user.id, schema.issueCommentRevision.editedById))
    .where(eq(schema.issueCommentRevision.commentId, commentId))
    .orderBy(desc(schema.issueCommentRevision.createdAt));
}
