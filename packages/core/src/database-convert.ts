import { eq, schema, type Json } from "@kompast/db";
import { generateNKeysBetween } from "fractional-indexing";
import type { Tx } from "./types";
import { id } from "./ids";
import { InvalidInputError } from "./errors";
import { requirePageAccess } from "./page-permission";
import type { AuthContext } from "./permissions";
import { createDatabase, requireDatabasePage, type DatabaseOrigin, type PropertyOptions, type SelectOption } from "./database";
import { detectSlashOrder, parseCheckboxCell, parseDateCell, parseNumberCell, type SlashDateOrder } from "./database-parse";
import { SELECT_OPTION_COLORS, type DatabaseViewConfig, type PropertyType } from "./database-view-config";

/** Input of convertTableToDatabase. */
export interface ConvertTableInput {
  /** The page holding the table; the new database is created as its child. */
  pageId: string;
  /** `rows[0]` is the header row; every cell is plain text. */
  rows: string[][];
  /** Default "Table". */
  title?: string;
  origin: DatabaseOrigin;
  originClient?: string;
}

/** Result of convertTableToDatabase. */
export interface ConvertTableResult {
  databasePageId: string;
  viewId: string;
  rowCount: number;
  /** Property name (as created) -> inferred type. The first column is the row title and not listed. */
  propertyTypes: Record<string, PropertyType>;
}

export { parseNumberCell, parseDateCell, parseCheckboxCell, detectSlashOrder, type SlashDateOrder } from "./database-parse";

const MAX_ROWS = 5000;
const MAX_COLUMNS = 100;
/** True when every non-empty cell is a number written with a trailing % (the column becomes a percent number). */
export function isPercentColumn(cells: string[]): boolean {
  const vals = cells.map((c) => c.trim()).filter((c) => c !== "");
  return vals.length > 0 && vals.every((v) => v.endsWith("%") && parseNumberCell(v) !== null);
}

/** Infers a property type from a column's cells (empty cells ignored); see convertTableToDatabase. */
export function inferColumnType(cells: string[]): PropertyType {
  const vals = cells.map((c) => c.trim()).filter((c) => c !== "");
  if (vals.length === 0) return "text";
  if (vals.every((v) => parseNumberCell(v) !== null)) return "number";
  const order = detectSlashOrder(vals);
  if (vals.every((v) => parseDateCell(v, order) !== null)) return "date";
  if (vals.every((v) => parseCheckboxCell(v) !== null)) return "checkbox";
  if (vals.every((v) => /^https?:\/\/\S+$/i.test(v) && v.length <= 2048)) return "url";
  const distinct = new Set(vals);
  if (distinct.size <= 12 && vals.length / distinct.size >= 2 && [...distinct].every((v) => v.length <= 100)) return "select";
  return "text";
}

/**
 * Turns a table (header row + rows of plain text) into a database filed as a child of `pageId` (edit
 * access on it): the first column becomes the row title, every other column a property (blank header ->
 * "Column N", duplicates get " 2", " 3"...). Types are inferred per column: all numbers -> number
 * (1,234.5 accepted; when every value ends in % the property gets format "percent" and keeps the number as
 * written, 12% -> 12), all dates -> date (UTC days; DD/MM vs MM/DD detected per column, DD/MM when
 * ambiguous), all yes/no/y/n/ya/tidak/true/false/✓/✗/x -> checkbox, all URLs -> url, <= 12 distinct values each used twice on average -> select (options in
 * first-seen order), else text. Entirely blank rows are skipped. One transaction, batched inserts (no
 * per-row createPage), no embedding jobs; up to 5,000 rows and 100 columns.
 */
