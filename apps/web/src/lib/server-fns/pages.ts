import { createServerFn } from "@tanstack/react-start";
import { notFound } from "@tanstack/react-router";
import * as z from "zod";
import { loadEnv } from "@kompast/env";
import { eq, inArray, schema, type Json } from "@kompast/db";
import * as Y from "yjs";
import { createServerEditor } from "../server-editor";
import {
  createPage,
  createIssue,
  getPage,
  listPageTree,
  updatePageMeta,
  movePage,
  archivePage,
  restorePage,
  duplicatePage,
  listArchivedPages,
  permanentlyDeletePage,
  listTemplatePages,
  canAccessPage,
  filterAccessiblePages,
  addPageComment,
  updatePageComment,
  listPageCommentRevisions,
  notifyPageBodyMention,
  listPageComments,
  resolvePageComment,
  toggleFavoritePage,
  listFavoritePageIds,
  linkEntities,
  unlinkEntities,
  listOutgoingLinks,
  listBacklinks,
  signCollabToken,
  createShareLink,
  listShareLinks,
  revokeShareLink,
  listPageVersions,
  getPageVersionSnapshot,
  resolveDefaultCreationTarget,
  withAuthorizedTenant,
  ForbiddenError,
  canManagePageAccess,
  canRemovePage,
  requireCanRemovePage,
  getPageAccess,
  grantPageAccess,
  removePagePermission,
  listDepartedMemberPages,
  recoverDepartedMemberPage,
  requirePageAccess,
  requireCanCopyPage,
  requireCanMovePage,
  canCopyPage,
  duplicatePageTree,
  collectDescendantIds,
  requireCanManagePageAccess,
  NotFoundError,
  UserFacingError,
} from "@kompast/core";
import { requireAuthContext } from "../session";
import { requestPageAssetUpload } from "@kompast/storage/page-assets";

const PAGE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const PAGE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/**
 * Presigns an upload for an image pasted or dropped into a doc (edit access)
 * or a page comment (comment access). The image is stored under the page, so
 * /api/page-assets serves it to exactly the people who can see the page.
 */
export const requestPageImageUploadFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      pageId: z.string(),
      contentType: z.enum(PAGE_IMAGE_TYPES),
      sizeBytes: z.number().int().positive().max(PAGE_IMAGE_MAX_BYTES),
      purpose: z.enum(["content", "comment"]),
    }),
  )
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => requirePageAccess(tx, data.pageId, ctx, data.purpose === "content" ? "edit" : "comment"));
    return requestPageAssetUpload(data.pageId, data.contentType, PAGE_IMAGE_MAX_BYTES);
  });

export const listPageTreeFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAuthContext();
  return withAuthorizedTenant(ctx, async (tx) => {
    const [pages, favoriteIds] = await Promise.all([
      listPageTree(tx, ctx.organizationId, null),
      listFavoritePageIds(tx, ctx.userId),
    ]);
    const visible = await filterAccessiblePages(tx, pages, ctx);
    return { pages: visible, favoriteIds };
  });
});

/**
 * Creator names for the docs list page ("Created by" column). Kept separate from
 * listPageTreeFn, which the sidebar and editor also consume. Returns only id+name for
 * the distinct createdBy ids of the pages the caller can see in the workspace tree.
 */
export const listPageCreatorsFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAuthContext();
  return withAuthorizedTenant(ctx, async (tx) => {
    const visible = await filterAccessiblePages(tx, await listPageTree(tx, ctx.organizationId, null), ctx);
    const creatorIds = [...new Set(visible.map((p) => p.createdBy).filter((id): id is string => !!id))];
    const creators =
      creatorIds.length > 0
        ? await tx.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, creatorIds))
        : [];
    return { creators };
  });
});

/** The project's own "Docs" tab — same tree, scoped to pages filed under this project instead of workspace-level ones. */
export const listProjectPagesFn = createServerFn({ method: "GET" })
  .validator((projectId: string) => projectId)
  .handler(async ({ data: projectId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      const pages = await listPageTree(tx, ctx.organizationId, projectId);
      return filterAccessiblePages(tx, pages, ctx);
    });
  });

