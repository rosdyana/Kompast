import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, isNull, schema, type Json } from "@kompast/db";
import type { Tx } from "./types";
import { id } from "./ids";
import { extractMentionedUserIds } from "./rich-text";
import { notifyPageMentions } from "./page-mention";
import { NotFoundError } from "./errors";
import { ForbiddenError } from "./permissions";

export interface AddPageCommentInput {
  pageId: string;
  blockId: string;
  authorId: string;
  bodyJson: Json;
}

/**
 * Stores a doc comment and notifies anyone @mentioned in it. The notification
 * lives here, not in the server fn, so the UI, REST and MCP callers all get it.
 * Legacy `{ text }` bodies carry no mention nodes, so they skip the page lookup.
 */
export async function addPageComment(tx: Tx, input: AddPageCommentInput) {
  const commentId = id("pagecomment");
  await tx.insert(schema.pageComment).values({
    id: commentId,
    pageId: input.pageId,
    blockId: input.blockId,
    authorId: input.authorId,
    bodyJson: input.bodyJson,
  });

  const mentionedUserIds = extractMentionedUserIds(input.bodyJson);
  if (mentionedUserIds.length > 0) {
    const [page] = await tx.select({ organizationId: schema.page.organizationId }).from(schema.page).where(eq(schema.page.id, input.pageId));
    if (page) {
      await notifyPageMentions(tx, {
        organizationId: page.organizationId,
        pageId: input.pageId,
        actorId: input.authorId,
        userIds: mentionedUserIds,
        context: "comment",
      });
    }
  }

  return { commentId };
}

export async function listPageComments(tx: Tx, pageId: string) {
  return tx
    .select()
    .from(schema.pageComment)
    .where(and(eq(schema.pageComment.pageId, pageId), isNull(schema.pageComment.resolvedAt)))
    .orderBy(asc(schema.pageComment.createdAt));
}

export async function resolvePageComment(tx: Tx, commentId: string) {
  await tx.update(schema.pageComment).set({ resolvedAt: new Date() }).where(eq(schema.pageComment.id, commentId));
}

export interface UpdatePageCommentInput {
  commentId: string;
  actorId: string;
  bodyJson: Json;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
}

/**
 * Edits a doc comment's body. Author only. The superseded body is kept as a
 * page_comment_revision row carrying the editor's origin; the comment keeps
 * its own origin. Only mentions absent from the previous body notify. No
 * issue_history row applies to doc comments.
 */
export async function updatePageComment(tx: Tx, input: UpdatePageCommentInput): Promise<{ commentId: string; edited: boolean }> {
  const [comment] = await tx
    .select({
      pageId: schema.pageComment.pageId,
      authorId: schema.pageComment.authorId,
      bodyJson: schema.pageComment.bodyJson,
    })
    .from(schema.pageComment)
    .where(eq(schema.pageComment.id, input.commentId));
  if (!comment) throw new NotFoundError(`Comment ${input.commentId} not found`);
  if (comment.authorId !== input.actorId) throw new ForbiddenError("Only the author can edit this comment");
  // Compared structurally: jsonb reorders object keys, so the stored body never stringifies the same as the incoming one.
  if (isDeepStrictEqual(comment.bodyJson, input.bodyJson)) return { commentId: input.commentId, edited: false };

  const now = new Date();
  await tx.insert(schema.pageCommentRevision).values({
    id: id("pcrev"),
    commentId: input.commentId,
    bodyJson: comment.bodyJson,
    editedById: input.actorId,
    origin: input.origin ?? "user",
    originClient: input.originClient,
    createdAt: now,
  });
  await tx
    .update(schema.pageComment)
    .set({ bodyJson: input.bodyJson, editedAt: now, updatedAt: now })
    .where(eq(schema.pageComment.id, input.commentId));

  if (input.origin !== "import") {
    const previouslyMentioned = new Set(extractMentionedUserIds(comment.bodyJson));
    const newlyMentioned = extractMentionedUserIds(input.bodyJson).filter((userId) => !previouslyMentioned.has(userId) && userId !== input.actorId);
    if (newlyMentioned.length > 0) {
      const [page] = await tx.select({ organizationId: schema.page.organizationId }).from(schema.page).where(eq(schema.page.id, comment.pageId));
      if (page) {
        await notifyPageMentions(tx, {
          organizationId: page.organizationId,
          pageId: comment.pageId,
          actorId: input.actorId,
          userIds: newlyMentioned,
          context: "comment",
        });
      }
    }
  }

  return { commentId: input.commentId, edited: true };
}

/** Prior bodies of a doc comment, newest first. */
export async function listPageCommentRevisions(tx: Tx, commentId: string) {
  return tx
    .select({
      id: schema.pageCommentRevision.id,
      bodyJson: schema.pageCommentRevision.bodyJson,
      editedById: schema.pageCommentRevision.editedById,
      editedByName: schema.user.name,
      origin: schema.pageCommentRevision.origin,
      originClient: schema.pageCommentRevision.originClient,
      createdAt: schema.pageCommentRevision.createdAt,
    })
    .from(schema.pageCommentRevision)
    .innerJoin(schema.user, eq(schema.user.id, schema.pageCommentRevision.editedById))
    .where(eq(schema.pageCommentRevision.commentId, commentId))
    .orderBy(desc(schema.pageCommentRevision.createdAt));
}