export async function convertTableToDatabase(tx: Tx, input: ConvertTableInput, ctx: AuthContext): Promise<ConvertTableResult> {
  await requirePageAccess(tx, input.pageId, ctx, "edit");
  const [header, ...body] = input.rows;
  if (!header || header.length === 0) throw new InvalidInputError("The table needs a header row");
  if (header.length > MAX_COLUMNS) throw new InvalidInputError(`A table can have at most ${MAX_COLUMNS} columns`);
  const data = body.filter((r) => r.some((c) => (c ?? "").trim() !== ""));
  if (data.length > MAX_ROWS) throw new InvalidInputError(`A table can have at most ${MAX_ROWS} rows`);
  const cell = (r: string[], c: number) => (r[c] ?? "").trim().slice(0, 10_000);

  const { pageId, viewId } = await createDatabase(tx, {
    organizationId: ctx.organizationId,
    actorUserId: ctx.userId,
    title: input.title?.trim() || "Table",
    parentPageId: input.pageId,
    defaults: false,
    origin: input.origin,
    originClient: input.originClient,
  });
  const dbPage = await requireDatabasePage(tx, pageId);

  // Properties
  const used = new Set<string>();
  const columns: { index: number; id: string; name: string; type: PropertyType; options: PropertyOptions; optionIds: Map<string, string>; dateOrder: SlashDateOrder }[] = [];
  for (let c = 1; c < header.length; c++) {
    let name = (header[c] ?? "").trim().slice(0, 100) || `Column ${c + 1}`;
    let n = 2;
    const base = name;
    while (used.has(name.toLowerCase())) name = `${base.slice(0, 95)} ${n++}`;
    used.add(name.toLowerCase());
    const colCells = data.map((r) => cell(r, c));
    const type = inferColumnType(colCells);
    const dateOrder = type === "date" ? detectSlashOrder(colCells.filter((v) => v !== "")) : "dmy";
    const options: PropertyOptions = {};
    const optionIds = new Map<string, string>();
    if (type === "select") {
      const opts: SelectOption[] = [];
      for (const r of data) {
        const v = cell(r, c);
        if (v && !optionIds.has(v)) {
          const o = { id: id("opt"), name: v, color: SELECT_OPTION_COLORS[opts.length % SELECT_OPTION_COLORS.length]! };
          opts.push(o);
          optionIds.set(v, o.id);
        }
      }
      options.options = opts;
    } else if (type === "number") options.format = isPercentColumn(colCells) ? "percent" : "number";
    else if (type === "date") options.includeTime = false;
    columns.push({ index: c, id: id("dbprop"), name, type, options, optionIds, dateOrder });
  }
  const propRanks = generateNKeysBetween(null, null, Math.max(columns.length, 1));
  if (columns.length > 0) {
    await tx.insert(schema.databaseProperty).values(
      columns.map((col, i) => ({ id: col.id, organizationId: ctx.organizationId, databasePageId: pageId, name: col.name, type: col.type, options: col.options as unknown as Json, rank: propRanks[i]! })),
    );
    // Show every column in the first view.
    const config: DatabaseViewConfig = { filter: { kind: "group", op: "and", children: [] }, sorts: [], visibleProperties: ["title", ...columns.map((c) => c.id)] };
    await tx.update(schema.databaseView).set({ config: config as unknown as Json }).where(eqView(viewId));
  }

  // Rows and values, batched
  const rowRanks = data.length > 0 ? generateNKeysBetween(null, null, data.length) : [];
  const rowIds = data.map(() => id("page"));
  for (let i = 0; i < data.length; i += 500) {
    await tx.insert(schema.page).values(
      data.slice(i, i + 500).map((r, j) => ({
        id: rowIds[i + j]!,
        organizationId: ctx.organizationId,
        projectId: dbPage.projectId,
        teamId: dbPage.teamId,
        privateOwnerId: dbPage.privateOwnerId,
        sharedWith: dbPage.sharedWith,
        parentPageId: pageId,
        title: cell(r, 0).slice(0, 500),
        type: "doc" as const,
        rank: rowRanks[i + j]!,
        createdBy: ctx.userId,
      })),
    );
  }
  type ValueInsert = typeof schema.pagePropertyValue.$inferInsert;
  const values: ValueInsert[] = [];
  data.forEach((r, i) => {
    for (const col of columns) {
      const v = cell(r, col.index);
      if (!v) continue;
      const base = { pageId: rowIds[i]!, propertyId: col.id, organizationId: ctx.organizationId };
      if (col.type === "number") values.push({ ...base, numberValue: parseNumberCell(v) });
      else if (col.type === "date") values.push({ ...base, dateStart: new Date(`${parseDateCell(v, col.dateOrder)}T00:00:00Z`) });
      else if (col.type === "checkbox") {
        if (parseCheckboxCell(v)) values.push({ ...base, boolValue: true });
      } else if (col.type === "select") values.push({ ...base, ids: [col.optionIds.get(v)!] });
      else values.push({ ...base, textValue: v });
    }
  });
  for (let i = 0; i < values.length; i += 1000) await tx.insert(schema.pagePropertyValue).values(values.slice(i, i + 1000));

  return { databasePageId: pageId, viewId, rowCount: data.length, propertyTypes: Object.fromEntries(columns.map((c) => [c.name, c.type])) };
}

function eqView(viewId: string) {
  return eq(schema.databaseView.id, viewId);
}
