import { and, desc, eq, inArray, isNull, isNotNull, ne, schema, sql } from "@kompast/db";
import type { Tx } from "./types";
import { id } from "./ids";
import { rankBetween } from "./rank";
import { enqueueReindex } from "./rag-queue";
import { UserFacingError } from "./errors";
import { copyDatabaseSchema } from "./database-copy";

export interface CreatePageInput {
  organizationId: string;
  /** Project space. Mutually exclusive with teamId; both null/omitted = the shared Workspace space. */
  projectId?: string | null;
  /** Team space (a team's own docs, not filed under one of its projects). */
  teamId?: string | null;
  /** Private space: the one user who can see it. Callers set it to the actor — RLS rejects anyone else. */
  privateOwnerId?: string | null;
  sprintId?: string | null;
  /** Marks a sprint's Action/Retrospective doc with its project (see page.sprintDocProjectId). Only sprint creation sets it. */
  sprintDocProjectId?: string | null;
  parentPageId?: string | null;
  title?: string;
  icon?: string;
  type?: "doc" | "template" | "database";
  /**
   * Skip the embedding-index job for this page. Only database rows set it: creating 5,000 rows must not
   * queue 5,000 jobs. A later title edit (updatePageMeta) or content edit (collab) still indexes the page.
   */
  skipReindex?: boolean;
  actorUserId: string;
}

/**
 * A page's space — see page.projectId/teamId's doc comment in
 * packages/db/src/schema/page.ts. RLS decides visibility from it, so every
 * page in one subtree must share it: a team-private child under a
 * Workspace parent would be invisible inside a visible tree, and a
 * Workspace child under a team parent would be readable by people who
 * can't see its parent. The same goes for Private: a shared child under a
 * private parent would leak, a private child under a shared parent would
 * vanish for everyone else.
 *
 * `sharedWith` turns a Private tree into a Shared one (people the owner
 * invited). It is part of the space for the same reason: every page of a
 * shared tree must be visible to the same people. Only
 * page-permission.ts's sharing functions change it on an existing tree.
 */
export interface PageSpace {
  projectId: string | null;
  teamId: string | null;
  privateOwnerId: string | null;
  sharedWith: string[];
}

const spaceColumns = {
  projectId: schema.page.projectId,
  teamId: schema.page.teamId,
  privateOwnerId: schema.page.privateOwnerId,
  sharedWith: schema.page.sharedWith,
};

export class PageSpaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageSpaceError";
  }
}

const sameMembers = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\0") === [...b].sort().join("\0");

function sameSpace(a: PageSpace, b: PageSpace) {
  return a.projectId === b.projectId && a.teamId === b.teamId && a.privateOwnerId === b.privateOwnerId && sameMembers(a.sharedWith, b.sharedWith);
}

/**
 * Resolves the space a new/moved page lands in. With a parent, the parent's
 * space wins, and an explicitly different one is a caller bug, not
 * something to silently override. Without a parent, the requested space
 * (defaulting to Workspace) is used as-is.
 */
async function resolveSpace(tx: Tx, parentPageId: string | null, requested: Partial<PageSpace>): Promise<PageSpace> {
  const projectId = requested.projectId ?? null;
  const teamId = requested.teamId ?? null;
  const privateOwnerId = requested.privateOwnerId ?? null;
  const sharedWith = privateOwnerId ? (requested.sharedWith ?? []) : [];
  if ([projectId, teamId, privateOwnerId].filter(Boolean).length > 1) {
    throw new PageSpaceError("A page belongs to exactly one space: a project, a team, or Private.");
  }
  if (!parentPageId) return { projectId, teamId, privateOwnerId, sharedWith };

  const [parent] = await tx.select(spaceColumns).from(schema.page).where(eq(schema.page.id, parentPageId));
  if (!parent) throw new PageSpaceError(`Parent page ${parentPageId} not found`);

  const explicit = requested.projectId !== undefined || requested.teamId !== undefined || requested.privateOwnerId !== undefined;
  // sharedWith isn't compared: under a parent it's always inherited, so an
  // explicit `private: true` under a Shared parent of the same owner is fine.
  if (explicit && !sameSpace({ ...parent, sharedWith: [] }, { projectId, teamId, privateOwnerId, sharedWith: [] })) {
    throw new PageSpaceError("A child page must be in the same space (workspace, team, project, or private) as its parent.");
  }
  return parent;
}

