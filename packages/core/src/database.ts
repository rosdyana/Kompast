import { and, asc, desc, eq, inArray, isNull, sql, schema, type Json } from "@kompast/db";
import type { Tx } from "./types";
import { id } from "./ids";
import { rankBetween } from "./rank";
import { detectSlashOrder, parseDateForProperty } from "./database-parse";
import { InvalidInputError, NotFoundError, UserFacingError, ConflictError } from "./errors";
import { createPage, movePage, updatePageMeta } from "./page";
import { requirePageAccess, canAccessPage, filterAccessiblePages } from "./page-permission";
import { canUserSeeEntity, type AuthContext } from "./permissions";
import {
  DEFAULT_DATABASE_VIEW_CONFIG,
  SELECT_OPTION_COLORS,
  isConfigEqual,
  normalizeDatabaseViewConfig,
  type ConfigProperty,
  type DatabaseViewConfig,
  type PropertyType,
  type SelectOptionColor,
} from "./database-view-config";

/**
 * Notion-style databases: typed properties, rows (child pages), views.
 *
 * Conventions shared by every function here:
 *  - `tx` comes from withAuthorizedTenant; `ctx` is the caller ({ userId, organizationId }).
 *  - Mutations take `origin` (+ optional `originClient`) like createPage's callers. The page table has
 *    no origin column, so it is accepted for the attribution contract but not persisted today.
 *  - Mutations bump `page.updatedAt` of the row (values) or the database page (schema/views).
 *  - Nothing here enqueues embedding jobs: property values are not embedded.
 *  - Property values are NOT part of page version history.
 */

/** Where a mutation came from; same vocabulary as issues. */
export type DatabaseOrigin = "user" | "automation" | "mcp" | "api" | "import";

/** Colors an option can have; see SELECT_OPTION_COLOR_CSS. */
export type { SelectOptionColor };

/** One choice of a select / multi_select property. Option ids are unique within their property. */
export interface SelectOption {
  id: string;
  name: string;
  color: SelectOptionColor;
}

/** Type-specific settings of a property. */
export interface PropertyOptions {
  /** select, multi_select */
  options?: SelectOption[];
  /** number */
  format?: "number" | "percent" | "currency";
  /** number, when format is "currency": ISO 4217 code */
  currency?: string;
  /** date: false = a calendar day (stored at UTC midnight), true = a moment in time */
  includeTime?: boolean;
}

/** What a caller may pass as options; option ids and colors are filled in when missing. */
export interface PropertyOptionsInput {
  options?: { id?: string; name: string; color?: SelectOptionColor }[];
  format?: "number" | "percent" | "currency";
  currency?: string;
  includeTime?: boolean;
}

/** A stored column of a database (the title and created/edited columns are virtual, see VirtualPropertyId). */
export interface DatabaseProperty {
  id: string;
  databasePageId: string;
  name: string;
  type: PropertyType;
  options: PropertyOptions;
  rank: string;
}