const createPageSchema = z.object({
  title: z.string().optional(),
  parentPageId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  /** Team space. RLS's WITH CHECK rejects the insert unless the caller is in that team (or the super admin). */
  teamId: z.string().nullable().optional(),
  /** The caller's own Private space. Never an arbitrary user id: the owner is always the caller. */
  private: z.boolean().optional(),
  type: z.enum(["doc", "template"]).optional(),
});

export const createPageFn = createServerFn({ method: "POST" })
  .validator(createPageSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      if (data.parentPageId) await requirePageAccess(tx, data.parentPageId, ctx, "edit");
      return createPage(tx, {
        organizationId: ctx.organizationId,
        title: data.title,
        parentPageId: data.parentPageId,
        projectId: data.projectId,
        teamId: data.teamId,
        privateOwnerId: data.private ? ctx.userId : undefined,
        type: data.type,
        actorUserId: ctx.userId,
      });
    });
  });

export const getPageDetailFn = createServerFn({ method: "GET" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      // notFound(), not ForbiddenError: a page in another team's space or a
      // restricted page renders the same "not found, or no access" state
      // (see NoAccessState) rather than confirming it exists.
      if (!(await canAccessPage(tx, pageId, ctx, "view"))) throw notFound();
      const page = await getPage(tx, pageId);

      const canEdit = await canAccessPage(tx, pageId, ctx, "edit");
      const canTrash = canEdit && (await canRemovePage(tx, pageId, ctx, "trash"));
      const [children, comments, outgoingLinks, backlinks, shareLinks, favoriteIds] = await Promise.all([
        listPageTree(tx, ctx.organizationId, page.projectId).then((all) => all.filter((p) => p.parentPageId === page.id)),
        listPageComments(tx, pageId),
        listOutgoingLinks(tx, "page", pageId),
        listBacklinks(tx, "page", pageId),
        listShareLinks(tx, pageId),
        listFavoritePageIds(tx, ctx.userId),
      ]);
      const isFavorited = favoriteIds.includes(pageId);

      // Breadcrumb trail, root first. Walked server-side because the shell's
      // tree only holds workspace-level pages, not project-filed ones; the
      // visited-set guards against a (core-prevented) parent cycle.
      const ancestors: { id: string; title: string; icon: string | null; type: string }[] = [];
      const seen = new Set<string>([page.id]);
      let parentId = page.parentPageId;
      while (parentId && !seen.has(parentId) && ancestors.length < 12) {
        seen.add(parentId);
        const [parent] = await tx
          .select({ id: schema.page.id, title: schema.page.title, icon: schema.page.icon, type: schema.page.type, parentPageId: schema.page.parentPageId })
          .from(schema.page)
          .where(eq(schema.page.id, parentId));
        if (!parent) break;
        ancestors.unshift({ id: parent.id, title: parent.title, icon: parent.icon, type: parent.type });
        parentId = parent.parentPageId;
      }
      const [project] = page.projectId
        ? await tx
            .select({ id: schema.project.id, key: schema.project.key, name: schema.project.name, teamId: schema.project.teamId })
            .from(schema.project)
            .where(eq(schema.project.id, page.projectId))
        : [];

      const commentAuthorIds = [...new Set(comments.map((c) => c.authorId))];
      const userIds = [...new Set([...commentAuthorIds, page.createdBy].filter((id): id is string => !!id))];
      const users = userIds.length > 0 ? await tx.select().from(schema.user).where(inArray(schema.user.id, userIds)) : [];

      const linkedIssueIds = outgoingLinks.filter((l) => l.toType === "issue").map((l) => l.toId);
      const linkedIssues =
        linkedIssueIds.length > 0
          ? await tx
              .select({ id: schema.issue.id, title: schema.issue.title, keySeq: schema.issue.keySeq, projectId: schema.issue.projectId })
              .from(schema.issue)
              .where(inArray(schema.issue.id, linkedIssueIds))
          : [];
      const linkedProjectIds = [...new Set(linkedIssues.map((i) => i.projectId))];
      const linkedProjects =
        linkedProjectIds.length > 0
          ? await tx.select({ id: schema.project.id, key: schema.project.key, teamId: schema.project.teamId }).from(schema.project).where(inArray(schema.project.id, linkedProjectIds))
          : [];

      const backlinkPageIds = backlinks.filter((l) => l.fromType === "page").map((l) => l.fromId);
      const backlinkPages =
        backlinkPageIds.length > 0
          ? await tx.select({ id: schema.page.id, title: schema.page.title, icon: schema.page.icon }).from(schema.page).where(inArray(schema.page.id, backlinkPageIds))
          : [];

      const collabToken = signCollabToken({
        userId: ctx.userId,
        organizationId: ctx.organizationId,
        pageId,
        role: canEdit ? "edit" : "view",
      });

      return {
        page,
        ancestors,
        project: project ?? null,
        children,
        comments,
        users,
        linkedIssues,
        linkedProjects,
        backlinkPages,
        shareLinks,
        canEdit,
        canTrash,
        isFavorited,
        collabToken,
        collabWsUrl: loadEnv().COLLAB_WS_URL,
      };
    });
  });