/** Siblings share the same (space, parentPageId). */
function siblingConditions(space: PageSpace, parentPageId: string | null) {
  return [
    parentPageId ? eq(schema.page.parentPageId, parentPageId) : isNull(schema.page.parentPageId),
    space.projectId ? eq(schema.page.projectId, space.projectId) : isNull(schema.page.projectId),
    space.teamId ? eq(schema.page.teamId, space.teamId) : isNull(schema.page.teamId),
    space.privateOwnerId ? eq(schema.page.privateOwnerId, space.privateOwnerId) : isNull(schema.page.privateOwnerId),
  ];
}

/** A new page always lands last among its siblings. */
async function nextSiblingRank(tx: Tx, space: PageSpace, parentPageId: string | null) {
  const [last] = await tx
    .select({ rank: schema.page.rank })
    .from(schema.page)
    .where(and(...siblingConditions(space, parentPageId)))
    .orderBy(desc(schema.page.rank), desc(schema.page.id))
    .limit(1);
  return rankBetween(last?.rank ?? null, null);
}

/**
 * Rank for a page dropped next to `neighbourId` among the target siblings
 * (archived ones included, the moved page excluded). Lands directly after the
 * neighbour (`side: "after"`) or directly before it. Tied sibling ranks
 * (legacy data) are repaired by re-ranking the siblings in order first.
 */
async function rankNextTo(tx: Tx, space: PageSpace, parentPageId: string | null, movedId: string, neighbourId: string, side: "after" | "before") {
  const siblings = await tx
    .select({ id: schema.page.id, rank: schema.page.rank })
    .from(schema.page)
    .where(and(...siblingConditions(space, parentPageId), ne(schema.page.id, movedId)))
    .orderBy(schema.page.rank, schema.page.id);
  const idx = siblings.findIndex((s) => s.id === neighbourId);
  if (idx < 0) throw new PageSpaceError(`Page ${neighbourId} is not next to the target position (it is not a sibling there).`);

  const bounds = () => {
    const lo = side === "after" ? idx : idx - 1;
    return { lo: siblings[lo]?.rank ?? null, hi: siblings[lo + 1]?.rank ?? null };
  };
  let { lo, hi } = bounds();
  if (lo !== null && hi !== null && lo >= hi) {
    let prev: string | null = null;
    for (const sib of siblings) {
      const next = rankBetween(prev, null);
      sib.rank = next;
      await tx.update(schema.page).set({ rank: next }).where(eq(schema.page.id, sib.id));
      prev = next;
    }
    ({ lo, hi } = bounds());
  }
  return rankBetween(lo, hi);
}

export async function createPage(tx: Tx, input: CreatePageInput) {
  const parentPageId = input.parentPageId ?? null;
  const space = await resolveSpace(tx, parentPageId, { projectId: input.projectId, teamId: input.teamId, privateOwnerId: input.privateOwnerId });
  const pageId = id("page");

  await tx.insert(schema.page).values({
    id: pageId,
    organizationId: input.organizationId,
    projectId: space.projectId,
    teamId: space.teamId,
    privateOwnerId: space.privateOwnerId,
    sharedWith: space.sharedWith,
    sprintId: input.sprintId ?? null,
    sprintDocProjectId: input.sprintDocProjectId ?? null,
    parentPageId,
    title: input.title ?? "",
    icon: input.icon,
    type: input.type ?? "doc",
    rank: await nextSiblingRank(tx, space, parentPageId),
    createdBy: input.actorUserId,
  });
  // Title alone is indexable, so every new page is queued. Its body (if any) is picked up by the next Yjs save.
  if (!input.skipReindex) await enqueueReindex(tx, { organizationId: input.organizationId, entityType: "page", entityId: pageId });

  const [page] = await tx.select().from(schema.page).where(eq(schema.page.id, pageId));
  return page!;
}

export async function getPage(tx: Tx, pageId: string) {
  const [page] = await tx.select().from(schema.page).where(eq(schema.page.id, pageId));
  if (!page) throw new Error(`Page ${pageId} not found`);
  return page;
}

/** The sprint's linked meeting-minutes doc, if one exists — null if the sprint has none (it was created without an actor, so none was ever created) or it's since been archived. */
export async function getSprintMinutesPage(tx: Tx, sprintId: string) {
  const [page] = await tx
    .select()
    .from(schema.page)
    .where(and(eq(schema.page.sprintId, sprintId), isNull(schema.page.archivedAt)));
  return page ?? null;
}