/** A saved view. `config` is the shared config; see DatabaseViewConfig. */
export interface DatabaseView {
  id: string;
  databasePageId: string;
  name: string;
  layout: "table" | "board";
  config: DatabaseViewConfig;
  rank: string;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A cell value. text/url: string; number: number; select: option id; multi_select: option ids;
 * person: user ids; date: { start, end? } as ISO strings (YYYY-MM-DD for a date-only property, a full
 * ISO timestamp when includeTime); checkbox: boolean (only `true` is ever stored/returned).
 */
export type RowValue = string | number | boolean | string[] | { start: string; end?: string | null };

/** A row of a database, as returned by queries. `values` only has entries for properties that have a value. */
export interface DatabaseRow {
  pageId: string;
  title: string;
  icon: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  values: Record<string, RowValue>;
}

const NAME_MAX = 100;
const PROPERTY_MAX = 100;
const OPTION_MAX = 200;
const TEXT_MAX = 10_000;
const MULTI_MAX = 100;
const PERSON_MAX = 50;
const ALLOWED_URL_SCHEMES = ["http", "https", "mailto", "tel"];

// ---------------------------------------------------------------------------------------------------
// Loading + guards
// ---------------------------------------------------------------------------------------------------

type PropertyRow = typeof schema.databaseProperty.$inferSelect;
type ViewRow = typeof schema.databaseView.$inferSelect;

function toProperty(r: PropertyRow): DatabaseProperty {
  return { id: r.id, databasePageId: r.databasePageId, name: r.name, type: r.type, options: (r.options ?? {}) as PropertyOptions, rank: r.rank };
}

/** The properties of a database in display order. */
export async function listDatabaseProperties(tx: Tx, databasePageId: string): Promise<DatabaseProperty[]> {
  const rows = await tx
    .select()
    .from(schema.databaseProperty)
    .where(eq(schema.databaseProperty.databasePageId, databasePageId))
    .orderBy(asc(schema.databaseProperty.rank), asc(schema.databaseProperty.id));
  return rows.map(toProperty);
}

function toConfigProps(props: DatabaseProperty[]): ConfigProperty[] {
  return props.map((p) => ({ id: p.id, type: p.type }));
}

/**
 * A personal config, normalized. A property created after the override was last saved can't have been
 * hidden by its owner, so it is shown (appended at the end); one that is older than the override and absent
 * from it was hidden by the owner and stays hidden.
 */
function normalizePersonal(raw: unknown, savedAt: Date, props: DatabaseProperty[], createdAt: Map<string, Date>): DatabaseViewConfig {
  const cfg = normalizeDatabaseViewConfig(raw, toConfigProps(props));
  const added = props.filter((p) => (createdAt.get(p.id)?.getTime() ?? 0) > savedAt.getTime() && !cfg.visibleProperties.includes(p.id));
  if (added.length > 0) cfg.visibleProperties = [...cfg.visibleProperties, ...added.map((p) => p.id)];
  return cfg;
}

function toView(r: ViewRow, props: DatabaseProperty[]): DatabaseView {
  return {
    id: r.id,
    databasePageId: r.databasePageId,
    name: r.name,
    layout: r.layout,
    config: normalizeDatabaseViewConfig(r.config, toConfigProps(props)),
    rank: r.rank,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** The page row of a database; NotFoundError when it doesn't exist (or RLS hides it) or isn't a database. */
export async function requireDatabasePage(tx: Tx, databasePageId: string) {
  const [page] = await tx.select().from(schema.page).where(eq(schema.page.id, databasePageId));
  if (!page || page.type !== "database") throw new NotFoundError(`Database ${databasePageId} not found`);
  return page;
}

async function requireDatabaseAccess(tx: Tx, databasePageId: string, ctx: AuthContext, role: "view" | "edit") {
  await requirePageAccess(tx, databasePageId, ctx, role);
  return requireDatabasePage(tx, databasePageId);
}

async function loadProperty(tx: Tx, propertyId: string): Promise<PropertyRow> {
  const [row] = await tx.select().from(schema.databaseProperty).where(eq(schema.databaseProperty.id, propertyId));
  if (!row) throw new NotFoundError(`Property ${propertyId} not found`);
  return row;
}

async function loadView(tx: Tx, viewId: string): Promise<ViewRow> {
  const [row] = await tx.select().from(schema.databaseView).where(eq(schema.databaseView.id, viewId));
  if (!row) throw new NotFoundError(`View ${viewId} not found`);
  return row;
}

async function touchPage(tx: Tx, pageId: string) {
  await tx.update(schema.page).set({ updatedAt: new Date() }).where(eq(schema.page.id, pageId));
}

/** The row's page, checking it is a (non-database-root) child of a database. */
async function requireRowPage(tx: Tx, rowPageId: string) {
  const [row] = await tx.select().from(schema.page).where(eq(schema.page.id, rowPageId));
  if (!row) throw new NotFoundError(`Page ${rowPageId} not found`);
  const parent = row.parentPageId ? (await tx.select().from(schema.page).where(eq(schema.page.id, row.parentPageId)))[0] : undefined;
  if (!parent || parent.type !== "database") throw new InvalidInputError(`Page ${rowPageId} is not a database row`);
  return { row, database: parent };
}

function cleanName(raw: string, what: string): string {
  const name = raw.trim();
  if (!name) throw new InvalidInputError(`${what} name can't be empty`);
  if (name.length > NAME_MAX) throw new InvalidInputError(`${what} name can't be longer than ${NAME_MAX} characters`);
  return name;
}

// ---------------------------------------------------------------------------------------------------
// Ranks
// ---------------------------------------------------------------------------------------------------

/** New rank for `movedId` placed before/after a sibling (or last). Repairs tied ranks by re-ranking the siblings in order. */
function placeRank(items: { id: string; rank: string }[], movedId: string | null, place: { beforeId?: string; afterId?: string }) {
  const siblings = items.filter((i) => i.id !== movedId).sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id < b.id ? -1 : 1));
  const updates: { id: string; rank: string }[] = [];
  const neighbourId = place.afterId ?? place.beforeId;
  if (!neighbourId) return { rank: rankBetween(siblings.at(-1)?.rank ?? null, null), updates };
  const idx = siblings.findIndex((s) => s.id === neighbourId);
  if (idx < 0) throw new InvalidInputError(`${neighbourId} is not a sibling at the target position`);
  const bounds = () => {
    const lo = place.afterId ? idx : idx - 1;
    return { lo: siblings[lo]?.rank ?? null, hi: siblings[lo + 1]?.rank ?? null };
  };
  let { lo, hi } = bounds();
  if (lo !== null && hi !== null && lo >= hi) {
    let prev: string | null = null;
    for (const s of siblings) {
      const next = rankBetween(prev, null);
      if (next !== s.rank) updates.push({ id: s.id, rank: next });
      s.rank = next;
      prev = next;
    }
    ({ lo, hi } = bounds());
  }
  return { rank: rankBetween(lo, hi), updates };
}

// ---------------------------------------------------------------------------------------------------
// Options (per property type)
// ---------------------------------------------------------------------------------------------------

const OPTION_ID = /^[A-Za-z0-9_-]{1,40}$/;

function normalizeSelectOptions(raw: PropertyOptionsInput["options"], previous: SelectOption[] = []): SelectOption[] {
  const input = raw ?? [];
  if (input.length > OPTION_MAX) throw new InvalidInputError(`A property can't have more than ${OPTION_MAX} options`);
  const names = new Set<string>();
  const ids = new Set<string>();
  const out: SelectOption[] = [];
  input.forEach((o, i) => {
    const name = cleanName(o.name, "Option");
    if (names.has(name.toLowerCase())) throw new InvalidInputError(`Option "${name}" appears twice`);
    names.add(name.toLowerCase());
    const known = o.id ? previous.find((p) => p.id === o.id) : undefined;
    let optId = o.id && (known || OPTION_ID.test(o.id)) ? o.id : id("opt");
    if (ids.has(optId)) optId = id("opt");
    ids.add(optId);
    const color = (SELECT_OPTION_COLORS as readonly string[]).includes(o.color ?? "") ? (o.color as SelectOptionColor) : (known?.color ?? SELECT_OPTION_COLORS[i % SELECT_OPTION_COLORS.length]!);
    out.push({ id: optId, name, color });
  });
  return out;
}

/** Validates and fills in options for `type`; `previous` (same type) keeps option ids/colors stable across edits. */
function normalizeOptions(type: PropertyType, raw: PropertyOptionsInput | undefined, previous?: PropertyOptions): PropertyOptions {
  const r = raw ?? {};
  switch (type) {
    case "select":
    case "multi_select":
      return { options: normalizeSelectOptions(r.options ?? previous?.options?.map((o) => ({ ...o })) ?? [], previous?.options ?? []) };
    case "number": {
      const format = r.format ?? previous?.format ?? "number";
      if (!["number", "percent", "currency"].includes(format)) throw new InvalidInputError("Invalid number format");
      if (format !== "currency") return { format };
      const currency = (r.currency ?? previous?.currency ?? "USD").toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new InvalidInputError("Currency must be a 3-letter code such as USD");
      return { format, currency };
    }
    case "date":
      return { includeTime: r.includeTime ?? previous?.includeTime ?? false };
    default:
      return {};
  }
}

// ---------------------------------------------------------------------------------------------------
// Values: validation, storage mapping, rendering
// ---------------------------------------------------------------------------------------------------

type ValueRecord = typeof schema.pagePropertyValue.$inferSelect;
/** The typed columns of one stored value (null = empty). */
interface ValueColumns {
  textValue?: string | null;
  numberValue?: number | null;
  dateStart?: Date | null;
  dateEnd?: Date | null;
  boolValue?: boolean | null;
  ids?: string[] | null;
}

function parseInstant(raw: unknown, what: string): Date {
  if (typeof raw !== "string" || raw.trim() === "") throw new InvalidInputError(`${what} must be an ISO date`);
  const s = raw.trim();
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
  if (Number.isNaN(d.getTime())) throw new InvalidInputError(`${what} is not a valid date: ${raw}`);
  return d;
}

function utcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Validates `raw` against the property and returns the columns to store, or null for "empty"
 * (empty text, empty list, unchecked checkbox, null). Person values are only shape-checked here;
 * see assertPeopleVisible.
 */
function coerceValue(prop: DatabaseProperty, raw: unknown): ValueColumns | null {
  if (raw === null || raw === undefined) return null;
  const bad = (msg: string) => new InvalidInputError(`Property "${prop.name}" (${prop.type}): ${msg}`);
  switch (prop.type) {
    case "text":
    case "url": {
      if (typeof raw !== "string") throw bad("expected a string");
      const v = raw.trim();
      if (v === "") return null;
      if (v.length > (prop.type === "url" ? 2048 : TEXT_MAX)) throw bad("value is too long");
      if (prop.type === "url") {
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(v)?.[1]?.toLowerCase();
        if (scheme && !ALLOWED_URL_SCHEMES.includes(scheme) && !/^[^/]+:\d+(\/|$)/.test(v)) throw bad(`links may only use ${ALLOWED_URL_SCHEMES.join(", ")}`);
      }
      return { textValue: v };
    }
    case "number":
      if (typeof raw !== "number" || !Number.isFinite(raw)) throw bad("expected a finite number");
      return { numberValue: raw };
    case "checkbox":
      if (typeof raw !== "boolean") throw bad("expected true or false");
      return raw ? { boolValue: true } : null;
    case "select": {
      if (typeof raw !== "string") throw bad("expected an option id");
      if (raw === "") return null;
      if (!prop.options.options?.some((o) => o.id === raw)) throw bad(`unknown option ${raw}`);
      return { ids: [raw] };
    }
    case "multi_select": {
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw bad("expected a list of option ids");
      const ids = [...new Set(raw as string[])];
      if (ids.length === 0) return null;
      if (ids.length > MULTI_MAX) throw bad("too many options");
      const unknown = ids.find((x) => !prop.options.options?.some((o) => o.id === x));
      if (unknown) throw bad(`unknown option ${unknown}`);
      return { ids };
    }
    case "person": {
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw bad("expected a list of user ids");
      const ids = [...new Set(raw as string[])];
      if (ids.length === 0) return null;
      if (ids.length > PERSON_MAX) throw bad("too many people");
      return { ids };
    }
    case "date": {
      if (typeof raw !== "object" || Array.isArray(raw) || !("start" in raw)) throw bad("expected { start, end? }");
      const o = raw as { start: unknown; end?: unknown };
      if (o.start === null || o.start === "") return null;
      const includeTime = prop.options.includeTime === true;
      let start = parseInstant(o.start, "start");
      let end = o.end === null || o.end === undefined || o.end === "" ? null : parseInstant(o.end, "end");
      if (!includeTime) {
        start = utcMidnight(start);
        if (end) end = utcMidnight(end);
      }
      if (end && end < start) throw bad("end is before start");
      return { dateStart: start, dateEnd: end };
    }
  }
}

function formatDate(d: Date, includeTime: boolean): string {
  return includeTime ? d.toISOString() : d.toISOString().slice(0, 10);
}

/** Stored columns -> the RowValue a caller sees; undefined when the record holds nothing for this type. */
export function recordToRowValue(prop: DatabaseProperty, rec: Pick<ValueRecord, "textValue" | "numberValue" | "dateStart" | "dateEnd" | "boolValue" | "ids">): RowValue | undefined {
  switch (prop.type) {
    case "text":
    case "url":
      return rec.textValue ?? undefined;
    case "number":
      return rec.numberValue ?? undefined;
    case "checkbox":
      return rec.boolValue ? true : undefined;
    case "select":
      return rec.ids?.[0];
    case "multi_select":
    case "person":
      return rec.ids && rec.ids.length > 0 ? rec.ids : undefined;
    case "date": {
      if (!rec.dateStart) return undefined;
      const t = prop.options.includeTime === true;
      return rec.dateEnd ? { start: formatDate(rec.dateStart, t), end: formatDate(rec.dateEnd, t) } : { start: formatDate(rec.dateStart, t) };
    }
  }
}

/** Fetches rows by page id with their values; the order of `pageIds` is kept. Archived rows are included. */
export async function hydrateRows(tx: Tx, props: DatabaseProperty[], pageIds: string[]): Promise<DatabaseRow[]> {
  if (pageIds.length === 0) return [];
  const pages = await tx.select().from(schema.page).where(inArray(schema.page.id, pageIds));
  const values = await tx.select().from(schema.pagePropertyValue).where(inArray(schema.pagePropertyValue.pageId, pageIds));
  const propById = new Map(props.map((p) => [p.id, p]));
  const byPage = new Map<string, Record<string, RowValue>>();
  for (const v of values) {
    const prop = propById.get(v.propertyId);
    const val = prop ? recordToRowValue(prop, v) : undefined;
    if (val === undefined) continue;
    const bag = byPage.get(v.pageId) ?? {};
    bag[v.propertyId] = val;
    byPage.set(v.pageId, bag);
  }
  const pageById = new Map(pages.map((p) => [p.id, p]));
  return pageIds.flatMap((pid) => {
    const p = pageById.get(pid);
    return p ? [{ pageId: p.id, title: p.title, icon: p.icon, createdAt: p.createdAt, updatedAt: p.updatedAt, createdBy: p.createdBy, values: byPage.get(pid) ?? {} }] : [];
  });
}

/**
 * People values must be workspace members who can open the database (same rule as assignee
 * pickers: the caller's RLS identity can't answer it for someone else, so it's re-derived with
 * canUserSeeEntity).
 */
async function assertPeopleVisible(tx: Tx, databasePageId: string, organizationId: string, userIds: string[]) {
  if (userIds.length === 0) return;
  const members = await tx
    .select({ userId: schema.member.userId })
    .from(schema.member)
    .where(and(eq(schema.member.organizationId, organizationId), inArray(schema.member.userId, userIds)));
  const memberIds = new Set(members.map((m) => m.userId));
  for (const uid of userIds) {
    if (!memberIds.has(uid)) throw new InvalidInputError(`User ${uid} is not a member of this workspace`);
    if (!(await canUserSeeEntity(tx, { organizationId, userId: uid, entityType: "page", entityId: databasePageId }))) {
      throw new InvalidInputError(`User ${uid} can't see this database, so they can't be added to a person property`);
    }
  }
}

async function writeValues(tx: Tx, organizationId: string, rowPageId: string, entries: { propertyId: string; cols: ValueColumns | null }[]) {
  const toDelete = entries.filter((e) => e.cols === null).map((e) => e.propertyId);
  if (toDelete.length > 0) {
    await tx.delete(schema.pagePropertyValue).where(and(eq(schema.pagePropertyValue.pageId, rowPageId), inArray(schema.pagePropertyValue.propertyId, toDelete)));
  }
  const upserts = entries.filter((e): e is { propertyId: string; cols: ValueColumns } => e.cols !== null);
  if (upserts.length === 0) return;
  const now = new Date();
  await tx
    .insert(schema.pagePropertyValue)
    .values(
      upserts.map((e) => ({
        pageId: rowPageId,
        propertyId: e.propertyId,
        organizationId,
        textValue: e.cols.textValue ?? null,
        numberValue: e.cols.numberValue ?? null,
        dateStart: e.cols.dateStart ?? null,
        dateEnd: e.cols.dateEnd ?? null,
        boolValue: e.cols.boolValue ?? null,
        ids: e.cols.ids ?? null,
        updatedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: [schema.pagePropertyValue.pageId, schema.pagePropertyValue.propertyId],
      set: {
        textValue: sql`excluded.text_value`,
        numberValue: sql`excluded.number_value`,
        dateStart: sql`excluded.date_start`,
        dateEnd: sql`excluded.date_end`,
        boolValue: sql`excluded.bool_value`,
        ids: sql`excluded.ids`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
}

/** Validates a `values` map against the schema; returns the entries to write. The key "title" is handled by callers. */
async function prepareValues(
  tx: Tx,
  props: DatabaseProperty[],
  databasePageId: string,
  organizationId: string,
  values: Record<string, unknown>,
): Promise<{ propertyId: string; cols: ValueColumns | null }[]> {
  const entries: { propertyId: string; cols: ValueColumns | null }[] = [];
  const people = new Set<string>();
  for (const [propertyId, raw] of Object.entries(values)) {
    const prop = props.find((p) => p.id === propertyId);
    if (!prop) throw new InvalidInputError(`Unknown property ${propertyId}`);
    const cols = coerceValue(prop, raw);
    if (prop.type === "person") for (const u of cols?.ids ?? []) people.add(u);
    entries.push({ propertyId, cols });
  }
  await assertPeopleVisible(tx, databasePageId, organizationId, [...people]);
  return entries;
}

// ---------------------------------------------------------------------------------------------------
// Database lifecycle + reads
// ---------------------------------------------------------------------------------------------------

export interface CreateDatabaseInput {
  organizationId: string;
  actorUserId: string;
  title?: string;
  /** File it under this page (needs edit on it). Not another database. */
  parentPageId?: string | null;
  projectId?: string | null;
  teamId?: string | null;
  /** Put it in the actor's Private space. */
  privateOwnerId?: string | null;
  /** Add the default Status and Date properties (default true). convertTableToDatabase turns it off. */
  defaults?: boolean;
  origin: DatabaseOrigin;
  originClient?: string;
}

/**
 * Creates a database page with a "Status" select (Not started / In progress / Done), a "Date" date
 * property and one "Table" view showing everything.
 */
export async function createDatabase(tx: Tx, input: CreateDatabaseInput): Promise<{ pageId: string; viewId: string }> {
  const ctx = { userId: input.actorUserId, organizationId: input.organizationId };
  if (input.parentPageId) {
    await requirePageAccess(tx, input.parentPageId, ctx, "edit");
    const [parent] = await tx.select({ type: schema.page.type }).from(schema.page).where(eq(schema.page.id, input.parentPageId));
    if (parent?.type === "database") throw new UserFacingError("A database can't be created inside another database.");
  }
  const page = await createPage(tx, {
    organizationId: input.organizationId,
    title: input.title,
    parentPageId: input.parentPageId,
    projectId: input.projectId,
    teamId: input.teamId,
    privateOwnerId: input.privateOwnerId,
    type: "database",
    actorUserId: input.actorUserId,
  });
  if (input.defaults === false) {
    const bare = id("dbview");
    await tx.insert(schema.databaseView).values({
      id: bare,
      organizationId: input.organizationId,
      databasePageId: page.id,
      name: "Table",
      layout: "table",
      config: DEFAULT_DATABASE_VIEW_CONFIG as unknown as Json,
      rank: rankBetween(null, null),
      createdBy: input.actorUserId,
    });
    return { pageId: page.id, viewId: bare };
  }
  const statusId = id("dbprop");
  const dateId = id("dbprop");
  const r1 = rankBetween(null, null);
  const r2 = rankBetween(r1, null);
  await tx.insert(schema.databaseProperty).values([
    {
      id: statusId,
      organizationId: input.organizationId,
      databasePageId: page.id,
      name: "Status",
      type: "select",
      options: {
        options: [
          { id: id("opt"), name: "Not started", color: "gray" },
          { id: id("opt"), name: "In progress", color: "blue" },
          { id: id("opt"), name: "Done", color: "green" },
        ],
      } as unknown as Json,
      rank: r1,
    },
    { id: dateId, organizationId: input.organizationId, databasePageId: page.id, name: "Date", type: "date", options: { includeTime: false }, rank: r2 },
  ]);
  const viewId = id("dbview");
  const config: DatabaseViewConfig = { ...DEFAULT_DATABASE_VIEW_CONFIG, visibleProperties: ["title", statusId, dateId] };
  await tx.insert(schema.databaseView).values({
    id: viewId,
    organizationId: input.organizationId,
    databasePageId: page.id,
    name: "Table",
    layout: "table",
    config: config as unknown as Json,
    rank: rankBetween(null, null),
    createdBy: input.actorUserId,
  });
  return { pageId: page.id, viewId };
}

/** The result of getDatabase. */
export interface DatabaseDetail {
  page: typeof schema.page.$inferSelect;
  /** In display order. */
  properties: DatabaseProperty[];
  /**
   * In display order. `config` is the shared config; `personalConfig` is the caller's own saved
   * changes for that view (null when none). Both are normalized against the current schema, so a
   * property deleted since they were saved is already gone from them.
   */
  views: (DatabaseView & { personalConfig: DatabaseViewConfig | null })[];
  /** Whether the caller has edit access to the database page (schema, shared views, new rows). */
  canEdit: boolean;
}

/** A database's schema and views, with the caller's personal view configs. Needs view access. */
export async function getDatabase(tx: Tx, databasePageId: string, ctx: AuthContext): Promise<DatabaseDetail> {
  const page = await requireDatabaseAccess(tx, databasePageId, ctx, "view");
  const properties = await listDatabaseProperties(tx, databasePageId);
  const viewRows = await tx
    .select()
    .from(schema.databaseView)
    .where(eq(schema.databaseView.databasePageId, databasePageId))
    .orderBy(asc(schema.databaseView.rank), asc(schema.databaseView.id));
  const personal =
    viewRows.length > 0
      ? await tx
          .select()
          .from(schema.databaseViewPersonal)
          .where(and(inArray(schema.databaseViewPersonal.viewId, viewRows.map((v) => v.id)), eq(schema.databaseViewPersonal.userId, ctx.userId)))
      : [];
  const createdRows = await tx
    .select({ id: schema.databaseProperty.id, createdAt: schema.databaseProperty.createdAt })
    .from(schema.databaseProperty)
    .where(eq(schema.databaseProperty.databasePageId, databasePageId));
  const createdAt = new Map(createdRows.map((r) => [r.id, r.createdAt]));
  const personalByView = new Map(personal.map((p) => [p.viewId, normalizePersonal(p.config, p.updatedAt, properties, createdAt)]));
  return {
    page,
    properties,
    views: viewRows.map((v) => ({ ...toView(v, properties), personalConfig: personalByView.get(v.id) ?? null })),
    canEdit: await canAccessPage(tx, databasePageId, ctx, "edit"),
  };
}

/**
 * Workspace members who can open the database, for person pickers: the same people
 * assertPeopleVisible accepts (team members + super admin for a team/project space, owner +
 * invitees for Private/Shared, everyone for the Workspace space; a restricted page narrows
 * it to its grants). Needs view access.
 */
export async function listDatabaseMembers(tx: Tx, databasePageId: string, ctx: AuthContext): Promise<{ userId: string; name: string; email: string; image: string | null }[]> {
  const page = await requireDatabaseAccess(tx, databasePageId, ctx, "view");
  const members = await tx
    .select({ userId: schema.user.id, name: schema.user.name, email: schema.user.email, image: schema.user.image, isSuperAdmin: schema.member.isSuperAdmin })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(eq(schema.member.organizationId, ctx.organizationId));
  let candidates = members;
  if (page.privateOwnerId) {
    const allowed = new Set([page.privateOwnerId, ...page.sharedWith]);
    candidates = members.filter((m) => allowed.has(m.userId));
  } else {
    let teamId = page.teamId;
    if (!teamId && page.projectId) {
      const [project] = await tx.select({ teamId: schema.project.teamId }).from(schema.project).where(eq(schema.project.id, page.projectId));
      teamId = project?.teamId ?? null;
      if (!teamId) candidates = members.filter((m) => m.isSuperAdmin);
    }
    if (teamId) {
      const tm = await tx.select({ userId: schema.teamMember.userId }).from(schema.teamMember).where(eq(schema.teamMember.teamId, teamId));
      const ids = new Set(tm.map((t) => t.userId));
      candidates = members.filter((m) => m.isSuperAdmin || ids.has(m.userId));
    }
    const [grant] = await tx.select({ id: schema.pagePermission.id }).from(schema.pagePermission).where(eq(schema.pagePermission.pageId, databasePageId)).limit(1);
    if (grant) {
      const keep: typeof candidates = [];
      for (const m of candidates) {
        if (await canUserSeeEntity(tx, { organizationId: ctx.organizationId, userId: m.userId, entityType: "page", entityId: databasePageId })) keep.push(m);
      }
      candidates = keep;
    }
  }
  return candidates.map(({ userId, name, email, image }) => ({ userId, name, email, image })).sort((a, b) => a.name.localeCompare(b.name));
}

/** The result of getDatabaseRow. */
export interface DatabaseRowDetail {
  databasePageId: string;
  row: DatabaseRow;
  properties: DatabaseProperty[];
  /** Names for the users referenced by person values and `createdBy`. */
  people: { id: string; name: string; image: string | null }[];
}

/** One row of a database by its page id, with the schema and people names (view access on the row). NotFound when the page isn't a live database row. */
export async function getDatabaseRow(tx: Tx, rowPageId: string, ctx: AuthContext): Promise<DatabaseRowDetail> {
  await requirePageAccess(tx, rowPageId, ctx, "view");
  const [page] = await tx.select().from(schema.page).where(eq(schema.page.id, rowPageId));
  const [parent] = page?.parentPageId ? await tx.select({ id: schema.page.id, type: schema.page.type }).from(schema.page).where(eq(schema.page.id, page.parentPageId)) : [];
  if (!page || page.archivedAt || !parent || parent.type !== "database") throw new NotFoundError(`Database row ${rowPageId} not found`);
  const properties = await listDatabaseProperties(tx, parent.id);
  const [row] = await hydrateRows(tx, properties, [rowPageId]);
  if (!row) throw new NotFoundError(`Database row ${rowPageId} not found`);
  const personProps = new Set(properties.filter((p) => p.type === "person").map((p) => p.id));
  const personIds = new Set<string>();
  if (row.createdBy) personIds.add(row.createdBy);
  for (const [pid, val] of Object.entries(row.values)) if (personProps.has(pid) && Array.isArray(val)) for (const u of val) personIds.add(u as string);
  const people =
    personIds.size > 0
      ? await tx.select({ id: schema.user.id, name: schema.user.name, image: schema.user.image }).from(schema.user).where(inArray(schema.user.id, [...personIds]))
      : [];
  return { databasePageId: parent.id, row, properties, people };
}

/** A database in the embed picker. */
export interface AccessibleDatabase {
  id: string;
  title: string;
  icon: string | null;
  updatedAt: Date;
  /** Where it lives, for display: the workspace, a team, a project, or the caller's private/shared pages. */
  space: { kind: "workspace" | "team" | "project" | "private"; name: string | null };
}

/**
 * Databases the caller can open, across every space (workspace, team, project, private), newest edit first.
 * RLS hides other teams' content; page-level restrictions are filtered like the page tree does.
 */
export async function listAccessibleDatabases(tx: Tx, ctx: AuthContext, opts: { search?: string; limit?: number } = {}): Promise<AccessibleDatabase[]> {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 30)));
  const conditions = [eq(schema.page.organizationId, ctx.organizationId), eq(schema.page.type, "database"), isNull(schema.page.archivedAt)];
  const search = opts.search?.trim();
  if (search) conditions.push(sql`${schema.page.title} ilike ${`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`}`);
  const pages = await tx
    .select({
      id: schema.page.id,
      title: schema.page.title,
      icon: schema.page.icon,
      updatedAt: schema.page.updatedAt,
      teamId: schema.page.teamId,
      projectId: schema.page.projectId,
      privateOwnerId: schema.page.privateOwnerId,
    })
    .from(schema.page)
    .where(and(...conditions))
    .orderBy(desc(schema.page.updatedAt), asc(schema.page.id))
    .limit(limit * 3);
  const visible = (await filterAccessiblePages(tx, pages, ctx)).slice(0, limit);
  const teamIds = [...new Set(visible.map((p) => p.teamId).filter((x): x is string => !!x))];
  const projectIds = [...new Set(visible.map((p) => p.projectId).filter((x): x is string => !!x))];
  const teams = teamIds.length > 0 ? await tx.select({ id: schema.team.id, name: schema.team.name }).from(schema.team).where(inArray(schema.team.id, teamIds)) : [];
  const projects = projectIds.length > 0 ? await tx.select({ id: schema.project.id, name: schema.project.name }).from(schema.project).where(inArray(schema.project.id, projectIds)) : [];
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  const projectName = new Map(projects.map((t) => [t.id, t.name]));
  return visible.map((p) => ({
    id: p.id,
    title: p.title,
    icon: p.icon,
    updatedAt: p.updatedAt,
    space: p.privateOwnerId
      ? { kind: "private" as const, name: null }
      : p.projectId
        ? { kind: "project" as const, name: projectName.get(p.projectId) ?? null }
        : p.teamId
          ? { kind: "team" as const, name: teamName.get(p.teamId) ?? null }
          : { kind: "workspace" as const, name: null },
  }));
}

// ---------------------------------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------------------------------

export interface AddDatabasePropertyInput {
  databasePageId: string;
  name: string;
  type: PropertyType;
  options?: PropertyOptionsInput;
  /** Place it after this property (default: last). */
  afterPropertyId?: string;
  origin: DatabaseOrigin;
  originClient?: string;
}

/** Adds a property (edit access). Names are unique per database, case-insensitively. It is appended to every view's visible columns. */
export async function addDatabaseProperty(tx: Tx, input: AddDatabasePropertyInput, ctx: AuthContext): Promise<DatabaseProperty> {
  await requireDatabaseAccess(tx, input.databasePageId, ctx, "edit");
  const name = cleanName(input.name, "Property");
  const props = await listDatabaseProperties(tx, input.databasePageId);
  if (props.length >= PROPERTY_MAX) throw new InvalidInputError(`A database can't have more than ${PROPERTY_MAX} properties`);
  if (props.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new ConflictError(`A property named "${name}" already exists`);
  const options = normalizeOptions(input.type, input.options);
  const { rank, updates } = placeRank(props, null, { afterId: input.afterPropertyId });
  for (const u of updates) await tx.update(schema.databaseProperty).set({ rank: u.rank }).where(eq(schema.databaseProperty.id, u.id));
  const propId = id("dbprop");
  await tx.insert(schema.databaseProperty).values({
    id: propId,
    organizationId: ctx.organizationId,
    databasePageId: input.databasePageId,
    name,
    type: input.type,
    options: options as unknown as Json,
    rank,
  });
  // Show the new column in every shared view and in the caller's own personal configs (RLS only lets
  // them touch their own). Other users' personal configs pick it up on read, see normalizePersonal.
  const views = await tx.select().from(schema.databaseView).where(eq(schema.databaseView.databasePageId, input.databasePageId));
  for (const v of views) {
    const cfg = normalizeDatabaseViewConfig(v.config, toConfigProps(props));
    cfg.visibleProperties = [...cfg.visibleProperties, propId];
    await tx.update(schema.databaseView).set({ config: cfg as unknown as Json, updatedAt: new Date() }).where(eq(schema.databaseView.id, v.id));
  }
  if (views.length > 0) {
    const mine = await tx
      .select()
      .from(schema.databaseViewPersonal)
      .where(and(inArray(schema.databaseViewPersonal.viewId, views.map((v) => v.id)), eq(schema.databaseViewPersonal.userId, ctx.userId)));
    for (const pc of mine) {
      const cfg = normalizeDatabaseViewConfig(pc.config, toConfigProps(props));
      cfg.visibleProperties = [...cfg.visibleProperties, propId];
      await tx
        .update(schema.databaseViewPersonal)
        .set({ config: cfg as unknown as Json, updatedAt: new Date() })
        .where(and(eq(schema.databaseViewPersonal.viewId, pc.viewId), eq(schema.databaseViewPersonal.userId, ctx.userId)));
    }
  }
  await touchPage(tx, input.databasePageId);
  return { id: propId, databasePageId: input.databasePageId, name, type: input.type, options, rank };
}

export interface AddSelectOptionInput {
  propertyId: string;
  name: string;
  color?: SelectOptionColor;
  origin: DatabaseOrigin;
  originClient?: string;
}

/**
 * Appends one option to a select / multi_select property (edit access). Atomic: the property row is locked, so
 * concurrent creators each add theirs instead of one overwriting the other's list. A name that already exists
 * (case-insensitively) returns the existing option.
 */
export async function addSelectOption(tx: Tx, input: AddSelectOptionInput, ctx: AuthContext): Promise<SelectOption> {
  const [locked] = await tx.select().from(schema.databaseProperty).where(eq(schema.databaseProperty.id, input.propertyId)).for("update");
  if (!locked) throw new NotFoundError(`Property ${input.propertyId} not found`);
  await requireDatabaseAccess(tx, locked.databasePageId, ctx, "edit");
  const prop = toProperty(locked);
  if (prop.type !== "select" && prop.type !== "multi_select") throw new InvalidInputError(`Property "${prop.name}" has no options`);
  const name = cleanName(input.name, "Option");
  const existing = prop.options.options ?? [];
  const same = existing.find((o) => o.name.toLowerCase() === name.toLowerCase());
  if (same) return same;
  if (existing.length >= OPTION_MAX) throw new InvalidInputError(`A property can't have more than ${OPTION_MAX} options`);
  const color = (SELECT_OPTION_COLORS as readonly string[]).includes(input.color ?? "") ? (input.color as SelectOptionColor) : SELECT_OPTION_COLORS[existing.length % SELECT_OPTION_COLORS.length]!;
  const option: SelectOption = { id: id("opt"), name, color };
  await tx
    .update(schema.databaseProperty)
    .set({ options: { ...prop.options, options: [...existing, option] } as unknown as Json, updatedAt: new Date() })
    .where(eq(schema.databaseProperty.id, prop.id));
  await touchPage(tx, prop.databasePageId);
  return option;
}

export interface UpdateDatabasePropertyInput {
  propertyId: string;
  name?: string;
  /** Converts existing values where possible (see below); values that can't convert are cleared. */
  type?: PropertyType;
  options?: PropertyOptionsInput;
  origin: DatabaseOrigin;
  originClient?: string;
}

function dateToText(rec: ValueRecord, includeTime: boolean): string | null {
  if (!rec.dateStart) return null;
  const start = formatDate(rec.dateStart, includeTime);
  return rec.dateEnd ? `${start} → ${formatDate(rec.dateEnd, includeTime)}` : start;
}

/**
 * Renames, changes options and/or changes the type of a property (edit access). Removing a select
 * option clears it from values. Type changes convert values where it makes sense: text↔url, number→text,
 * text→number (when it parses), text/url→date (ISO with optional time, DD/MM or MM/DD per column, "17 Dec 2026"), select↔multi_select (multi→select keeps the first), select/multi_select→text
 * (option names joined by ", "), text→select/multi_select (creates options from the distinct values, split on ","),
 * date→text (ISO). Any other change clears the values.
 *
 * @returns the property and `cleared`: how many stored values were dropped by the change.
 */
export async function updateDatabaseProperty(tx: Tx, input: UpdateDatabasePropertyInput, ctx: AuthContext): Promise<{ property: DatabaseProperty; cleared: number }> {
  const existing = await loadProperty(tx, input.propertyId);
  await requireDatabaseAccess(tx, existing.databasePageId, ctx, "edit");
  const old = toProperty(existing);
  let cleared = 0;
  let name = old.name;
  if (input.name !== undefined && input.name.trim() !== old.name) {
    name = cleanName(input.name, "Property");
    const siblings = await listDatabaseProperties(tx, old.databasePageId);
    if (siblings.some((p) => p.id !== old.id && p.name.toLowerCase() === name.toLowerCase())) throw new ConflictError(`A property named "${name}" already exists`);
  }
  const newType = input.type ?? old.type;
  let options: PropertyOptions;

  if (newType === old.type) {
    options = normalizeOptions(newType, input.options, old.options);
    if (newType === "select" || newType === "multi_select") {
      const kept = new Set((options.options ?? []).map((o) => o.id));
      const removed = (old.options.options ?? []).map((o) => o.id).filter((x) => !kept.has(x));
      if (removed.length > 0) {
        const removedArr = sql`${sql.raw("ARRAY[")}${sql.join(removed.map((r) => sql`${r}`), sql`, `)}${sql.raw("]::text[]")}`;
        const gone = await tx
          .delete(schema.pagePropertyValue)
          .where(and(eq(schema.pagePropertyValue.propertyId, old.id), sql`${schema.pagePropertyValue.ids} <@ ${removedArr}`))
          .returning({ pageId: schema.pagePropertyValue.pageId });
        cleared += gone.length;
        await tx
          .update(schema.pagePropertyValue)
          .set({ ids: sql`(select coalesce(array_agg(x), '{}'::text[]) from unnest(${schema.pagePropertyValue.ids}) x where x <> all(${removedArr}))`, updatedAt: new Date() })
          .where(and(eq(schema.pagePropertyValue.propertyId, old.id), sql`${schema.pagePropertyValue.ids} && ${removedArr}`));
      }
    }
    if (newType === "date" && old.options.includeTime === true && options.includeTime === false) {
      // Time of day no longer matters: fall back to the UTC calendar day.
      await tx
        .update(schema.pagePropertyValue)
        .set({
          dateStart: sql`date_trunc('day', ${schema.pagePropertyValue.dateStart} at time zone 'UTC') at time zone 'UTC'`,
          dateEnd: sql`date_trunc('day', ${schema.pagePropertyValue.dateEnd} at time zone 'UTC') at time zone 'UTC'`,
        })
        .where(eq(schema.pagePropertyValue.propertyId, old.id));
    }
  } else {
    // Type change: rebuild the values.
    const rows = await tx.select().from(schema.pagePropertyValue).where(eq(schema.pagePropertyValue.propertyId, old.id));
    const oldOpts = old.options.options ?? [];
    const nameOf = (optId: string) => oldOpts.find((o) => o.id === optId)?.name;
    const keepRows = new Map<string, ValueColumns>();
    const oldTime = old.options.includeTime === true;

    if ((old.type === "text" && newType === "url") || (old.type === "url" && newType === "text")) {
      options = {};
      for (const r of rows) if (r.textValue) keepRows.set(r.pageId, { textValue: r.textValue });
    } else if (old.type === "number" && newType === "text") {
      options = {};
      for (const r of rows) if (r.numberValue !== null) keepRows.set(r.pageId, { textValue: String(r.numberValue) });
    } else if ((old.type === "text" || old.type === "url") && newType === "number") {
      options = normalizeOptions("number", input.options);
      for (const r of rows) {
        const n = Number((r.textValue ?? "").trim().replace(/,/g, ""));
        if ((r.textValue ?? "").trim() !== "" && Number.isFinite(n)) keepRows.set(r.pageId, { numberValue: n });
      }
    } else if ((old.type === "text" || old.type === "url") && newType === "date") {
      options = normalizeOptions("date", input.options);
      const texts = rows.map((r) => (r.textValue ?? "").trim());
      const order = detectSlashOrder(texts);
      for (const [i, r] of rows.entries()) {
        const parsed = texts[i] ? parseDateForProperty(texts[i]!, order, options.includeTime === true) : null;
        if (parsed) keepRows.set(r.pageId, { dateStart: parsed.start });
      }
    } else if ((old.type === "select" && newType === "multi_select") || (old.type === "multi_select" && newType === "select")) {
      options = { options: oldOpts.map((o) => ({ ...o })) };
      for (const r of rows) {
        const first = r.ids?.[0];
        if (first) keepRows.set(r.pageId, { ids: newType === "select" ? [first] : r.ids });
      }
    } else if ((old.type === "select" || old.type === "multi_select") && newType === "text") {
      options = {};
      for (const r of rows) {
        const text = (r.ids ?? []).map(nameOf).filter((n): n is string => !!n).join(", ");
        if (text) keepRows.set(r.pageId, { textValue: text });
      }
    } else if ((old.type === "text" || old.type === "url") && (newType === "select" || newType === "multi_select")) {
      const created: SelectOption[] = [];
      const byName = new Map<string, SelectOption>();
      for (const r of rows) {
        const pieces = [...new Set((r.textValue ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
        const picked = newType === "select" ? pieces.slice(0, 1) : pieces;
        const optIds: string[] = [];
        for (const piece of picked) {
          const key = piece.toLowerCase();
          let opt = byName.get(key);
          if (!opt && created.length < OPTION_MAX && piece.length <= NAME_MAX) {
            opt = { id: id("opt"), name: piece, color: SELECT_OPTION_COLORS[created.length % SELECT_OPTION_COLORS.length]! };
            created.push(opt);
            byName.set(key, opt);
          }
          if (opt) optIds.push(opt.id);
        }
        if (optIds.length > 0) keepRows.set(r.pageId, { ids: optIds });
      }
      options = { options: created };
    } else if (old.type === "date" && newType === "text") {
      options = {};
      for (const r of rows) {
        const t = dateToText(r, oldTime);
        if (t) keepRows.set(r.pageId, { textValue: t });
      }
    } else {
      options = normalizeOptions(newType, input.options);
    }
    await tx.delete(schema.pagePropertyValue).where(eq(schema.pagePropertyValue.propertyId, old.id));
    const entries = [...keepRows.entries()];
    for (let i = 0; i < entries.length; i += 1000) {
      await tx.insert(schema.pagePropertyValue).values(
        entries.slice(i, i + 1000).map(([pageId, c]) => ({
          pageId,
          propertyId: old.id,
          organizationId: ctx.organizationId,
          textValue: c.textValue ?? null,
          numberValue: c.numberValue ?? null,
          dateStart: c.dateStart ?? null,
          dateEnd: c.dateEnd ?? null,
          boolValue: c.boolValue ?? null,
          ids: c.ids ?? null,
        })),
      );
    }
    cleared += rows.length - entries.length;
    // Sorts, filters and grouping that referenced the old type no longer fit: shared configs are re-normalized below.
  }

  await tx
    .update(schema.databaseProperty)
    .set({ name, type: newType, options: options as unknown as Json, updatedAt: new Date() })
    .where(eq(schema.databaseProperty.id, old.id));
  if (newType !== old.type) await renormalizeViews(tx, old.databasePageId);
  await touchPage(tx, old.databasePageId);
  return { property: { ...old, name, type: newType, options }, cleared };
}

/** Re-normalizes every shared view config of a database (drops what a schema change made invalid). Personal configs are normalized on read. */
async function renormalizeViews(tx: Tx, databasePageId: string) {
  const props = await listDatabaseProperties(tx, databasePageId);
  const views = await tx.select().from(schema.databaseView).where(eq(schema.databaseView.databasePageId, databasePageId));
  for (const v of views) {
    const cfg = normalizeDatabaseViewConfig(v.config, toConfigProps(props));
    if (!isConfigEqual(cfg, v.config as unknown as DatabaseViewConfig)) {
      await tx.update(schema.databaseView).set({ config: cfg as unknown as Json }).where(eq(schema.databaseView.id, v.id));
    }
  }
}

/**
 * Deletes a property and its values (edit access) and drops it from the shared views. Other people's
 * personal view configs can't be rewritten (RLS), so every reader normalizes them against the schema.
 */
export async function deleteDatabaseProperty(tx: Tx, input: { propertyId: string; origin: DatabaseOrigin; originClient?: string }, ctx: AuthContext): Promise<void> {
  const existing = await loadProperty(tx, input.propertyId);
  await requireDatabaseAccess(tx, existing.databasePageId, ctx, "edit");
  await tx.delete(schema.databaseProperty).where(eq(schema.databaseProperty.id, input.propertyId));
  await renormalizeViews(tx, existing.databasePageId);
  await touchPage(tx, existing.databasePageId);
}

/** Moves a property before/after another (edit access). */
export async function reorderDatabaseProperty(
  tx: Tx,
  input: { propertyId: string; beforeId?: string; afterId?: string; origin: DatabaseOrigin; originClient?: string },
  ctx: AuthContext,
): Promise<void> {
  const existing = await loadProperty(tx, input.propertyId);
  await requireDatabaseAccess(tx, existing.databasePageId, ctx, "edit");
  const props = await listDatabaseProperties(tx, existing.databasePageId);
  const { rank, updates } = placeRank(props, existing.id, input);
  for (const u of updates) await tx.update(schema.databaseProperty).set({ rank: u.rank }).where(eq(schema.databaseProperty.id, u.id));
  await tx.update(schema.databaseProperty).set({ rank, updatedAt: new Date() }).where(eq(schema.databaseProperty.id, existing.id));
  await touchPage(tx, existing.databasePageId);
}

// ---------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------

export interface CreateDatabaseRowInput {
  databasePageId: string;
  title?: string;
  /** property id -> value; validated like setDatabaseRowValues. */
  values?: Record<string, RowValue | null>;
  /** Place the new row after / before this row (default: last). Only meaningful with no sort. */
  afterRowId?: string;
  beforeRowId?: string;
  origin: DatabaseOrigin;
  originClient?: string;
}

/**
 * Creates a row (a child page of the database) with optional values (edit access on the database).
 * Does not enqueue an embedding job: creating 5,000 rows must not create 5,000 jobs.
 */
export async function createDatabaseRow(tx: Tx, input: CreateDatabaseRowInput, ctx: AuthContext): Promise<DatabaseRow> {
  await requireDatabaseAccess(tx, input.databasePageId, ctx, "edit");
  const props = await listDatabaseProperties(tx, input.databasePageId);
  const entries = await prepareValues(tx, props, input.databasePageId, ctx.organizationId, input.values ?? {});
  const page = await createPage(tx, {
    organizationId: ctx.organizationId,
    title: input.title ?? "",
    parentPageId: input.databasePageId,
    actorUserId: ctx.userId,
    skipReindex: true,
  });
  if (input.afterRowId || input.beforeRowId) {
    await movePage(tx, page.id, { parentPageId: input.databasePageId, afterId: input.afterRowId, beforeId: input.afterRowId ? undefined : input.beforeRowId });
  }
  await writeValues(tx, ctx.organizationId, page.id, entries);
  await touchPage(tx, input.databasePageId);
  return (await hydrateRows(tx, props, [page.id]))[0]!;
}

export interface SetDatabaseRowValuesInput {
  rowPageId: string;
  /**
   * property id -> new value; null clears it. The key "title" sets the row's title (a string).
   * Properties not listed are left alone.
   */
  values: Record<string, RowValue | null>;
  origin: DatabaseOrigin;
  originClient?: string;
}

/**
 * Sets (or clears) values on a row (edit access on the row page). Rejects unknown properties, unknown
 * option ids, wrong types and people who aren't members who can see the database. Bumps the row's
 * `updatedAt`; never enqueues embeddings for value changes (a title change does, like any page).
 */
export async function setDatabaseRowValues(tx: Tx, input: SetDatabaseRowValuesInput, ctx: AuthContext): Promise<DatabaseRow> {
  await requirePageAccess(tx, input.rowPageId, ctx, "edit");
  const { database } = await requireRowPage(tx, input.rowPageId);
  const props = await listDatabaseProperties(tx, database.id);
  const { title, ...rest } = input.values as Record<string, unknown>;
  const entries = await prepareValues(tx, props, database.id, ctx.organizationId, rest);
  if (title !== undefined) {
    if (typeof title !== "string") throw new InvalidInputError("title must be a string");
    await updatePageMeta(tx, input.rowPageId, { title });
  }
  await writeValues(tx, ctx.organizationId, input.rowPageId, entries);
  await touchPage(tx, input.rowPageId);
  return (await hydrateRows(tx, props, [input.rowPageId]))[0]!;
}

/**
 * Reorders a row among its database's rows (edit access on the database). Row order is page.rank and
 * only shows when the view has no sort.
 */
export async function moveDatabaseRow(
  tx: Tx,
  input: { rowPageId: string; beforeId?: string; afterId?: string; origin: DatabaseOrigin; originClient?: string },
  ctx: AuthContext,
): Promise<void> {
  const { database } = await requireRowPage(tx, input.rowPageId);
  await requireDatabaseAccess(tx, database.id, ctx, "edit");
  await movePage(tx, input.rowPageId, { parentPageId: database.id, beforeId: input.beforeId, afterId: input.afterId });
}

/**
 * "Name: value" lines for a row page's properties, for Markdown renderings (MCP/REST get_page).
 * Empty when the page isn't a database row. Readable values: option names, user names, ISO dates.
 */
export async function getRowPropertyLines(tx: Tx, rowPageId: string): Promise<string[]> {
  const [row] = await tx.select({ parentPageId: schema.page.parentPageId }).from(schema.page).where(eq(schema.page.id, rowPageId));
  if (!row?.parentPageId) return [];
  const [parent] = await tx.select({ type: schema.page.type }).from(schema.page).where(eq(schema.page.id, row.parentPageId));
  if (parent?.type !== "database") return [];
  const props = await listDatabaseProperties(tx, row.parentPageId);
  const [hydrated] = await hydrateRows(tx, props, [rowPageId]);
  if (!hydrated) return [];
  const personIds = [...new Set(props.filter((p) => p.type === "person").flatMap((p) => (hydrated.values[p.id] as string[] | undefined) ?? []))];
  const users = personIds.length > 0 ? await tx.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, personIds)) : [];
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const lines: string[] = [];
  for (const p of props) {
    const v = hydrated.values[p.id];
    if (v === undefined) continue;
    let text: string;
    if (p.type === "select") text = p.options.options?.find((o) => o.id === v)?.name ?? "";
    else if (p.type === "multi_select") text = (v as string[]).map((x) => p.options.options?.find((o) => o.id === x)?.name ?? "").filter(Boolean).join(", ");
    else if (p.type === "person") text = (v as string[]).map((x) => userName.get(x) ?? x).join(", ");
    else if (p.type === "date") text = typeof v === "object" && !Array.isArray(v) ? (v.end ? `${v.start} → ${v.end}` : v.start) : String(v);
    else if (p.type === "checkbox") text = "Yes";
    else text = String(v);
    if (text) lines.push(`${p.name}: ${text}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------

export interface CreateDatabaseViewInput {
  databasePageId: string;
  name: string;
  layout?: "table" | "board";
  /** Initial config (normalized). Wins over copyFromViewId. */
  config?: DatabaseViewConfig;
  /** Start from this view's shared config ("duplicate view"). */
  copyFromViewId?: string;
  origin: DatabaseOrigin;
  originClient?: string;
}

/** "Table" -> "Table 2", "Table 3"... when the (case-insensitive) name is taken by another view of the database. */
export function uniqueViewName(base: string, taken: string[]): string {
  const used = new Set(taken.map((n) => n.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  const stem = base.replace(/ \d+$/, "");
  for (let n = 2; ; n++) {
    const name = `${stem.slice(0, 95)} ${n}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

/** Adds a view (edit access). Without `config`/`copyFromViewId` it shows every property with no filter or sort; a board view defaults to grouping by the first select property. A name that collides with another view (case-insensitive) gets a number: "Table 2". */
export async function createDatabaseView(tx: Tx, input: CreateDatabaseViewInput, ctx: AuthContext): Promise<DatabaseView> {
  await requireDatabaseAccess(tx, input.databasePageId, ctx, "edit");
  const props = await listDatabaseProperties(tx, input.databasePageId);
  const cfgProps = toConfigProps(props);
  const layout = input.layout ?? "table";
  let raw: unknown = input.config;
  if (!raw && input.copyFromViewId) {
    const src = await loadView(tx, input.copyFromViewId);
    if (src.databasePageId !== input.databasePageId) throw new InvalidInputError("The view to copy belongs to another database");
    raw = src.config;
  }
  const config = normalizeDatabaseViewConfig(raw ?? { ...DEFAULT_DATABASE_VIEW_CONFIG, visibleProperties: ["title", ...props.map((p) => p.id)] }, cfgProps);
  if (layout === "board" && !config.groupByPropertyId) {
    const first = props.find((p) => p.type === "select");
    if (first) config.groupByPropertyId = first.id;
  }
  const existing = await tx.select({ id: schema.databaseView.id, rank: schema.databaseView.rank, name: schema.databaseView.name }).from(schema.databaseView).where(eq(schema.databaseView.databasePageId, input.databasePageId));
  const viewName = uniqueViewName(cleanName(input.name, "View"), existing.map((e) => e.name));
  const viewId = id("dbview");
  const rank = rankBetween(existing.map((e) => e.rank).sort().at(-1) ?? null, null);
  await tx.insert(schema.databaseView).values({
    id: viewId,
    organizationId: ctx.organizationId,
    databasePageId: input.databasePageId,
    name: viewName,
    layout,
    config: config as unknown as Json,
    rank,
    createdBy: ctx.userId,
  });
  await touchPage(tx, input.databasePageId);
  return toView(await loadView(tx, viewId), props);
}

export interface UpdateDatabaseViewInput {
  viewId: string;
  name?: string;
  layout?: "table" | "board";
  /** The shared config, replaced as a whole. */
  config?: DatabaseViewConfig;
  origin: DatabaseOrigin;
  originClient?: string;
}

/** A shared change to a view, seen by everyone (edit access on the database). */
export async function updateDatabaseView(tx: Tx, input: UpdateDatabaseViewInput, ctx: AuthContext): Promise<DatabaseView> {
  const view = await loadView(tx, input.viewId);
  await requireDatabaseAccess(tx, view.databasePageId, ctx, "edit");
  const props = await listDatabaseProperties(tx, view.databasePageId);
  const patch: Partial<typeof schema.databaseView.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = cleanName(input.name, "View");
  if (input.layout !== undefined) patch.layout = input.layout;
  if (input.config !== undefined) patch.config = normalizeDatabaseViewConfig(input.config, toConfigProps(props)) as unknown as Json;
  await tx.update(schema.databaseView).set(patch).where(eq(schema.databaseView.id, view.id));
  await touchPage(tx, view.databasePageId);
  return toView(await loadView(tx, view.id), props);
}

/** Deletes a view (edit access). A database always keeps at least one. */
export async function deleteDatabaseView(tx: Tx, input: { viewId: string; origin: DatabaseOrigin; originClient?: string }, ctx: AuthContext): Promise<void> {
  const view = await loadView(tx, input.viewId);
  await requireDatabaseAccess(tx, view.databasePageId, ctx, "edit");
  const siblings = await tx.select({ id: schema.databaseView.id }).from(schema.databaseView).where(eq(schema.databaseView.databasePageId, view.databasePageId));
  if (siblings.length <= 1) throw new UserFacingError("A database needs at least one view.");
  await tx.delete(schema.databaseView).where(eq(schema.databaseView.id, view.id));
  await touchPage(tx, view.databasePageId);
}

/** Moves a view tab before/after another (edit access). */
export async function reorderDatabaseView(
  tx: Tx,
  input: { viewId: string; beforeId?: string; afterId?: string; origin: DatabaseOrigin; originClient?: string },
  ctx: AuthContext,
): Promise<void> {
  const view = await loadView(tx, input.viewId);
  await requireDatabaseAccess(tx, view.databasePageId, ctx, "edit");
  const siblings = await tx.select({ id: schema.databaseView.id, rank: schema.databaseView.rank }).from(schema.databaseView).where(eq(schema.databaseView.databasePageId, view.databasePageId));
  const { rank, updates } = placeRank(siblings, view.id, input);
  for (const u of updates) await tx.update(schema.databaseView).set({ rank: u.rank }).where(eq(schema.databaseView.id, u.id));
  await tx.update(schema.databaseView).set({ rank, updatedAt: new Date() }).where(eq(schema.databaseView.id, view.id));
}

/**
 * Saves the caller's own version of a view ("only me"). Needs view access only. A config equal to the
 * shared one is stored as no override at all.
 */
export async function setPersonalViewConfig(tx: Tx, input: { viewId: string; config: DatabaseViewConfig }, ctx: AuthContext): Promise<DatabaseViewConfig> {
  const view = await loadView(tx, input.viewId);
  await requireDatabaseAccess(tx, view.databasePageId, ctx, "view");
  const props = await listDatabaseProperties(tx, view.databasePageId);
  const cfgProps = toConfigProps(props);
  const config = normalizeDatabaseViewConfig(input.config, cfgProps);
  if (isConfigEqual(config, normalizeDatabaseViewConfig(view.config, cfgProps))) {
    await tx.delete(schema.databaseViewPersonal).where(and(eq(schema.databaseViewPersonal.viewId, view.id), eq(schema.databaseViewPersonal.userId, ctx.userId)));
    return config;
  }
  await tx
    .insert(schema.databaseViewPersonal)
    .values({ viewId: view.id, userId: ctx.userId, organizationId: ctx.organizationId, config: config as unknown as Json })
    .onConflictDoUpdate({
      target: [schema.databaseViewPersonal.viewId, schema.databaseViewPersonal.userId],
      set: { config: config as unknown as Json, updatedAt: new Date() },
    });
  return config;
}

/** Drops the caller's personal changes to a view (back to the shared config). Needs view access. */
export async function clearPersonalViewConfig(tx: Tx, input: { viewId: string }, ctx: AuthContext): Promise<void> {
  const view = await loadView(tx, input.viewId);
  await requireDatabaseAccess(tx, view.databasePageId, ctx, "view");
  await tx.delete(schema.databaseViewPersonal).where(and(eq(schema.databaseViewPersonal.viewId, view.id), eq(schema.databaseViewPersonal.userId, ctx.userId)));
}

/**
 * "Save for everyone": makes `config` (default: the caller's personal config) the shared config and
 * clears the caller's personal one, in the caller's transaction. Needs edit access on the database.
 */
export async function saveViewForEveryone(tx: Tx, input: { viewId: string; config?: DatabaseViewConfig; origin: DatabaseOrigin; originClient?: string }, ctx: AuthContext): Promise<DatabaseView> {
  const view = await loadView(tx, input.viewId);
  await requireDatabaseAccess(tx, view.databasePageId, ctx, "edit");
  let config = input.config;
  if (!config) {
    const [personal] = await tx
      .select()
      .from(schema.databaseViewPersonal)
      .where(and(eq(schema.databaseViewPersonal.viewId, view.id), eq(schema.databaseViewPersonal.userId, ctx.userId)));
    if (!personal) throw new InvalidInputError("There are no personal changes to save for everyone");
    config = personal.config as unknown as DatabaseViewConfig;
  }
  const updated = await updateDatabaseView(tx, { viewId: view.id, config, origin: input.origin, originClient: input.originClient }, ctx);
  await tx.delete(schema.databaseViewPersonal).where(and(eq(schema.databaseViewPersonal.viewId, view.id), eq(schema.databaseViewPersonal.userId, ctx.userId)));
  return updated;
}