/**
 * Lightweight sibling of getPageDetailFn: just enough to embed <DocEditor>
 * inline somewhere that isn't the full /docs/$pageId page (the Table tab's
 * minutes split-view) — skips comments/backlinks/children/share-links,
 * which that context doesn't render.
 */
export const getPageEditorAccessFn = createServerFn({ method: "GET" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      // notFound(), not ForbiddenError: a page in another team's space or a
      // restricted page renders the same "not found, or no access" state
      // (see NoAccessState) rather than confirming it exists.
      if (!(await canAccessPage(tx, pageId, ctx, "view"))) throw notFound();
      const page = await getPage(tx, pageId);
      const canEdit = await canAccessPage(tx, pageId, ctx, "edit");
      const collabToken = signCollabToken({ userId: ctx.userId, organizationId: ctx.organizationId, pageId, role: canEdit ? "edit" : "view" });
      return { page, canEdit, collabToken, collabWsUrl: loadEnv().COLLAB_WS_URL };
    });
  });

const updatePageMetaSchema = z.object({ pageId: z.string(), title: z.string().optional(), icon: z.string().nullable().optional() });

export const updatePageMetaFn = createServerFn({ method: "POST" })
  .validator(updatePageMetaSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "edit");
      await updatePageMeta(tx, data.pageId, { title: data.title, icon: data.icon });
    });
    return { ok: true } as const;
  });

const movePageSchema = z.object({ pageId: z.string(), parentPageId: z.string().nullable(), beforeId: z.string().optional(), afterId: z.string().optional() });

export const movePageFn = createServerFn({ method: "POST" })
  .validator(movePageSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireCanMovePage(tx, data.pageId, { parentPageId: data.parentPageId }, ctx);
      await movePage(tx, data.pageId, data);
    });
    return { ok: true } as const;
  });

export const archivePageFn = createServerFn({ method: "POST" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireCanRemovePage(tx, pageId, ctx, "trash");
      await archivePage(tx, pageId);
    });
    return { ok: true } as const;
  });

export const restorePageFn = createServerFn({ method: "POST" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, pageId, ctx, "edit");
      await restorePage(tx, pageId);
    });
    return { ok: true } as const;
  });

const duplicatePageSchema = z.object({ pageId: z.string(), titleSuffix: z.string().optional() });

export const duplicatePageFn = createServerFn({ method: "POST" })
  .validator(duplicatePageSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      return duplicatePageTree(tx, data.pageId, ctx, { titleSuffix: data.titleSuffix ?? "" });
    });
  });

/** What the row/header "⋯" menu may offer for a page. notFound() when the caller can't see it, like getPageDetailFn. */
export const getPageMenuAccessFn = createServerFn({ method: "GET" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      if (!(await canAccessPage(tx, pageId, ctx, "view"))) throw notFound();
      const canEdit = await canAccessPage(tx, pageId, ctx, "edit");
      const canTrash = canEdit && (await canRemovePage(tx, pageId, ctx, "trash"));
      const canCopy = await canCopyPage(tx, pageId, ctx);
      return { canEdit, canTrash, canCopy };
    });
  });

