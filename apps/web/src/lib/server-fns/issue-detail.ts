import { createServerFn } from "@tanstack/react-start";
import { notFound } from "@tanstack/react-router";
import * as z from "zod";
import { and, asc, desc, eq, inArray, isNull, or, schema, type Json } from "@kompast/db";
import {
  addComment,
  addCommentReaction,
  updateComment,
  listCommentRevisions,
  archiveIssue,
  removeCommentReaction,
  listCommentReactions,
  restoreIssue,
  listComments,
  listAttachments,
  listChecklistItems,
  listIssueLinksDetailed,
  listCandidateEpics,
  listIssuePropertyDefinitions,
  listPriorityLevels,
  listSprints,
  getProjectByTeamAndKey,
  setWatching,
  updateIssue,
  updateIssueCustomField,
  withAuthorizedTenant,
  requireProjectAdmin,
  ForbiddenError,
  listAssignableUsers,
  NotFoundError,
} from "@kompast/core";
import { requireAuthContext } from "../session";
import { resolveIssue } from "../api-resolvers";

/**
 * Resolves a bare "KPT-123"-style key typed by a user (e.g. the docs page's
 * issue-linking input) with no team context available yet — reuses the
 * same ambiguity-aware resolver REST/MCP use (throws if the key now matches
 * more than one project across teams) rather than duplicating the lookup.
 */
export const resolveIssueByKeyFn = createServerFn({ method: "GET" })
  .validator((issueKey: string) => issueKey)
  .handler(async ({ data: issueKey }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      const { issue } = await resolveIssue(tx, ctx.organizationId, issueKey);
      return { issueId: issue.id };
    });
  });

