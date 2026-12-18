import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import {
  addDatabaseProperty,
  addSelectOption,
  getDatabaseRow,
  listAccessibleDatabases,
  clearPersonalViewConfig,
  createDatabase,
  createDatabaseRow,
  convertTableToDatabase,
  createDatabaseView,
  deleteDatabaseProperty,
  deleteDatabaseView,
  getDatabase,
  listDatabaseMembers,
  moveDatabaseRow,
  queryDatabase,
  reorderDatabaseProperty,
  reorderDatabaseView,
  saveViewForEveryone,
  setDatabaseRowValues,
  setPersonalViewConfig,
  updateDatabaseProperty,
  updateDatabaseView,
  withAuthorizedTenant,
  type DatabaseViewConfig,
  type RowValue,
} from "@kompast/core";
import { requireAuthContext } from "../session";

/**
 * Thin adapters over packages/core/src/database*.ts (the one-implementation rule): zod-validate the
 * payload, resolve the session, call core inside withAuthorizedTenant. Origin is always "user".
 */
const origin = "user" as const;

const propertyType = z.enum(["text", "number", "select", "multi_select", "date", "person", "checkbox", "url"]);

const propertyOptions = z.object({
  options: z.array(z.object({ id: z.string().max(40).optional(), name: z.string().max(100), color: z.enum(["gray", "blue", "green", "amber", "red", "violet"]).optional() })).max(200).optional(),
  format: z.enum(["number", "percent", "currency"]).optional(),
  currency: z.string().max(3).optional(),
  includeTime: z.boolean().optional(),
});

const rowValue = z.union([
  z.string().max(10_000),
  z.number(),
  z.boolean(),
  z.array(z.string()).max(200),
  z.object({ start: z.string().max(40), end: z.string().max(40).nullable().optional() }),
]);
const rowValues = z.record(z.string(), rowValue.nullable());

const filterOperator = z.enum([
  "contains", "does_not_contain", "equals", "does_not_equal", "starts_with", "ends_with",
  "eq", "neq", "gt", "gte", "lt", "lte",
  "date_is", "date_before", "date_after", "date_on_or_before", "date_on_or_after", "date_between",
  "is", "is_not", "has_any", "has_none",
  "is_checked", "is_not_checked",
  "is_empty", "is_not_empty",
]);
const relativeDate = z.enum([
  "today", "tomorrow", "yesterday", "this_week", "last_week", "next_week", "this_month", "last_month", "next_month",
  "past_7_days", "next_7_days", "past_30_days", "next_30_days",
]);
const filterValue = z.union([
  z.string().max(10_000),
  z.number(),
  z.array(z.string().max(100)).max(200),
  z.object({ date: z.string().max(10) }),
  z.object({ start: z.string().max(10), end: z.string().max(10) }),
  z.object({ relative: relativeDate }),
]);
const filterCondition = z.object({ kind: z.literal("condition"), propertyId: z.string().max(100), operator: filterOperator, value: filterValue.optional() });
// Depth 2: the root group holds conditions and groups of conditions (see MAX_FILTER_DEPTH).
const nestedGroup = z.object({ kind: z.literal("group"), op: z.enum(["and", "or"]), children: z.array(filterCondition).max(50) });
const rootGroup = z.object({ kind: z.literal("group"), op: z.enum(["and", "or"]), children: z.array(z.union([filterCondition, nestedGroup])).max(50) });

/** DatabaseViewConfig. Core normalizes it again, so this only bounds sizes and shapes. */
const viewConfig = z.object({
  filter: rootGroup,
  sorts: z.array(z.object({ propertyId: z.string().max(100), direction: z.enum(["asc", "desc"]) })).max(10),
  visibleProperties: z.array(z.string().max(100)).max(200),
  columnWidths: z.record(z.string(), z.number()).optional(),
  groupByPropertyId: z.string().max(100).nullable().optional(),
  hideEmptyGroups: z.boolean().optional(),
});