/**
 * Candidate parents for "Move to…": non-archived pages in every space the
 * caller can edit, minus the page itself and its sub-pages, and minus
 * personal pages that belong to someone else and weren't shared with the caller.
 */
export const listMoveTargetsFn = createServerFn({ method: "GET" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      if (!(await canAccessPage(tx, pageId, ctx, "view"))) throw notFound();
      const excluded = new Set([pageId, ...(await collectDescendantIds(tx, pageId))]);
      const all = await listPageTree(tx, ctx.organizationId);
      const candidates = all.filter(
        (p) => !excluded.has(p.id) && p.type !== "database" && (!p.privateOwnerId || p.privateOwnerId === ctx.userId || p.sharedWith.includes(ctx.userId)),
      );
      const editable = await filterAccessiblePages(tx, candidates, ctx, "edit");
      return editable.map((p) => ({
        id: p.id,
        title: p.title,
        icon: p.icon,
        parentPageId: p.parentPageId,
        projectId: p.projectId,
        teamId: p.teamId,
        privateOwnerId: p.privateOwnerId,
        isShared: p.sharedWith.length > 0,
      }));
    });
  });

export const toggleFavoritePageFn = createServerFn({ method: "POST" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, pageId, ctx, "view");
      return toggleFavoritePage(tx, pageId, ctx.userId);
    });
  });

const addPageCommentSchema = z
  .object({
    pageId: z.string(),
    blockId: z.string(),
    /** Legacy plain-text body. Kept so an existing caller still works; the doc comment box sends bodyJson instead. */
    text: z.string().min(1).optional(),
    /** A BlockNote Block[] from LiteEditor — may carry userMention nodes. */
    bodyJson: z.array(z.any()).min(1).optional(),
  })
  .refine((d) => d.text || d.bodyJson, { message: "A comment needs text or a body" });

export const addPageCommentFn = createServerFn({ method: "POST" })
  .validator(addPageCommentSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "comment");
      return addPageComment(tx, {
        pageId: data.pageId,
        blockId: data.blockId,
        authorId: ctx.userId,
        // The refine above guarantees one of the two is present.
        bodyJson: data.bodyJson ? (data.bodyJson as Json) : { text: data.text ?? "" },
      });
    });
  });

const updatePageCommentSchema = z.object({
  pageId: z.string(),
  commentId: z.string(),
  bodyJson: z.array(z.any()).min(1),
});

/**
 * Edits the caller's own doc comment. The comment must belong to the page in
 * the request, so a comment id from another page can't be edited through this one.
 */
export const updatePageCommentFn = createServerFn({ method: "POST" })
  .validator(updatePageCommentSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "comment");
      const [comment] = await tx
        .select({ pageId: schema.pageComment.pageId })
        .from(schema.pageComment)
        .where(eq(schema.pageComment.id, data.commentId));
      if (!comment || comment.pageId !== data.pageId) throw notFound();
      return updatePageComment(tx, { commentId: data.commentId, actorId: ctx.userId, bodyJson: data.bodyJson as Json });
    });
  });

const listPageCommentRevisionsSchema = z.object({ pageId: z.string(), commentId: z.string() });

/** Prior bodies of a doc comment, newest first. Needs view access to the page, the same bar as reading its comments. */
export const listPageCommentRevisionsFn = createServerFn({ method: "POST" })
  .validator(listPageCommentRevisionsSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "view");
      const [comment] = await tx
        .select({ pageId: schema.pageComment.pageId })
        .from(schema.pageComment)
        .where(eq(schema.pageComment.id, data.commentId));
      if (!comment || comment.pageId !== data.pageId) throw notFound();
      return listPageCommentRevisions(tx, data.commentId);
    });
  });

const notifyPageMentionSchema = z.object({ pageId: z.string(), userId: z.string() });

