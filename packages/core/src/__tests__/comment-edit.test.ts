import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq, and } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject } from "../project";
import { createIssue } from "../issue";
import { addComment, listCommentRevisions, updateComment } from "../comment";
import { createPage } from "../page";
import { addPageComment, listPageCommentRevisions, updatePageComment } from "../page-comment";
import { withAuthorizedTenant, ForbiddenError } from "../permissions";
import { id } from "../ids";
import type { Tx } from "../types";

/**
 * Editing issue and doc comments: author-only, revision history kept, edit
 * recorded in issue history (issues only), and only newly added @mentions
 * notify. Uses unique test-ce-* ids so it can't collide with other core files.
 */
describe("comment edits", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-ce-org";
  const teamId = "test-ce-team";
  const authorId = "test-ce-author";
  const reactorId = "test-ce-reactor";
  const teammateId = "test-ce-teammate";
  const outsiderId = "test-ce-outsider";
  const teamUsers = [authorId, reactorId, teammateId];
  const allUsers = [...teamUsers, outsiderId];
  const as = <T>(userId: string, fn: (tx: Tx) => Promise<T>) => withAuthorizedTenant({ userId, organizationId: orgId }, fn);

  const para = (text: string) => [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }];
  const mentions = (...userIds: string[]) => [
    { type: "paragraph", content: userIds.map((userId) => ({ type: "userMention", props: { userId, name: userId } })) },
  ];

  async function cleanup() {
    await admin.delete(schema.emailOutbox).where(eq(schema.emailOutbox.organizationId, orgId));
    await admin.delete(schema.notification).where(eq(schema.notification.organizationId, orgId));
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    for (const u of allUsers) await admin.delete(schema.user).where(eq(schema.user.id, u));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "Test CE Org", slug: orgId });
    await admin.insert(schema.user).values(allUsers.map((u) => ({ id: u, name: u, email: `${u}@example.com` })));
    await admin.insert(schema.member).values(allUsers.map((u) => ({ id: id("mem"), organizationId: orgId, userId: u, role: "member" })));
    await admin.insert(schema.team).values({ id: teamId, organizationId: orgId, name: "CE Team" });
    // The outsider is an org member but not on the team, so team-scoped RLS hides the project, its issues and its docs from them.
    await admin.insert(schema.teamMember).values(
      teamUsers.map((u) => ({ id: `tmem-${teamId}-${u}`, teamId, userId: u, membershipKey: `${teamId}:${u}` })),
    );
  });

  afterAll(async () => {
    await cleanup();
    await adminClient.end();
  });

  /** A project + issue + one comment by the author. */
  async function seedIssueComment(body: unknown = para("hello")) {
    return as(authorId, async (tx) => {
      const { projectId, issueTypes, statuses } = await createProject(tx, {
        organizationId: orgId,
        teamId,
        key: "ced",
        name: "CED",
        actorUserId: authorId,
      });
      const { issueId } = await createIssue(tx, {
        organizationId: orgId,
        projectId,
        typeId: issueTypes[0]!.id,
        statusId: statuses[0]!.id,
        title: "Editable issue",
        reporterId: authorId,
      });
      const { commentId } = await addComment(tx, { issueId, authorId, bodyJson: body as never });
      return { issueId, commentId };
    });
  }

  /** A team doc + one doc comment by the author. */
  async function seedPageComment(body: unknown = para("hello")) {
    return as(authorId, async (tx) => {
      const page = await createPage(tx, { organizationId: orgId, title: "Editable doc", teamId, actorUserId: authorId });
      const { commentId } = await addPageComment(tx, { pageId: page.id, blockId: "block-1", authorId, bodyJson: body as never });
      return { pageId: page.id, commentId };
    });
  }

  const issueRevisions = (commentId: string) =>
    admin.select().from(schema.issueCommentRevision).where(eq(schema.issueCommentRevision.commentId, commentId));
  const pageRevisions = (commentId: string) =>
    admin.select().from(schema.pageCommentRevision).where(eq(schema.pageCommentRevision.commentId, commentId));
  const commentRow = async (commentId: string) => {
    const [row] = await admin.select().from(schema.issueComment).where(eq(schema.issueComment.id, commentId));
    return row!;
  };
  const pageCommentRow = async (commentId: string) => {
    const [row] = await admin.select().from(schema.pageComment).where(eq(schema.pageComment.id, commentId));
    return row!;
  };
  const issueEditHistory = (issueId: string) =>
    admin
      .select()
      .from(schema.issueHistory)
      .where(and(eq(schema.issueHistory.issueId, issueId), eq(schema.issueHistory.field, "comment_edited")));
  const mentionNotifications = (eventType: string, userId: string) =>
    admin
      .select()
      .from(schema.notification)
      .where(and(eq(schema.notification.organizationId, orgId), eq(schema.notification.eventType, eventType), eq(schema.notification.userId, userId)));

  describe("issue comments", () => {
    it("an author edit keeps the old body as a revision, sets editedAt, and writes an issue history row", async () => {
      const { issueId, commentId } = await seedIssueComment(para("hello"));

      const result = await as(authorId, (tx) => updateComment(tx, { commentId, actorId: authorId, bodyJson: para("hello, edited") as never }));
      expect(result).toEqual({ commentId, edited: true });

      const revs = await issueRevisions(commentId);
      expect(revs).toHaveLength(1);
      expect(revs[0]!.bodyJson).toEqual(para("hello"));
      expect(revs[0]!.editedById).toBe(authorId);

      const row = await commentRow(commentId);
      expect(row.bodyJson).toEqual(para("hello, edited"));
      expect(row.editedAt).not.toBeNull();

      const history = await issueEditHistory(issueId);
      expect(history).toHaveLength(1);
      expect(history[0]!.actorId).toBe(authorId);
      expect(history[0]!.toValue).toBe(commentId);
    });

    it("refuses an edit by anyone other than the author and leaves the comment untouched", async () => {
      const { commentId } = await seedIssueComment(para("hello"));

      await expect(
        as(teammateId, (tx) => updateComment(tx, { commentId, actorId: teammateId, bodyJson: para("hijacked") as never })),
      ).rejects.toBeInstanceOf(ForbiddenError);

      expect(await issueRevisions(commentId)).toHaveLength(0);
      expect((await commentRow(commentId)).bodyJson).toEqual(para("hello"));
    });

    it("an unchanged body is a no-op: no revision, no editedAt, no history row", async () => {
      const { issueId, commentId } = await seedIssueComment(para("hello"));

      const result = await as(authorId, (tx) => updateComment(tx, { commentId, actorId: authorId, bodyJson: para("hello") as never }));
      expect(result).toEqual({ commentId, edited: false });

      expect(await issueRevisions(commentId)).toHaveLength(0);
      expect((await commentRow(commentId)).editedAt).toBeNull();
      expect(await issueEditHistory(issueId)).toHaveLength(0);
    });

    it("notifies only mentions added by the edit, not ones already in the old body", async () => {
      // Seeding mentions the teammate, which notifies them once at creation.
      const { commentId } = await seedIssueComment(mentions(teammateId));
      expect(await mentionNotifications("issue.mentioned", teammateId)).toHaveLength(1);

      await as(authorId, (tx) => updateComment(tx, { commentId, actorId: authorId, bodyJson: mentions(teammateId, reactorId) as never }));

      // The teammate was already mentioned, so the edit must not notify them again.
      expect(await mentionNotifications("issue.mentioned", teammateId)).toHaveLength(1);
      // The reactor is newly mentioned by the edit.
      expect(await mentionNotifications("issue.mentioned", reactorId)).toHaveLength(1);
    });

    it("revisions are listed newest first, and only team members can see them (RLS)", async () => {
      const { commentId } = await seedIssueComment(para("v1"));
      await as(authorId, (tx) => updateComment(tx, { commentId, actorId: authorId, bodyJson: para("v2") as never }));
      await as(authorId, (tx) => updateComment(tx, { commentId, actorId: authorId, bodyJson: para("v3") as never }));

      const visible = await as(teammateId, (tx) => listCommentRevisions(tx, commentId));
      expect(visible.map((r) => r.bodyJson)).toEqual([para("v2"), para("v1")]);
      expect(visible[0]!.editedByName).toBe(authorId);

      // An org member who isn't on the team sees no comment, so no revisions either.
      expect(await as(outsiderId, (tx) => listCommentRevisions(tx, commentId))).toEqual([]);
    });
  });

  describe("doc comments", () => {
    it("an author edit keeps the old body as a revision and sets editedAt, keeping the comment's own origin", async () => {
      const { commentId } = await seedPageComment(para("hello"));

      const result = await as(authorId, (tx) => updatePageComment(tx, { commentId, actorId: authorId, bodyJson: para("hello, edited") as never }));
      expect(result).toEqual({ commentId, edited: true });

      const revs = await pageRevisions(commentId);
      expect(revs).toHaveLength(1);
      expect(revs[0]!.bodyJson).toEqual(para("hello"));
      expect(revs[0]!.editedById).toBe(authorId);

      const row = await pageCommentRow(commentId);
      expect(row.bodyJson).toEqual(para("hello, edited"));
      expect(row.editedAt).not.toBeNull();
      expect(row.origin).toBe("user");
    });

    it("refuses an edit by anyone other than the author", async () => {
      const { commentId } = await seedPageComment(para("hello"));

      await expect(
        as(reactorId, (tx) => updatePageComment(tx, { commentId, actorId: reactorId, bodyJson: para("hijacked") as never })),
      ).rejects.toBeInstanceOf(ForbiddenError);

      expect(await pageRevisions(commentId)).toHaveLength(0);
      expect((await pageCommentRow(commentId)).bodyJson).toEqual(para("hello"));
    });

    it("an unchanged body is a no-op", async () => {
      const { commentId } = await seedPageComment(para("hello"));

      const result = await as(authorId, (tx) => updatePageComment(tx, { commentId, actorId: authorId, bodyJson: para("hello") as never }));
      expect(result).toEqual({ commentId, edited: false });

      expect(await pageRevisions(commentId)).toHaveLength(0);
      expect((await pageCommentRow(commentId)).editedAt).toBeNull();
    });

    it("notifies a mention added by the edit", async () => {
      const { commentId } = await seedPageComment(para("hello"));
      expect(await mentionNotifications("page.mentioned", reactorId)).toHaveLength(0);

      await as(authorId, (tx) => updatePageComment(tx, { commentId, actorId: authorId, bodyJson: mentions(reactorId) as never }));

      expect(await mentionNotifications("page.mentioned", reactorId)).toHaveLength(1);
    });

    it("revisions are listed newest first, and only team members can see them (RLS)", async () => {
      const { commentId } = await seedPageComment(para("v1"));
      await as(authorId, (tx) => updatePageComment(tx, { commentId, actorId: authorId, bodyJson: para("v2") as never }));
      await as(authorId, (tx) => updatePageComment(tx, { commentId, actorId: authorId, bodyJson: para("v3") as never }));

      const visible = await as(teammateId, (tx) => listPageCommentRevisions(tx, commentId));
      expect(visible.map((r) => r.bodyJson)).toEqual([para("v2"), para("v1")]);

      expect(await as(outsiderId, (tx) => listPageCommentRevisions(tx, commentId))).toEqual([]);
    });
  });
});