const asConfig = (c: z.infer<typeof viewConfig>) => c as DatabaseViewConfig;
const asValues = (v: z.infer<typeof rowValues>) => v as Record<string, RowValue | null>;

const createDatabaseSchema = z.object({
  title: z.string().max(500).optional(),
  parentPageId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  teamId: z.string().nullable().optional(),
  /** The caller's own Private space (never an arbitrary owner). */
  private: z.boolean().optional(),
});

/** Creates a database (page of type "database" + default Status/Date properties + a Table view). Returns `{ pageId, viewId }`. */
export const createDatabaseFn = createServerFn({ method: "POST" })
  .validator(createDatabaseSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) =>
      createDatabase(tx, {
        organizationId: ctx.organizationId,
        actorUserId: ctx.userId,
        title: data.title,
        parentPageId: data.parentPageId,
        projectId: data.projectId,
        teamId: data.teamId,
        privateOwnerId: data.private ? ctx.userId : undefined,
        origin,
      }),
    );
  });

/** Schema, views (with the caller's personal configs) and `canEdit` of a database. */
export const getDatabaseFn = createServerFn({ method: "GET" })
  .validator(z.object({ databasePageId: z.string() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => getDatabase(tx, data.databasePageId, ctx));
  });

/** One page of rows for a view (or an explicit config). The client supplies its own `today` and `timeZone`. */
export const queryDatabaseFn = createServerFn({ method: "POST" })
  .validator(
    z.object({
      databasePageId: z.string(),
      viewId: z.string().optional(),
      config: viewConfig.optional(),
      search: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      timeZone: z.string().max(64),
    }),
  )
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => queryDatabase(tx, { ...data, config: data.config ? asConfig(data.config) : undefined }, ctx));
  });

/** People who can see the database, for person pickers. */
export const listDatabaseMembersFn = createServerFn({ method: "GET" })
  .validator(z.object({ databasePageId: z.string() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => listDatabaseMembers(tx, data.databasePageId, ctx));
  });

export const addDatabasePropertyFn = createServerFn({ method: "POST" })
  .validator(z.object({ databasePageId: z.string(), name: z.string().max(100), type: propertyType, options: propertyOptions.optional(), afterPropertyId: z.string().optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => addDatabaseProperty(tx, { ...data, origin }, ctx));
  });

/** Rename, change options, or change type. Returns `{ property, cleared }` (`cleared` = values dropped by a type change or option removal). */
export const updateDatabasePropertyFn = createServerFn({ method: "POST" })
  .validator(z.object({ propertyId: z.string(), name: z.string().max(100).optional(), type: propertyType.optional(), options: propertyOptions.optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => updateDatabaseProperty(tx, { ...data, origin }, ctx));
  });

export const deleteDatabasePropertyFn = createServerFn({ method: "POST" })
  .validator(z.object({ propertyId: z.string() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => deleteDatabaseProperty(tx, { ...data, origin }, ctx));
    return { ok: true } as const;
  });

export const reorderDatabasePropertyFn = createServerFn({ method: "POST" })
  .validator(z.object({ propertyId: z.string(), beforeId: z.string().optional(), afterId: z.string().optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => reorderDatabaseProperty(tx, { ...data, origin }, ctx));
    return { ok: true } as const;
  });

/** Creates a row; returns the new DatabaseRow. */
export const createDatabaseRowFn = createServerFn({ method: "POST" })
  .validator(z.object({ databasePageId: z.string(), title: z.string().max(500).optional(), values: rowValues.optional(), afterRowId: z.string().optional(), beforeRowId: z.string().optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => createDatabaseRow(tx, { ...data, values: data.values ? asValues(data.values) : undefined, origin }, ctx));
  });