/**
 * Called once, when a person is picked from the @ menu in the doc body — see
 * Editor.tsx. Needs edit access, same as inserting the mention itself. Core
 * drops the caller and anyone who can't see the page.
 */
export const notifyPageMentionFn = createServerFn({ method: "POST" })
  .validator(notifyPageMentionSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "edit");
      await notifyPageBodyMention(tx, { organizationId: ctx.organizationId, pageId: data.pageId, actorId: ctx.userId, userId: data.userId });
    });
    return { ok: true } as const;
  });

export const resolvePageCommentFn = createServerFn({ method: "POST" })
  .validator((commentId: string) => commentId)
  .handler(async ({ data: commentId }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      const [comment] = await tx.select({ pageId: schema.pageComment.pageId }).from(schema.pageComment).where(eq(schema.pageComment.id, commentId));
      if (!comment) throw notFound();
      await requirePageAccess(tx, comment.pageId, ctx, "comment");
      await resolvePageComment(tx, commentId);
    });
    return { ok: true } as const;
  });

const linkIssueSchema = z.object({ pageId: z.string(), issueId: z.string() });

export const linkPageToIssueFn = createServerFn({ method: "POST" })
  .validator(linkIssueSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "edit");
      await linkEntities(tx, { organizationId: ctx.organizationId, fromType: "page", fromId: data.pageId, toType: "issue", toId: data.issueId, createdBy: ctx.userId });
    });
    return { ok: true } as const;
  });

export const unlinkPageFromIssueFn = createServerFn({ method: "POST" })
  .validator(linkIssueSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "edit");
      await unlinkEntities(tx, { fromType: "page", fromId: data.pageId, toType: "issue", toId: data.issueId });
    });
    return { ok: true } as const;
  });

const linkMentionSchema = z.object({ fromPageId: z.string(), toPageId: z.string() });

/** Called once, at the moment a mention is inserted into the editor — see Editor.tsx and KompastViewBlock's sibling, MentionInlineContent.tsx. */
export const linkPageMentionFn = createServerFn({ method: "POST" })
  .validator(linkMentionSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.fromPageId, ctx, "edit");
      await requirePageAccess(tx, data.toPageId, ctx, "view");
      await linkEntities(tx, {
        organizationId: ctx.organizationId,
        fromType: "page",
        fromId: data.fromPageId,
        toType: "page",
        toId: data.toPageId,
        kind: "mention",
        createdBy: ctx.userId,
      });
    });
    return { ok: true } as const;
  });

const createShareLinkSchema = z.object({
  pageId: z.string(),
  scope: z.enum(["view", "comment"]).optional(),
  // Omitted = signed_in. "public" is an explicit, UI-confirmed opt-in.
  access: z.enum(["signed_in", "public"]).optional(),
  includeEmbeds: z.boolean().optional(),
  password: z.string().min(1).optional(),
});

export const createShareLinkFn = createServerFn({ method: "POST" })
  .validator(createShareLinkSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      // A guest link publishes the page outside the workspace — an access-list decision, not a viewer's.
      await requireCanManagePageAccess(tx, data.pageId, ctx);
      return createShareLink(tx, { pageId: data.pageId, scope: data.scope, access: data.access, includeEmbeds: data.includeEmbeds, password: data.password, createdBy: ctx.userId });
    });
  });

export const revokeShareLinkFn = createServerFn({ method: "POST" })
  .validator((shareLinkId: string) => shareLinkId)
  .handler(async ({ data: shareLinkId }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      const [link] = await tx.select({ pageId: schema.shareLink.pageId }).from(schema.shareLink).where(eq(schema.shareLink.id, shareLinkId));
      if (!link) throw notFound();
      await requireCanManagePageAccess(tx, link.pageId, ctx);
      await revokeShareLink(tx, shareLinkId);
    });
    return { ok: true } as const;
  });

export const listTrashFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAuthContext();
  return withAuthorizedTenant(ctx, async (tx) => filterAccessiblePages(tx, await listArchivedPages(tx, ctx.organizationId), ctx));
});

export const permanentlyDeletePageFn = createServerFn({ method: "POST" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireCanRemovePage(tx, pageId, ctx, "delete");
      await permanentlyDeletePage(tx, pageId);
    });
    return { ok: true } as const;
  });