/**
 * All non-archived pages in a workspace (optionally scoped to one
 * project), flat — the client assembles parentPageId into a tree. A flat
 * list is simpler to keep correct under RLS and cheaper to diff on every
 * sidebar re-render than a recursive query would be.
 */
export async function listPageTree(tx: Tx, organizationId: string, projectId?: string | null) {
  const conditions = [eq(schema.page.organizationId, organizationId), isNull(schema.page.archivedAt)];
  if (projectId !== undefined) {
    conditions.push(projectId ? eq(schema.page.projectId, projectId) : isNull(schema.page.projectId));
  }
  // Database rows (children of a database page) never appear in tree payloads: the database shows as a leaf.
  conditions.push(
    sql`not exists (select 1 from page d where d.id = ${schema.page.parentPageId} and d.type = 'database')`,
  );
  return tx
    .select()
    .from(schema.page)
    .where(and(...conditions))
    .orderBy(schema.page.rank, schema.page.id);
}

/** Pages the caller's organization has archived (soft-deleted) — the trash view. */
export async function listArchivedPages(tx: Tx, organizationId: string) {
  return tx
    .select()
    .from(schema.page)
    .where(and(eq(schema.page.organizationId, organizationId), isNotNull(schema.page.archivedAt)))
    .orderBy(desc(schema.page.archivedAt));
}

/** Templates are just pages with type='template' — this is the picker list for "new from template". */
export async function listTemplatePages(tx: Tx, organizationId: string) {
  return tx
    .select()
    .from(schema.page)
    .where(and(eq(schema.page.organizationId, organizationId), eq(schema.page.type, "template"), isNull(schema.page.archivedAt)))
    .orderBy(schema.page.title);
}

/**
 * Hard delete — irreversible, unlike archivePage. Cascades to ydoc_state,
 * page_version, page_comment, page_permission, page_favorite (FK ON DELETE
 * CASCADE) but NOT to child pages, which are re-parented to the trash
 * root instead of being silently deleted with their parent.
 */
export async function permanentlyDeletePage(tx: Tx, pageId: string) {
  const [existing] = await tx.select({ organizationId: schema.page.organizationId }).from(schema.page).where(eq(schema.page.id, pageId));
  await tx.update(schema.page).set({ parentPageId: null }).where(eq(schema.page.parentPageId, pageId));
  await tx.delete(schema.page).where(eq(schema.page.id, pageId));
  // embedding rows have no FK to page, so the cascade above doesn't reach them — the worker deletes them explicitly.
  if (existing) await enqueueReindex(tx, { organizationId: existing.organizationId, entityType: "page", entityId: pageId, action: "delete" });
}

export interface UpdatePageMetaInput {
  title?: string;
  icon?: string | null;
  cover?: string | null;
  /** "database" is never a valid target or source: a doc can't become a database or the reverse (it would orphan or lack a schema). */
  type?: "doc" | "template" | "database";
}

export async function updatePageMeta(tx: Tx, pageId: string, patch: UpdatePageMetaInput) {
  if (patch.type !== undefined) {
    const [current] = await tx.select({ type: schema.page.type }).from(schema.page).where(eq(schema.page.id, pageId));
    if (current && (current.type === "database") !== (patch.type === "database")) throw new UserFacingError("A page can't be converted to or from a database.");
  }
  await tx.update(schema.page).set({ ...patch, updatedAt: new Date() }).where(eq(schema.page.id, pageId));
  if (patch.title !== undefined) {
    const [page] = await tx.select({ organizationId: schema.page.organizationId }).from(schema.page).where(eq(schema.page.id, pageId));
    if (page) await enqueueReindex(tx, { organizationId: page.organizationId, entityType: "page", entityId: pageId });
  }
}

/**
 * A sprint's Action/Retrospective doc (page.sprintDocProjectId) must stay
 * visible to the project's team: it may only move to the Workspace, to its
 * project's space, or to that project's team space, never into Private/Shared
 * or another team's/project's space. Checked per distinct marker in the moved
 * subtree. The project row can be RLS-hidden from the caller (a Workspace
 * sprint doc is visible to everyone), in which case only the Workspace, or the
 * project's own space, is acceptable.
 */
