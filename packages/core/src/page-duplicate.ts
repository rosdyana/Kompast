import { and, asc, eq, inArray, isNull, schema } from "@kompast/db";
import type { Tx } from "./types";
import { id } from "./ids";
import { duplicatePage, placeCopyAfterSource } from "./page";
import { canCopyPage, requireCanCopyPage } from "./page-permission";
import { copyDatabaseRowValues, copyDatabaseSchema } from "./database-copy";

export interface DuplicatePageTreeResult {
  page: typeof schema.page.$inferSelect;
  /** Pages created, root included. */
  copiedCount: number;
  /** Sub-pages left out because the caller can't copy them (restricted), counted with their own subtrees. */
  skippedCount: number;
}

/**
 * Gives a copy its source's access list. Not for a copy in a personal space:
 * there the owner (and the Shared tree's root) decides access.
 */
async function copyRestrictions(tx: Tx, sourceId: string, copy: typeof schema.page.$inferSelect) {
  if (copy.privateOwnerId) return;
  const grants = await tx.select().from(schema.pagePermission).where(eq(schema.pagePermission.pageId, sourceId));
  if (grants.length === 0) return;
  await tx.insert(schema.pagePermission).values(grants.map((g) => ({ ...g, id: id("pageperm"), pageId: copy.id })));
}

/**
 * Duplicates a page together with its non-archived sub-pages. Only the root
 * gets `titleSuffix`; every descendant keeps its title and is filed under
 * its parent's copy, in the original order. The root copy sits directly
 * below the original.
 *
 * The subtree is snapshotted before anything is copied, so copying a page
 * into its own subtree (opts.parentPageId) terminates instead of chasing
 * the copies it just made.
 *
 * Restrictions survive the copy: each copied page gets its source's access
 * list (copyRestrictions), so duplicating a parent never turns a restricted
 * sub-page into one its whole space can read. A restricted sub-page the
 * caller can't copy (see canCopyPage) is skipped along with everything under
 * it; skippedCount reports how many were left out.
 * duplicatePage itself stays single-page — sprint docs and templates rely on it.
 */
export async function duplicatePageTree(
  tx: Tx,
  pageId: string,
  ctx: { userId: string; organizationId: string },
  opts: { parentPageId?: string | null; titleSuffix?: string } = {},
): Promise<DuplicatePageTreeResult> {
  await requireCanCopyPage(tx, pageId, ctx);

  // Snapshot: parent id -> non-archived children, in rank order.
  const childrenOf = new Map<string, string[]>();
  const queue = [pageId];
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    const kids = await tx
      .select({ id: schema.page.id })
      .from(schema.page)
      .where(and(eq(schema.page.parentPageId, current), isNull(schema.page.archivedAt)))
      .orderBy(asc(schema.page.rank), asc(schema.page.id));
    const ids = kids.map((k) => k.id).filter((k) => !order.includes(k) && !queue.includes(k));
    childrenOf.set(current, ids);
    queue.push(...ids);
  }

  const created = await duplicatePage(tx, pageId, {
    actorUserId: ctx.userId,
    parentPageId: opts.parentPageId,
    titleSuffix: opts.titleSuffix ?? "",
    skipDatabaseSchema: true,
  });
  const root = await placeCopyAfterSource(tx, created, pageId);
  await copyRestrictions(tx, pageId, root);
  let copiedCount = 1;
  let skippedCount = 0;
  // source page id -> copy id, for every copied page, so a database's rows can be matched with their copies.
  const copies = new Map<string, string>([[pageId, root.id]]);

  const countSubtree = (sourceId: string): number => 1 + (childrenOf.get(sourceId) ?? []).reduce((n, c) => n + countSubtree(c), 0);
  const copyChildren = async (sourceId: string, copyId: string) => {
    for (const childId of childrenOf.get(sourceId) ?? []) {
      if (!(await canCopyPage(tx, childId, ctx))) {
        skippedCount += countSubtree(childId);
        continue;
      }
      const copy = await duplicatePage(tx, childId, { actorUserId: ctx.userId, parentPageId: copyId, titleSuffix: "", skipDatabaseSchema: true });
      copies.set(childId, copy.id);
      await copyRestrictions(tx, childId, copy);
      copiedCount++;
      await copyChildren(childId, copy.id);
    }
  };
  await copyChildren(pageId, root.id);

  // Databases: schema and views for every copied database page, then the values of the rows that were copied.
  const sources = [...copies.keys()];
  const databases = await tx
    .select({ id: schema.page.id })
    .from(schema.page)
    .where(and(inArray(schema.page.id, sources), eq(schema.page.type, "database")));
  for (const db of databases) {
    const propertyMap = await copyDatabaseSchema(tx, db.id, copies.get(db.id)!, ctx.userId);
    const rowMap = new Map<string, string>((childrenOf.get(db.id) ?? []).flatMap((rowId) => (copies.has(rowId) ? [[rowId, copies.get(rowId)!] as [string, string]] : [])));
    await copyDatabaseRowValues(tx, propertyMap, rowMap, root.organizationId);
  }

  return { page: root, copiedCount, skippedCount };
}