export const listTemplatePagesFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAuthContext();
  return withAuthorizedTenant(ctx, async (tx) => {
    const templates = await filterAccessiblePages(tx, await listTemplatePages(tx, ctx.organizationId), ctx);
    // Every project seeds its own "Sprint Minutes Template" — without the
    // owning project's name, the picker shows identical-looking rows.
    const projectIds = [...new Set(templates.map((t) => t.projectId).filter((v): v is string => !!v))];
    const projects =
      projectIds.length > 0
        ? await tx.select({ id: schema.project.id, key: schema.project.key, name: schema.project.name }).from(schema.project).where(inArray(schema.project.id, projectIds))
        : [];
    const byId = new Map(projects.map((p) => [p.id, p]));
    return templates.map((t) => ({ ...t, project: t.projectId ? byId.get(t.projectId) ?? null : null }));
  });
});

const setTemplateSchema = z.object({ pageId: z.string(), isTemplate: z.boolean() });

export const setPageTemplateFn = createServerFn({ method: "POST" })
  .validator(setTemplateSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "edit");
      // updatePageMeta would overwrite type "database", orphaning its properties and views.
      if ((await getPage(tx, data.pageId)).type === "database") throw new UserFacingError("A database can't be turned into a template");
      await updatePageMeta(tx, data.pageId, { type: data.isTemplate ? "template" : "doc" });
    });
    return { ok: true } as const;
  });

const newFromTemplateSchema = z.object({ templatePageId: z.string(), parentPageId: z.string().nullable().optional() });

export const createPageFromTemplateFn = createServerFn({ method: "POST" })
  .validator(newFromTemplateSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requireCanCopyPage(tx, data.templatePageId, ctx);
      if (data.parentPageId) await requirePageAccess(tx, data.parentPageId, ctx, "edit");
      return duplicatePage(tx, data.templatePageId, { actorUserId: ctx.userId, parentPageId: data.parentPageId, titleSuffix: "" });
    });
  });

export const listPageVersionsFn = createServerFn({ method: "GET" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      const [versions, allowed] = await Promise.all([listPageVersions(tx, pageId), canAccessPage(tx, pageId, ctx, "view")]);
      if (!allowed) throw notFound();

      const authorIds = [...new Set(versions.map((v) => v.authorId).filter((v): v is string => !!v))];
      const users = authorIds.length > 0 ? await tx.select().from(schema.user).where(inArray(schema.user.id, authorIds)) : [];
      return { versions, users };
    });
  });

const getVersionBlocksSchema = z.object({ pageId: z.string(), versionId: z.string() });

/**
 * Decodes a historical Yjs snapshot into BlockNote JSON so the client can
 * apply it to the LIVE editor via editor.replaceBlocks(...) — restoring by
 * overwriting ydoc_state directly would race with any client currently
 * connected to the page (their local Y.Doc would just resync its own state
 * back over the restore on the next save). Going through the live editor
 * makes a restore an ordinary collaborative edit like any other, which is
 * the only way it's guaranteed to converge correctly for all viewers.
 */
export const getPageVersionBlocksFn = createServerFn({ method: "POST" })
  .validator(getVersionBlocksSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    const snapshot = await withAuthorizedTenant(ctx, async (tx) => {
      const allowed = await canAccessPage(tx, data.pageId, ctx, "edit");
      if (!allowed) throw new ForbiddenError(`No edit access to page ${data.pageId}`);
      return getPageVersionSnapshot(tx, data.pageId, data.versionId);
    });
    if (!snapshot) throw new NotFoundError("Version not found");

    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, snapshot);
    const editor = createServerEditor();
    return editor.yDocToBlocks(ydoc, "document-store");
  });

const createIssueFromDocLineSchema = z.object({ pageId: z.string(), title: z.string().min(1) });