async function assertSprintDocsStayVisible(tx: Tx, subtreeIds: string[], space: PageSpace) {
  const markers = await tx
    .selectDistinct({ projectId: schema.page.sprintDocProjectId })
    .from(schema.page)
    .where(and(inArray(schema.page.id, subtreeIds), isNotNull(schema.page.sprintDocProjectId)));
  if (markers.length === 0) return;
  const personal = space.privateOwnerId !== null || space.sharedWith.length > 0;
  const inWorkspace = !personal && space.projectId === null && space.teamId === null;
  for (const { projectId } of markers) {
    if (!projectId) continue;
    let ok = !personal && (inWorkspace || space.projectId === projectId);
    if (!ok && !personal && space.projectId === null && space.teamId) {
      const [proj] = await tx.select({ teamId: schema.project.teamId }).from(schema.project).where(eq(schema.project.id, projectId));
      ok = !!proj && proj.teamId === space.teamId;
    }
    if (!ok) {
      throw new PageSpaceError(
        "This page contains a sprint's docs, which the project's team must be able to see. Move them to the workspace, the project's docs, or the project's team space instead.",
      );
    }
  }
}

/**
 * Re-parents/re-orders a page. Its space follows the new parent; at the
 * root it is `target.space` if given, otherwise unchanged. A space change
 * carries the whole subtree along, so the tree never straddles two spaces
 * (see PageSpace).
 */
export async function movePage(
  tx: Tx,
  pageId: string,
  target: { parentPageId: string | null; beforeId?: string; afterId?: string; space?: Partial<PageSpace> },
) {
  const page = await getPage(tx, pageId);
  const currentParentIsDatabase = page.parentPageId ? await isDatabasePage(tx, page.parentPageId) : false;
  if (target.parentPageId && target.parentPageId !== page.parentPageId && (await isDatabasePage(tx, target.parentPageId))) {
    throw new UserFacingError(
      currentParentIsDatabase ? "A row can't be moved into a different database." : "Use the database's New button to add rows.",
    );
  }
  if (target.parentPageId) {
    const descendants = await collectDescendantIds(tx, page.id);
    if (target.parentPageId === page.id || descendants.includes(target.parentPageId)) {
      throw new PageSpaceError("A page can't be moved under itself or one of its own sub-pages.");
    }
    const parent = await getPage(tx, target.parentPageId);
    if (parent.archivedAt) throw new PageSpaceError("A page can't be moved under a page that is in the trash.");
  }
  const space = target.parentPageId
    ? await resolveSpace(tx, target.parentPageId, {})
    : await resolveSpace(tx, null, target.space ?? page);
  if (!sameSpace(page, space)) await assertSprintDocsStayVisible(tx, [page.id, ...(await collectDescendantIds(tx, page.id))], space);
  // A Shared tree's roles live on its root (page-permission.ts). A sub-page
  // pulled out to the top level of the same Shared space becomes a root of
  // its own, so it takes a copy of the old root's grants with it.
  const oldRoot = page.parentPageId && !target.parentPageId && space.sharedWith.length > 0 ? await treeRootId(tx, page.id) : null;

  // Neither neighbour given: land last among the new siblings. afterId wins when both are given.
  const rank = target.afterId
    ? await rankNextTo(tx, space, target.parentPageId, page.id, target.afterId, "after")
    : target.beforeId
      ? await rankNextTo(tx, space, target.parentPageId, page.id, target.beforeId, "before")
      : await nextSiblingRank(tx, space, target.parentPageId);
  await tx
    .update(schema.page)
    .set({ parentPageId: target.parentPageId, rank, ...space, updatedAt: new Date() })
    .where(eq(schema.page.id, page.id));

  // A row leaving its database loses its property values (they belong to that database's schema).
  if (currentParentIsDatabase && target.parentPageId !== page.parentPageId) {
    await tx.delete(schema.pagePropertyValue).where(eq(schema.pagePropertyValue.pageId, page.id));
  }

  if (oldRoot && sameSpace(page, space)) {
    const grants = await tx.select().from(schema.pagePermission).where(eq(schema.pagePermission.pageId, oldRoot));
    if (grants.length > 0) {
      await tx.insert(schema.pagePermission).values(grants.map((g) => ({ ...g, id: id("pageperm"), pageId: page.id }))).onConflictDoNothing();
    }
  }

  if (!sameSpace(page, space)) {
    const descendantIds = await collectDescendantIds(tx, page.id);
    if (descendantIds.length > 0) {
      await tx
        .update(schema.page)
        .set({ ...space, updatedAt: new Date() })
        .where(inArray(schema.page.id, descendantIds));
    }
    const subtree = [page.id, ...descendantIds];
    // Entering or leaving a personal (Private/Shared) space drops the
    // subtree's grants. Coming in, the Shared tree's root decides roles (or
    // there are none, in Private). Going out, Shared invitations must not
    // turn into a restriction that locks out the owner, who never had a
    // grant row of their own.
    if (page.privateOwnerId || space.privateOwnerId) {
      await tx.delete(schema.pagePermission).where(inArray(schema.pagePermission.pageId, subtree));
    }
    // Moving into Private means "only me" (Notion: everyone else loses
    // access). Live guest links would quietly keep it public, so they're
    // revoked too. Publishing it again afterwards is an explicit choice.
    if (space.privateOwnerId && space.sharedWith.length === 0) {
      await tx
        .update(schema.shareLink)
        .set({ revokedAt: new Date() })
        .where(and(inArray(schema.shareLink.pageId, subtree), isNull(schema.shareLink.revokedAt)));
    }
  }
}