/** Sets/clears values on a row (`null` clears; the key "title" renames). Returns the updated DatabaseRow. */
export const setDatabaseRowValuesFn = createServerFn({ method: "POST" })
  .validator(z.object({ rowPageId: z.string(), values: rowValues }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => setDatabaseRowValues(tx, { rowPageId: data.rowPageId, values: asValues(data.values), origin }, ctx));
  });

export const moveDatabaseRowFn = createServerFn({ method: "POST" })
  .validator(z.object({ rowPageId: z.string(), beforeId: z.string().optional(), afterId: z.string().optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => moveDatabaseRow(tx, { ...data, origin }, ctx));
    return { ok: true } as const;
  });

export const createDatabaseViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ databasePageId: z.string(), name: z.string().max(100), layout: z.enum(["table", "board"]).optional(), config: viewConfig.optional(), copyFromViewId: z.string().optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => createDatabaseView(tx, { ...data, config: data.config ? asConfig(data.config) : undefined, origin }, ctx));
  });

/** A shared change (needs edit access): everyone sees it. */
export const updateDatabaseViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string(), name: z.string().max(100).optional(), layout: z.enum(["table", "board"]).optional(), config: viewConfig.optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => updateDatabaseView(tx, { ...data, config: data.config ? asConfig(data.config) : undefined, origin }, ctx));
  });

export const deleteDatabaseViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => deleteDatabaseView(tx, { ...data, origin }, ctx));
    return { ok: true } as const;
  });

export const reorderDatabaseViewFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string(), beforeId: z.string().optional(), afterId: z.string().optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => reorderDatabaseView(tx, { ...data, origin }, ctx));
    return { ok: true } as const;
  });

/** Saves the caller's own version of a view ("only me"). Needs only view access. Returns the stored (normalized) config. */
export const setPersonalViewConfigFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string(), config: viewConfig }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => setPersonalViewConfig(tx, { viewId: data.viewId, config: asConfig(data.config) }, ctx));
  });

/** "Reset": drops the caller's personal changes to a view. */
export const clearPersonalViewConfigFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, (tx) => clearPersonalViewConfig(tx, data, ctx));
    return { ok: true } as const;
  });

/** "Save for everyone": the caller's personal config (or the given one) becomes the shared config; their personal one is cleared. Needs edit access. */
export const saveViewForEveryoneFn = createServerFn({ method: "POST" })
  .validator(z.object({ viewId: z.string(), config: viewConfig.optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => saveViewForEveryone(tx, { viewId: data.viewId, config: data.config ? asConfig(data.config) : undefined, origin }, ctx));
  });

/**
 * Turns a table's text (header row first, cells flattened to plain text) into a database under `pageId`
 * (needs edit access). Returns `{ databasePageId, viewId, rowCount, propertyTypes }`.
 */
export const convertTableToDatabaseFn = createServerFn({ method: "POST" })
  .validator(z.object({ pageId: z.string(), rows: z.array(z.array(z.string().max(10_000)).max(100)).min(1).max(5001), title: z.string().max(500).optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => convertTableToDatabase(tx, { ...data, origin }, ctx));
  });

/** One row (by its page id) with the database schema and people names, for the row page's properties panel. */
export const getDatabaseRowFn = createServerFn({ method: "GET" })
  .validator(z.object({ rowPageId: z.string() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => getDatabaseRow(tx, data.rowPageId, ctx));
  });

/** Appends one option to a select / multi_select property atomically (an existing name returns that option). */
export const addSelectOptionFn = createServerFn({ method: "POST" })
  .validator(z.object({ propertyId: z.string(), name: z.string().max(100), color: z.enum(["gray", "blue", "green", "amber", "red", "violet"]).optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => addSelectOption(tx, { ...data, origin }, ctx));
  });

/** Databases the caller can open in any space, for the embed picker. */
export const listAccessibleDatabasesFn = createServerFn({ method: "GET" })
  .validator(z.object({ search: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => listAccessibleDatabases(tx, ctx, data));
  });
