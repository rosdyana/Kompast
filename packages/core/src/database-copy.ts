import { asc, eq, inArray, schema, type Json } from "@kompast/db";
import type { Tx } from "./types";
import { id } from "./ids";
import { remapConfigPropertyIds, type DatabaseViewConfig } from "./database-view-config";

/**
 * Copies a database page's schema: its properties (new ids; select option ids
 * are kept, they are only unique within a property) and its views, with the
 * property ids inside each view's config remapped. Personal view configs are not
 * copied. Imports nothing from page.ts so page.ts can call it without a cycle.
 *
 * @returns old property id -> new property id.
 */
export async function copyDatabaseSchema(tx: Tx, sourcePageId: string, copyPageId: string, actorUserId: string): Promise<Map<string, string>> {
  const [copy] = await tx.select({ organizationId: schema.page.organizationId }).from(schema.page).where(eq(schema.page.id, copyPageId));
  if (!copy) throw new Error(`Page ${copyPageId} not found`);
  const props = await tx
    .select()
    .from(schema.databaseProperty)
    .where(eq(schema.databaseProperty.databasePageId, sourcePageId))
    .orderBy(asc(schema.databaseProperty.rank), asc(schema.databaseProperty.id));
  const map = new Map<string, string>(props.map((p) => [p.id, id("dbprop")]));
  if (props.length > 0) {
    await tx.insert(schema.databaseProperty).values(
      props.map((p) => ({
        id: map.get(p.id)!,
        organizationId: copy.organizationId,
        databasePageId: copyPageId,
        name: p.name,
        type: p.type,
        options: p.options,
        rank: p.rank,
      })),
    );
  }
  const views = await tx
    .select()
    .from(schema.databaseView)
    .where(eq(schema.databaseView.databasePageId, sourcePageId))
    .orderBy(asc(schema.databaseView.rank), asc(schema.databaseView.id));
  if (views.length > 0) {
    await tx.insert(schema.databaseView).values(
      views.map((v) => ({
        id: id("dbview"),
        organizationId: copy.organizationId,
        databasePageId: copyPageId,
        name: v.name,
        layout: v.layout,
        config: remapConfigPropertyIds(v.config as unknown as DatabaseViewConfig, map) as unknown as Json,
        rank: v.rank,
        createdBy: actorUserId,
      })),
    );
  }
  return map;
}

/**
 * Copies the property values of `rowMap`'s source rows onto their copies,
 * remapping property ids through `propertyMap` (from copyDatabaseSchema).
 *
 * @param rowMap old row page id -> new row page id (only rows that were actually copied)
 */
export async function copyDatabaseRowValues(tx: Tx, propertyMap: Map<string, string>, rowMap: Map<string, string>, organizationId: string): Promise<number> {
  const sourceRows = [...rowMap.keys()];
  if (sourceRows.length === 0 || propertyMap.size === 0) return 0;
  let copied = 0;
  const CHUNK = 500;
  for (let i = 0; i < sourceRows.length; i += CHUNK) {
    const values = await tx
      .select()
      .from(schema.pagePropertyValue)
      .where(inArray(schema.pagePropertyValue.pageId, sourceRows.slice(i, i + CHUNK)));
    const out = values.flatMap((v) => {
      const pageId = rowMap.get(v.pageId);
      const propertyId = propertyMap.get(v.propertyId);
      return pageId && propertyId ? [{ ...v, pageId, propertyId, organizationId, updatedAt: new Date() }] : [];
    });
    for (let j = 0; j < out.length; j += 1000) await tx.insert(schema.pagePropertyValue).values(out.slice(j, j + 1000));
    copied += out.length;
  }
  return copied;
}