export const getIssueDetailFn = createServerFn({ method: "GET" })
  .validator((input: { teamId: string; projectKey: string; issueKeySeq: number }) => input)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();

    return withAuthorizedTenant(ctx, async (tx) => {
      const project = await getProjectByTeamAndKey(tx, {
        organizationId: ctx.organizationId,
        teamId: data.teamId === "none" ? null : data.teamId,
        key: data.projectKey,
      });
      // Hidden by team-scoped RLS or genuinely gone — same NoAccessState either way.
      if (!project) throw notFound();

      const [issue] = await tx
        .select()
        .from(schema.issue)
        .where(and(eq(schema.issue.projectId, project.id), eq(schema.issue.keySeq, data.issueKeySeq)));
      if (!issue) throw notFound();

      const [type, status, comments, history, attachments, checklist, links] = await Promise.all([
        tx.select().from(schema.issueType).where(eq(schema.issueType.id, issue.typeId)).then((r) => r[0]),
        tx.select().from(schema.workflowStatus).where(eq(schema.workflowStatus.id, issue.statusId)).then((r) => r[0]),
        listComments(tx, issue.id),
        tx
          .select()
          .from(schema.issueHistory)
          .where(eq(schema.issueHistory.issueId, issue.id))
          .orderBy(desc(schema.issueHistory.createdAt))
          .limit(30),
        listAttachments(tx, issue.id),
        listChecklistItems(tx, issue.id),
        listIssueLinksDetailed(tx, issue.id),
      ]);

      // Reactors' names feed the chip tooltips, so their ids join the user lookup below.
      const reactionsByComment = await listCommentReactions(
        tx,
        comments.map((c) => c.id),
      );
      const commentsWithReactions = comments.map((c) => ({
        ...c,
        reactions: (reactionsByComment.get(c.id) ?? []).map((r) => ({
          emoji: r.emoji,
          count: r.count,
          userIds: r.userIds,
          reactedByMe: r.userIds.includes(ctx.userId),
        })),
      }));
      const reactorIds = [...reactionsByComment.values()].flatMap((summaries) => summaries.flatMap((r) => r.userIds));

      const userIds = [
        ...new Set(
          [
            issue.assigneeId,
            issue.reporterId,
            ...comments.map((c) => c.authorId),
            ...history.map((h) => h.actorId),
            ...reactorIds,
          ].filter((v): v is string => !!v),
        ),
      ];
      const users = userIds.length > 0 ? await tx.select().from(schema.user).where(inArray(schema.user.id, userIds)) : [];

      const isWatching = await tx
        .select()
        .from(schema.issueWatcher)
        .where(and(eq(schema.issueWatcher.issueId, issue.id), eq(schema.issueWatcher.userId, ctx.userId)))
        .then((r) => r.length > 0);

      const [statuses, allTypes, propertyDefinitions, orgMembers, priorityLevels, candidateEpics, boardSprints] = await Promise.all([
        tx.select().from(schema.workflowStatus).where(eq(schema.workflowStatus.projectId, project.id)).orderBy(asc(schema.workflowStatus.order)),
        tx.select().from(schema.issueType).where(eq(schema.issueType.projectId, project.id)).orderBy(asc(schema.issueType.order)),
        listIssuePropertyDefinitions(tx, project.id),
        // Everyone assignable (not just users already referenced by this
        // issue): the project's team plus the super admin — exactly who can
        // open this issue (see listAssignableUsers).
        listAssignableUsers(tx, { organizationId: ctx.organizationId, projectId: project.id }).then((users) => users.map(({ userId, name }) => ({ userId, name }))),
        listPriorityLevels(tx, project.id),
        listCandidateEpics(tx, project.id, issue.id),
        // A project has exactly one board today (see every schema.board
        // insert site) — same first-row-destructure pattern as home.ts/
        // projects.ts, not a "what if multiple boards" branch.
        (async () => {
          const [board] = await tx.select().from(schema.board).where(eq(schema.board.projectId, project.id));
          return board ? listSprints(tx, board.id) : [];
        })(),
      ]);

      // Child issues: subtasks (parentId = this) and, for an epic, the issues
      // filed under it (epicId = this). Archived children stay hidden, same
      // as everywhere else archived issues are filtered out.
      const [children, parent, epic] = await Promise.all([
        tx
          .select({
            id: schema.issue.id,
            keySeq: schema.issue.keySeq,
            title: schema.issue.title,
            typeId: schema.issue.typeId,
            statusId: schema.issue.statusId,
            priority: schema.issue.priority,
            storyPoints: schema.issue.storyPoints,
            assigneeId: schema.issue.assigneeId,
            assigneeName: schema.user.name,
            parentId: schema.issue.parentId,
            epicId: schema.issue.epicId,
          })
          .from(schema.issue)
          .leftJoin(schema.user, eq(schema.user.id, schema.issue.assigneeId))
          .where(
            and(
              eq(schema.issue.projectId, project.id),
              or(eq(schema.issue.parentId, issue.id), eq(schema.issue.epicId, issue.id)),
              isNull(schema.issue.archivedAt),
            ),
          )
          .orderBy(asc(schema.issue.keySeq)),
        issue.parentId
          ? tx
              .select({ id: schema.issue.id, keySeq: schema.issue.keySeq, title: schema.issue.title, typeId: schema.issue.typeId })
              .from(schema.issue)
              .where(eq(schema.issue.id, issue.parentId))
              .then((r) => r[0] ?? null)
          : Promise.resolve(null),
        issue.epicId
          ? tx
              .select({ id: schema.issue.id, keySeq: schema.issue.keySeq, title: schema.issue.title })
              .from(schema.issue)
              .where(eq(schema.issue.id, issue.epicId))
              .then((r) => r[0] ?? null)
          : Promise.resolve(null),
      ]);

      const canManageProject = await requireProjectAdmin(tx, { ...ctx, projectId: project.id })
        .then(() => true)
        .catch((err) => {
          if (err instanceof ForbiddenError) return false;
          throw err;
        });

      return {
        project,
        issue,
        type,
        status,
        comments: commentsWithReactions,
        users,
        currentUserId: ctx.userId,
        isWatching,
        history,
        statuses,
        allTypes,
        attachments,
        checklist,
        links,
        propertyDefinitions,
        orgMembers,
        priorityLevels,
        candidateEpics,
        boardSprints,
        canManageProject,
        children,
        parent,
        epic,
      };
    });
  });