async function isDatabasePage(tx: Tx, pageId: string): Promise<boolean> {
  const [row] = await tx.select({ type: schema.page.type }).from(schema.page).where(eq(schema.page.id, pageId));
  return row?.type === "database";
}

/**
 * The top-level page of `pageId`'s tree. A whole tree shares one space
 * (resolveSpace), so every ancestor is visible to anyone who can see the
 * page. Bounded like the breadcrumb walk, against a corrupt cycle.
 */
export async function treeRootId(tx: Tx, pageId: string): Promise<string> {
  let current = pageId;
  for (let depth = 0; depth < 64; depth++) {
    const [row] = await tx.select({ parentPageId: schema.page.parentPageId }).from(schema.page).where(eq(schema.page.id, current));
    if (!row?.parentPageId) return current;
    current = row.parentPageId;
  }
  return current;
}

/** Every page below `pageId`, in one query whatever the depth. UNION (not UNION ALL) so a corrupt cycle terminates. */
export async function collectDescendantIds(tx: Tx, pageId: string): Promise<string[]> {
  const res = await tx.execute<{ id: string }>(sql`
    with recursive sub as (
      select id from page where parent_page_id = ${pageId}
      union
      select p.id from page p join sub on p.parent_page_id = sub.id
    )
    select id from sub where id <> ${pageId}`);
  return res.map((r) => r.id);
}

/**
 * Puts a fresh copy directly below its source instead of last. Does nothing
 * when the copy isn't the source's sibling (a copy of someone's Shared page
 * lands in the copier's own Private space).
 */
export async function placeCopyAfterSource(tx: Tx, copy: typeof schema.page.$inferSelect, sourceId: string) {
  const source = await getPage(tx, sourceId);
  if (copy.parentPageId !== source.parentPageId || !sameSpace(copy, source)) return copy;
  const rank = await rankNextTo(tx, copy, copy.parentPageId, copy.id, source.id, "after");
  await tx.update(schema.page).set({ rank }).where(eq(schema.page.id, copy.id));
  return { ...copy, rank };
}

/**
 * Cascades to descendants: archiving a page takes its whole subtree with
 * it, the same way deleting a folder does in most file managers — a lone
 * child left behind, not archived, with its parentPageId now pointing at
 * an archived (hidden) page, would silently vanish from the tree (see
 * restorePage's docstring for the same failure mode in reverse).
 *
 * Every row of the batch gets one shared timestamp, so restorePage can tell
 * which sub-pages went to the trash together with this page. Rows that were
 * already archived keep their earlier stamp (they were trashed separately).
 */
export async function archivePage(tx: Tx, pageId: string) {
  const descendantIds = await collectDescendantIds(tx, pageId);
  await tx
    .update(schema.page)
    .set({ archivedAt: new Date() })
    .where(and(inArray(schema.page.id, [pageId, ...descendantIds]), isNull(schema.page.archivedAt)));
}

/**
 * Restores a page together with the sub-pages that were trashed in the same
 * batch (same archivedAt stamp, see archivePage), walking down from the page.
 * A child trashed separately earlier has a different stamp and stays in the
 * trash, and so does everything under it.
 *
 * Restoring re-parents to the workspace root if the original parent is
 * gone or still archived — otherwise a restored page would sit under a
 * still-archived parent and never actually appear in the tree (listPageTree
 * filters out archived pages, so nothing renders the branch that would
 * contain it).
 */