export const createIssueFromDocLineFn = createServerFn({ method: "POST" })
  .validator(createIssueFromDocLineSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requirePageAccess(tx, data.pageId, ctx, "edit");
      const page = await getPage(tx, data.pageId);
      if (!page.projectId) throw new UserFacingError("This document isn't filed under a project, so no issue can be created from it.");

      const { typeId, statusId } = await resolveDefaultCreationTarget(tx, page.projectId);
      const { issueId, keySeq } = await createIssue(tx, {
        organizationId: ctx.organizationId,
        projectId: page.projectId,
        typeId,
        statusId,
        title: data.title,
        reporterId: ctx.userId,
      });
      await linkEntities(tx, { organizationId: ctx.organizationId, fromType: "page", fromId: data.pageId, toType: "issue", toId: issueId, createdBy: ctx.userId });

      const [project] = await tx.select({ key: schema.project.key, teamId: schema.project.teamId }).from(schema.project).where(eq(schema.project.id, page.projectId));
      return { issueId, projectKey: project!.key, teamId: project!.teamId, keySeq: String(keySeq) };
    });
  });

const pageAccessSubjectSchema = z.object({ type: z.enum(["user", "team"]), id: z.string() });

/** Backs the Share popover's "People & teams with access" section — loaded when it opens. */
export const getPageAccessFn = createServerFn({ method: "GET" })
  .validator((pageId: string) => pageId)
  .handler(async ({ data: pageId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      if (!(await canAccessPage(tx, pageId, ctx, "view"))) throw notFound();
      const [access, canManage] = await Promise.all([getPageAccess(tx, pageId, ctx), canManagePageAccess(tx, pageId, ctx)]);
      return { ...access, canManage };
    });
  });

export const grantPageAccessFn = createServerFn({ method: "POST" })
  .validator(z.object({ pageId: z.string(), subject: pageAccessSubjectSchema, role: z.enum(["view", "comment", "edit", "full"]) }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      if (!(await canManagePageAccess(tx, data.pageId, ctx))) throw new ForbiddenError(`Cannot change access to page ${data.pageId}`);
      await grantPageAccess(tx, { ...data, actorUserId: ctx.userId });
      return { ok: true } as const;
    });
  });

export const revokePageAccessFn = createServerFn({ method: "POST" })
  .validator(z.object({ pageId: z.string(), subject: pageAccessSubjectSchema }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      if (!(await canManagePageAccess(tx, data.pageId, ctx))) throw new ForbiddenError(`Cannot change access to page ${data.pageId}`);
      await removePagePermission(tx, data.pageId, data.subject, ctx.userId);
      return { ok: true } as const;
    });
  });

/**
 * "Move to…" — re-homes a page (and its whole subtree, see core movePage)
 * at the root of another space. RLS's WITH CHECK is what stops moving into a
 * team/project the caller can't see; the edit check here covers the source.
 * Moving into Private takes the page away from everyone else, and moving a
 * Private/Shared page out exposes it, so both need the same right as
 * changing access (canManagePageAccess), not just edit.
 */
export const movePageToSpaceFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      pageId: z.string(),
      projectId: z.string().nullable(),
      teamId: z.string().nullable(),
      private: z.boolean().optional(),
      beforeId: z.string().optional(),
      afterId: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requireCanMovePage(tx, data.pageId, { parentPageId: null, space: { projectId: data.projectId, teamId: data.teamId, private: data.private } }, ctx);
      await movePage(tx, data.pageId, {
        parentPageId: null,
        beforeId: data.beforeId,
        afterId: data.afterId,
        space: { projectId: data.projectId, teamId: data.teamId, privateOwnerId: data.private ? ctx.userId : null },
      });
      return { ok: true } as const;
    });
  });

/** Settings → Departed members' pages (super admin only; core re-checks). */
export const listDepartedMemberPagesFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireAuthContext();
  return withAuthorizedTenant(ctx, (tx) => listDepartedMemberPages(tx, ctx));
});

export const recoverDepartedMemberPageFn = createServerFn({ method: "POST" })
  .validator(z.object({ pageId: z.string(), to: z.enum(["me", "workspace"]) }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => recoverDepartedMemberPage(tx, ctx, data));
    return { ok: true } as const;
  });