const archiveIssueSchema = z.object({ issueId: z.string() });

/** Soft delete, gated to project admin/lead — see packages/core/src/issue.ts's archiveIssue. */
export const archiveIssueFn = createServerFn({ method: "POST" })
  .validator(archiveIssueSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      const [issue] = await tx.select({ projectId: schema.issue.projectId }).from(schema.issue).where(eq(schema.issue.id, data.issueId));
      if (!issue) throw new NotFoundError(`Issue ${data.issueId} not found`);
      await requireProjectAdmin(tx, { ...ctx, projectId: issue.projectId });
      await archiveIssue(tx, data.issueId, { actorId: ctx.userId, origin: "user" });
    });
    return { ok: true } as const;
  });

export const restoreIssueFn = createServerFn({ method: "POST" })
  .validator(archiveIssueSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      const [issue] = await tx.select({ projectId: schema.issue.projectId }).from(schema.issue).where(eq(schema.issue.id, data.issueId));
      if (!issue) throw new NotFoundError(`Issue ${data.issueId} not found`);
      await requireProjectAdmin(tx, { ...ctx, projectId: issue.projectId });
      await restoreIssue(tx, data.issueId, { actorId: ctx.userId, origin: "user" });
    });
    return { ok: true } as const;
  });

const addCommentSchema = z.object({
  issueId: z.string(),
  bodyJson: z.array(z.record(z.string(), z.unknown())).min(1),
  parentCommentId: z.string().optional(),
});

export const addCommentFn = createServerFn({ method: "POST" })
  .validator(addCommentSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) =>
      addComment(tx, {
        issueId: data.issueId,
        authorId: ctx.userId,
        // Zod's z.record(z.string(), z.unknown()) infers Record<string,
        // unknown>, which — since `unknown` isn't structurally assignable to
        // Json — TS won't accept as Json[] even though every value it holds
        // is real jsonb-serializable data (BlockNote Block[]); same
        // intentionally-loose-validator-then-cast pattern as
        // updateIssueCustomFieldFn's `merged` below.
        bodyJson: data.bodyJson as Json,
        parentCommentId: data.parentCommentId,
      }),
    );
  });

const updateCommentSchema = z.object({
  commentId: z.string(),
  bodyJson: z.array(z.record(z.string(), z.unknown())).min(1),
});

/**
 * Edits the caller's own comment. Core refuses anyone else with ForbiddenError,
 * so the author check lives there, not in this adapter.
 */
export const updateCommentFn = createServerFn({ method: "POST" })
  .validator(updateCommentSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) =>
      updateComment(tx, { commentId: data.commentId, actorId: ctx.userId, bodyJson: data.bodyJson as Json }),
    );
  });

const listCommentRevisionsSchema = z.object({ commentId: z.string() });

/** Prior bodies of a comment, newest first. Visibility comes from RLS on the comment's issue. */
export const listCommentRevisionsFn = createServerFn({ method: "POST" })
  .validator(listCommentRevisionsSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => listCommentRevisions(tx, data.commentId));
  });

const setCommentReactionSchema = z.object({
  commentId: z.string(),
  emoji: z.string(),
  on: z.boolean(),
});

/** Anyone who can comment on the issue can react to a comment: same visibility gate as addCommentFn. */
export const setCommentReactionFn = createServerFn({ method: "POST" })
  .validator(setCommentReactionSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      if (data.on) {
        await addCommentReaction(tx, { organizationId: ctx.organizationId, commentId: data.commentId, userId: ctx.userId, emoji: data.emoji, origin: "user" });
      } else {
        await removeCommentReaction(tx, { commentId: data.commentId, userId: ctx.userId, emoji: data.emoji });
      }
    });
    return { ok: true } as const;
  });

const updateDescriptionSchema = z.object({ issueId: z.string(), descriptionJson: z.array(z.record(z.string(), z.unknown())).nullable() });

/**
 * Accepts the rich editor's real BlockNote block JSON directly (no more
 * server-side {text: string} wrapping) — description is now a full
 * BlockNote document, same shape addCommentFn's bodyJson uses.
 */