export async function restorePage(tx: Tx, pageId: string) {
  const page = await getPage(tx, pageId);
  let parentPageId = page.parentPageId;
  if (parentPageId) {
    const [parent] = await tx.select().from(schema.page).where(eq(schema.page.id, parentPageId));
    if (!parent || parent.archivedAt) parentPageId = null;
  }
  const batch = page.archivedAt;
  const restoreIds = [pageId];
  if (batch) {
    const stamp = batch.getTime();
    let frontier = [pageId];
    while (frontier.length > 0) {
      const children = await tx
        .select({ id: schema.page.id, archivedAt: schema.page.archivedAt })
        .from(schema.page)
        .where(inArray(schema.page.parentPageId, frontier));
      frontier = children.filter((c) => c.archivedAt?.getTime() === stamp && !restoreIds.includes(c.id)).map((c) => c.id);
      restoreIds.push(...frontier);
    }
  }
  await tx.update(schema.page).set({ archivedAt: null, parentPageId }).where(eq(schema.page.id, pageId));
  if (restoreIds.length > 1) await tx.update(schema.page).set({ archivedAt: null }).where(inArray(schema.page.id, restoreIds.slice(1)));
}

/**
 * Copies the page row and, if it already has synced content, the current
 * Yjs state — so "use this template" (or plain duplicate) carries content
 * over instead of handing back an empty doc. Does not copy comments,
 * permissions, favorites, or child pages. A database copies its schema and
 * views (not its rows; duplicatePageTree copies those).
 */
export async function duplicatePage(
  tx: Tx,
  pageId: string,
  opts: {
    actorUserId: string;
    projectId?: string | null;
    teamId?: string | null;
    privateOwnerId?: string | null;
    sprintId?: string | null;
    /** Sprint-doc marker for the copy. Never inherited from the source: a user's duplicate of a sprint doc is an ordinary page. */
    sprintDocProjectId?: string | null;
    parentPageId?: string | null;
    titleSuffix?: string;
    /** Leave a database's schema and views uncopied (duplicatePageTree copies them itself, to get the property id map). */
    skipDatabaseSchema?: boolean;
  },
) {
  const source = await getPage(tx, pageId);
  // An explicit target space replaces the source's as a whole — passing
  // only projectId (e.g. a template copied into a project's sprint) must
  // not keep the source's teamId alongside it.
  const retarget = opts.projectId !== undefined || opts.teamId !== undefined || opts.privateOwnerId !== undefined;
  const projectId = retarget ? (opts.projectId ?? null) : source.projectId;
  const teamId = retarget ? (opts.teamId ?? null) : source.teamId;
  // A copy of a Private/Shared page lands in the copier's own Private
  // space: duplicating someone's Shared page must not mint a page that is
  // "owned" by them (RLS would refuse it) or shared with their invitees.
  const privateOwnerId = retarget ? (opts.privateOwnerId ?? null) : source.privateOwnerId ? opts.actorUserId : null;
  const parentPageId = opts.parentPageId !== undefined ? opts.parentPageId : source.parentPageId;

  const created = await createPage(tx, {
    organizationId: source.organizationId,
    // Under a parent, the parent decides the space (resolveSpace); only
    // pass it through for root-level copies so a duplicate-in-place of a
    // nested page doesn't trip the "explicitly different space" check.
    ...(parentPageId ? {} : { projectId, teamId, privateOwnerId }),
    sprintId: opts.sprintId,
    sprintDocProjectId: opts.sprintDocProjectId,
    parentPageId,
    title: `${source.title}${opts.titleSuffix ?? ""}`,
    icon: source.icon ?? undefined,
    // A copy of a database stays a database (a template becomes a doc). Rows are not copied here: duplicatePageTree does that.
    type: source.type === "database" ? "database" : "doc",
    actorUserId: opts.actorUserId,
  });
  if (source.type === "database" && !opts.skipDatabaseSchema) await copyDatabaseSchema(tx, source.id, created.id, opts.actorUserId);

  const [state] = await tx.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, source.id));
  if (state) {
    await tx.insert(schema.ydocState).values({ pageId: created.id, state: state.state });
  }

  return created;
}