export const updateIssueDescriptionFn = createServerFn({ method: "POST" })
  .validator(updateDescriptionSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) =>
      // Same z.unknown()-vs-Json structural cast as addCommentFn's bodyJson above.
      updateIssue(tx, data.issueId, { descriptionJson: data.descriptionJson as Json, actorId: ctx.userId }),
    );
    return { ok: true } as const;
  });

const updateTitleSchema = z.object({ issueId: z.string(), title: z.string().min(1) });

export const updateIssueTitleFn = createServerFn({ method: "POST" })
  .validator(updateTitleSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { title: data.title, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updateAssigneeSchema = z.object({ issueId: z.string(), assigneeId: z.string().nullable() });

export const updateIssueAssigneeFn = createServerFn({ method: "POST" })
  .validator(updateAssigneeSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { assigneeId: data.assigneeId, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updatePrioritySchema = z.object({
  issueId: z.string(),
  // priority is now a project-configurable key (see packages/core/src/
  // priority.ts), not a fixed enum — validity is enforced implicitly since
  // the UI only ever offers keys from listPriorityLevelsFn, same trust
  // level as statusId/typeId elsewhere in this file.
  priority: z.string().min(1),
});

export const updateIssuePriorityFn = createServerFn({ method: "POST" })
  .validator(updatePrioritySchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { priority: data.priority, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updateIssueDatesSchema = z.object({
  issueId: z.string(),
  startDate: z.iso.datetime().nullable().optional(),
  dueDate: z.iso.datetime().nullable().optional(),
});

export const updateIssueDatesFn = createServerFn({ method: "POST" })
  .validator(updateIssueDatesSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) =>
      updateIssue(tx, data.issueId, {
        startDate: data.startDate !== undefined ? (data.startDate ? new Date(data.startDate) : null) : undefined,
        dueDate: data.dueDate !== undefined ? (data.dueDate ? new Date(data.dueDate) : null) : undefined,
        actorId: ctx.userId,
      }),
    );
    return { ok: true } as const;
  });

const updateIssueEpicSchema = z.object({ issueId: z.string(), epicId: z.string().nullable() });

export const updateIssueEpicFn = createServerFn({ method: "POST" })
  .validator(updateIssueEpicSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { epicId: data.epicId, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updateIssueTypeSchema = z.object({ issueId: z.string(), typeId: z.string() });

export const updateIssueTypeFn = createServerFn({ method: "POST" })
  .validator(updateIssueTypeSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { typeId: data.typeId, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updateIssueLabelsSchema = z.object({ issueId: z.string(), labels: z.array(z.string()) });

export const updateIssueLabelsFn = createServerFn({ method: "POST" })
  .validator(updateIssueLabelsSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { labels: data.labels, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updateIssueStoryPointsSchema = z.object({ issueId: z.string(), storyPoints: z.number().nullable() });

export const updateIssueStoryPointsFn = createServerFn({ method: "POST" })
  .validator(updateIssueStoryPointsSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssue(tx, data.issueId, { storyPoints: data.storyPoints, actorId: ctx.userId }));
    return { ok: true } as const;
  });

const updateCustomFieldSchema = z.object({
  issueId: z.string(),
  key: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]),
});

/**
 * issue.customFields is a full-replace column (see packages/core/src/
 * issue.ts's updateIssue) — there's no partial jsonb merge at the DB layer,
 * so setting just ONE property's value means reading the current blob,
 * merging this one key in, and writing the whole object back. Never
 * touches any other key.
 */
export const updateIssueCustomFieldFn = createServerFn({ method: "POST" })
  .validator(updateCustomFieldSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => updateIssueCustomField(tx, data.issueId, data.key, data.value as Json, { actorId: ctx.userId }));
  });

const toggleWatchSchema = z.object({ issueId: z.string(), watching: z.boolean() });

export const toggleWatchFn = createServerFn({ method: "POST" })
  .validator(toggleWatchSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) =>
      setWatching(tx, { issueId: data.issueId, userId: ctx.userId, watching: data.watching }),
    );
    return { ok: true } as const;
  });
