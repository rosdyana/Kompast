import { eq, schema } from "@kompast/db";
import type { Tx } from "./types";
import { InvalidInputError, NotFoundError } from "./errors";
import { requirePageAccess } from "./page-permission";
import type { AuthContext } from "./permissions";
import {
  addDatabaseProperty,
  createDatabase,
  createDatabaseRow,
  getDatabase,
  listDatabaseProperties,
  setDatabaseRowValues,
  type CreateDatabaseInput,
  type DatabaseOrigin,
  type DatabaseProperty,
  type DatabaseRow,
  type PropertyOptionsInput,
  type RowValue,
} from "./database";
import { queryDatabase } from "./database-query";
import {
  DEFAULT_DATABASE_VIEW_CONFIG,
  MAX_FILTER_DEPTH,
  PROPERTY_TYPES,
  RELATIVE_DATES,
  VIRTUAL_PROPERTY_IDS,
  isIsoDate,
  operatorTakesValue,
  operatorsFor,
  type DatabaseViewConfig,
  type FilterCondition,
  type FilterGroup,
  type FilterOperator,
  type FilterValue,
  type PropertyType,
  type SortRule,
  type VirtualPropertyId,
} from "./database-view-config";

/**
 * Name <-> id translation for callers that can't know internal ids: the MCP tools and the REST
 * API speak property names ("Status"), option names ("Done"), user names / emails / "me", and ISO
 * dates; core's database functions speak ids. Everything here also accepts the raw ids, so a
 * caller that already holds them (from get_database) can mix both. Errors are InvalidInputError
 * (400) and list the valid names.
 *
 * The `*Named` orchestration functions at the bottom are the shared bodies of the MCP tools and the
 * REST routes, so the two adapters stay thin.
 */

// ---------------------------------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------------------------------

const VIRTUAL_LABELS: Record<VirtualPropertyId, string> = {
  title: "Title",
  created_time: "Created time",
  last_edited_time: "Last edited time",
  created_by: "Created by",
};

/** A property reference resolved to an id: a stored property, or one of the virtual ones. */
export interface ResolvedProperty {
  id: string;
  type: PropertyType | VirtualPropertyId;
  /** The stored property; absent for virtual ones. */
  prop?: DatabaseProperty;
  /** Name for messages and output. */
  name: string;
}

function normName(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

/** Every property name a caller may use, for error messages. */
export function validPropertyNames(props: DatabaseProperty[]): string[] {
  return ["Title", ...props.map((p) => p.name), "Created time", "Last edited time", "Created by"];
}

/**
 * Resolves a property id or name (case-insensitive) to a property. The virtual columns answer to
 * their id (`title`, `created_time`, ...) and their label ("Title", "Created time", ...); "Name"
 * also means the title unless a stored property is called that.
 */
export function resolvePropertyRef(props: DatabaseProperty[], ref: string): ResolvedProperty {
  const raw = String(ref ?? "").trim();
  const byId = props.find((p) => p.id === raw);
  if (byId) return { id: byId.id, type: byId.type, prop: byId, name: byId.name };
  const n = normName(raw);
  const byName = props.find((p) => normName(p.name) === n);
  if (byName) return { id: byName.id, type: byName.type, prop: byName, name: byName.name };
  for (const v of VIRTUAL_PROPERTY_IDS) {
    if (raw === v || n === normName(VIRTUAL_LABELS[v])) return { id: v, type: v, name: VIRTUAL_LABELS[v] };
  }
  if (n === "name") return { id: "title", type: "title", name: VIRTUAL_LABELS.title };
  throw new InvalidInputError(`Unknown property "${raw}". Valid properties: ${validPropertyNames(props).join(", ")}`);
}

// ---------------------------------------------------------------------------------------------------
// Options and people
// ---------------------------------------------------------------------------------------------------

/** An option id or name (case-insensitive) of a select / multi_select property -> its id. */
export function resolveOptionRef(prop: DatabaseProperty, ref: unknown): string {
  const options = prop.options.options ?? [];
  const raw = typeof ref === "string" ? ref.trim() : String(ref);
  const hit = options.find((o) => o.id === raw) ?? options.find((o) => normName(o.name) === normName(raw));
  if (!hit) {
    throw new InvalidInputError(`Unknown option "${raw}" for property "${prop.name}". Valid options: ${options.map((o) => o.name).join(", ") || "(none yet)"}`);
  }
  return hit.id;
}

/** The workspace's people, loaded once per call so name lookups don't query per value. */
export interface PeopleDirectory {
  byId: Map<string, { id: string; name: string; email: string }>;
  list: { id: string; name: string; email: string }[];
}

export async function loadPeopleDirectory(tx: Tx, organizationId: string): Promise<PeopleDirectory> {
  const rows = await tx
    .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(eq(schema.member.organizationId, organizationId));
  return { byId: new Map(rows.map((r) => [r.id, r])), list: rows };
}

/**
 * A user id, email, display name (case-insensitive, must be unambiguous) or "me" -> a user id.
 * `keepMe` leaves "me" as the placeholder, which is what filters expect (queryDatabase resolves it
 * to the caller); values need a real id.
 */
export function resolvePersonRef(dir: PeopleDirectory, ref: unknown, ctx: { userId: string }, keepMe: boolean): string {
  const raw = String(ref ?? "").trim();
  if (raw.toLowerCase() === "me") return keepMe ? "me" : ctx.userId;
  if (dir.byId.has(raw)) return raw;
  const lower = raw.toLowerCase();
  const byEmail = dir.list.find((u) => u.email.toLowerCase() === lower);
  if (byEmail) return byEmail.id;
  const byName = dir.list.filter((u) => u.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!.id;
  if (byName.length > 1) throw new InvalidInputError(`"${raw}" matches more than one person; use an email address: ${byName.map((u) => u.email).join(", ")}`);
  throw new InvalidInputError(`Unknown person "${raw}". Use "me", an email address or a name of a workspace member`);
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [v];
}

// ---------------------------------------------------------------------------------------------------
// Filters and sorts, names -> ids
// ---------------------------------------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseNumber(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(/,/g, "")) : NaN;
  if (!Number.isFinite(n)) throw new InvalidInputError(`${what} needs a number, got ${JSON.stringify(v)}`);
  return n;
}

/** A date operand: "2026-12-18", "today"/"this_week"/..., {date}, {start,end}, {relative} or [start, end]. */
function resolveDateOperand(v: unknown, operator: FilterOperator, what: string): FilterValue {
  const bad = () =>
    new InvalidInputError(
      `${what} needs a date: "YYYY-MM-DD", a relative value (${RELATIVE_DATES.join(", ")}), or for date_between {"start":"YYYY-MM-DD","end":"YYYY-MM-DD"}`,
    );
  let out: FilterValue;
  if (typeof v === "string") {
    const s = v.trim();
    if ((RELATIVE_DATES as readonly string[]).includes(s)) out = { relative: s as (typeof RELATIVE_DATES)[number] };
    else if (isIsoDate(s)) out = { date: s };
    else if (/^\d{4}-\d{2}-\d{2}T/.test(s) && isIsoDate((s as string).slice(0, 10))) out = { date: (s as string).slice(0, 10) };
    else throw bad();
  } else if (Array.isArray(v) && v.length === 2 && v.every(isIsoDate)) {
    out = { start: v[0] as string, end: v[1] as string };
  } else if (isObject(v)) {
    if (typeof v.relative === "string" && (RELATIVE_DATES as readonly string[]).includes(v.relative)) out = { relative: v.relative as (typeof RELATIVE_DATES)[number] };
    else if (isIsoDate(v.start) && isIsoDate(v.end)) out = { start: v.start, end: v.end };
    else if (isIsoDate(v.date)) out = { date: v.date };
    else throw bad();
  } else {
    throw bad();
  }
  if (operator === "date_between" && !("start" in out) && !("relative" in out)) {
    throw new InvalidInputError(`${what}: date_between needs a range {"start":"YYYY-MM-DD","end":"YYYY-MM-DD"} or a relative value such as this_week`);
  }
  if (operator !== "date_between" && "start" in out) throw new InvalidInputError(`${what}: only date_between takes a range; use a single date or a relative value`);
  return out;
}

function resolveConditionValue(
  prop: ResolvedProperty,
  operator: FilterOperator,
  value: unknown,
  dir: PeopleDirectory | null,
  ctx: { userId: string },
): FilterValue {
  const what = `Filter on "${prop.name}" (${operator})`;
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) {
    throw new InvalidInputError(`${what} needs a value`);
  }
  switch (prop.type) {
    case "text":
    case "url":
    case "title":
      return String(value);
    case "number":
      return parseNumber(value, what);
    case "date":
    case "created_time":
    case "last_edited_time":
      return resolveDateOperand(value, operator, what);
    case "select":
    case "multi_select": {
      const p = prop.prop!;
      if (operator === "is" || operator === "is_not") {
        if (Array.isArray(value)) throw new InvalidInputError(`${what} takes one option; use has_any / has_none for several`);
        return resolveOptionRef(p, value);
      }
      return asList(value).map((x) => resolveOptionRef(p, x));
    }
    case "person":
    case "created_by": {
      if (!dir) throw new InvalidInputError("Internal: people directory missing");
      return asList(value).map((x) => resolvePersonRef(dir, x, ctx, true));
    }
    case "checkbox":
      throw new InvalidInputError(`${what} takes no value`);
  }
}

function assertDepth(depth: number) {
  if (depth > MAX_FILTER_DEPTH) throw new InvalidInputError(`Filters can nest groups only one level deep (a group inside the top-level group)`);
}

function resolveFilterNode(
  props: DatabaseProperty[],
  node: unknown,
  depth: number,
  dir: PeopleDirectory | null,
  ctx: { userId: string },
): FilterCondition | FilterGroup {
  if (!isObject(node)) throw new InvalidInputError(`A filter entry must be an object: a condition {"property","operator","value"} or a group {"op":"and"|"or","children":[...]}`);
  if (Array.isArray(node.children) || node.kind === "group") {
    assertDepth(depth);
    const opRaw = String(node.op ?? "and").toLowerCase();
    if (opRaw !== "and" && opRaw !== "or") throw new InvalidInputError(`A filter group's op must be "and" or "or", got "${opRaw}"`);
    const children = (Array.isArray(node.children) ? node.children : []).map((c) => resolveFilterNode(props, c, depth + 1, dir, ctx));
    return { kind: "group", op: opRaw, children };
  }
  const ref = node.property ?? node.propertyId;
  if (typeof ref !== "string") throw new InvalidInputError(`A filter condition needs a "property" (a property name)`);
  const prop = resolvePropertyRef(props, ref);
  const operator = String(node.operator ?? "") as FilterOperator;
  const valid = operatorsFor(prop.type);
  if (!valid.includes(operator)) {
    throw new InvalidInputError(`Operator "${operator}" doesn't apply to ${prop.name} (${prop.type}). Valid operators: ${valid.join(", ")}`);
  }
  if (!operatorTakesValue(operator)) return { kind: "condition", propertyId: prop.id, operator };
  return { kind: "condition", propertyId: prop.id, operator, value: resolveConditionValue(prop, operator, node.value, dir, ctx) };
}

/**
 * A caller-written filter -> the id-based FilterGroup core expects. Accepts the root as a group
 * `{ op, children }` (`op` defaults to "and"), a single condition, or an array of conditions
 * (AND). Conditions: `{ property, operator, value? }` where `property` is a name (or id), `value`
 * uses option names, user names/emails/"me" and ISO dates. Throws InvalidInputError for unknown
 * names, operators that don't fit the type, a missing value, or nesting deeper than 2 levels.
 */
export function resolveFilterNames(props: DatabaseProperty[], filter: unknown, dir: PeopleDirectory | null, ctx: { userId: string }): FilterGroup {
  if (filter === undefined || filter === null) return { kind: "group", op: "and", children: [] };
  const root = Array.isArray(filter) ? { op: "and", children: filter } : isObject(filter) && !Array.isArray(filter.children) && filter.kind !== "group" ? { op: "and", children: [filter] } : filter;
  const resolved = resolveFilterNode(props, root, 1, dir, ctx);
  return resolved.kind === "group" ? resolved : { kind: "group", op: "and", children: [resolved] };
}

/** `[{ property, direction? }]` (or bare names) -> SortRules. Direction defaults to "asc". */
export function resolveSortNames(props: DatabaseProperty[], sorts: unknown): SortRule[] {
  if (sorts === undefined || sorts === null) return [];
  if (!Array.isArray(sorts)) throw new InvalidInputError(`sorts must be a list like [{"property":"Due","direction":"desc"}]`);
  return sorts.map((s) => {
    const ref = typeof s === "string" ? s : isObject(s) ? (s.property ?? s.propertyId) : undefined;
    if (typeof ref !== "string") throw new InvalidInputError(`A sort needs a "property" (a property name)`);
    const dirRaw = isObject(s) ? String(s.direction ?? "asc").toLowerCase() : "asc";
    if (dirRaw !== "asc" && dirRaw !== "desc") throw new InvalidInputError(`A sort direction must be "asc" or "desc", got "${dirRaw}"`);
    return { propertyId: resolvePropertyRef(props, ref).id, direction: dirRaw };
  });
}

// ---------------------------------------------------------------------------------------------------
// Row values, names -> ids
// ---------------------------------------------------------------------------------------------------

function resolveDateValue(prop: DatabaseProperty, v: unknown): RowValue {
  const bad = () => new InvalidInputError(`Property "${prop.name}" (date) needs "YYYY-MM-DD" (or an ISO timestamp), or {"start":...,"end":...}`);
  if (typeof v === "string") return { start: v.trim() };
  if (isObject(v) && typeof v.start === "string") return { start: v.start, end: typeof v.end === "string" && v.end !== "" ? v.end : null };
  throw bad();
}

/**
 * `{ "Status": "Done", "Owner": "me", "Due": "2026-12-24", "Title": "..." }` -> `{ [propertyId]: RowValue | null }`
 * for createDatabaseRow / setDatabaseRowValues. Keys are property names or ids; `null` clears a value;
 * the key "title" (or "Title"/"Name") sets the row title. Select and multi_select take option names,
 * person takes names/emails/"me" (a string or a list), date takes "YYYY-MM-DD" or {start,end}.
 * Virtual read-only columns (created/edited time, created by) are rejected.
 */
export function resolveValueNames(
  props: DatabaseProperty[],
  values: unknown,
  dir: PeopleDirectory | null,
  ctx: { userId: string },
): Record<string, RowValue | null> {
  if (values === undefined || values === null) return {};
  if (!isObject(values)) throw new InvalidInputError(`values must be an object of property name -> value`);
  const out: Record<string, RowValue | null> = {};
  for (const [key, raw] of Object.entries(values)) {
    const ref = resolvePropertyRef(props, key);
    if (ref.id === "title") {
      if (raw === null || typeof raw !== "string") throw new InvalidInputError("The title must be a string");
      out.title = raw;
      continue;
    }
    if (!ref.prop) throw new InvalidInputError(`"${ref.name}" is read-only and can't be set`);
    if (ref.prop.id in out) throw new InvalidInputError(`Property "${ref.name}" appears twice in values`);
    const prop = ref.prop;
    if (raw === null) {
      out[prop.id] = null;
      continue;
    }
    switch (prop.type) {
      case "text":
      case "url":
        if (typeof raw !== "string") throw new InvalidInputError(`Property "${prop.name}" (${prop.type}) needs a string`);
        out[prop.id] = raw;
        break;
      case "number":
        out[prop.id] = parseNumber(raw, `Property "${prop.name}" (number)`);
        break;
      case "checkbox":
        if (typeof raw !== "boolean") throw new InvalidInputError(`Property "${prop.name}" (checkbox) needs true or false`);
        out[prop.id] = raw;
        break;
      case "select": {
        if (Array.isArray(raw)) throw new InvalidInputError(`Property "${prop.name}" (select) takes one option`);
        out[prop.id] = raw === "" ? null : resolveOptionRef(prop, raw);
        break;
      }
      case "multi_select":
        out[prop.id] = asList(raw).map((x) => resolveOptionRef(prop, x));
        break;
      case "person": {
        if (!dir) throw new InvalidInputError("Internal: people directory missing");
        out[prop.id] = asList(raw).map((x) => resolvePersonRef(dir, x, ctx, false));
        break;
      }
      case "date":
        out[prop.id] = resolveDateValue(prop, raw);
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Rendering, ids -> names
// ---------------------------------------------------------------------------------------------------

/** A cell in readable form: option names, user names, ISO dates; checkboxes as booleans. */
export type RenderedValue = string | number | boolean | string[] | { start: string; end: string };

/** Readable form of one stored value; undefined when empty. Unknown ids fall back to the id itself. */
export function renderValue(prop: DatabaseProperty, v: RowValue | undefined, dir: PeopleDirectory): RenderedValue | undefined {
  if (v === undefined) return prop.type === "checkbox" ? false : undefined;
  switch (prop.type) {
    case "select":
      return prop.options.options?.find((o) => o.id === v)?.name ?? String(v);
    case "multi_select":
      return (v as string[]).map((x) => prop.options.options?.find((o) => o.id === x)?.name ?? x);
    case "person":
      return (v as string[]).map((x) => dir.byId.get(x)?.name ?? x);
    case "date": {
      const d = v as { start: string; end?: string | null };
      return d.end ? { start: d.start, end: d.end } : d.start;
    }
    default:
      return v as string | number | boolean;
  }
}

/** A row for output: `properties` keyed by property name, empty values left out (checkboxes are always present). */
export interface RenderedRow {
  id: string;
  title: string;
  icon: string | null;
  properties: Record<string, RenderedValue>;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
}

export function renderRow(props: DatabaseProperty[], row: DatabaseRow, dir: PeopleDirectory): RenderedRow {
  const properties: Record<string, RenderedValue> = {};
  for (const p of props) {
    const r = renderValue(p, row.values[p.id], dir);
    if (r !== undefined) properties[p.name] = r;
  }
  return {
    id: row.pageId,
    title: row.title,
    icon: row.icon,
    properties,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdBy: row.createdBy ? (dir.byId.get(row.createdBy)?.name ?? row.createdBy) : null,
  };
}

function renderOperand(prop: ResolvedProperty, value: FilterValue | undefined, dir: PeopleDirectory): unknown {
  if (value === undefined) return undefined;
  if (prop.type === "select" || prop.type === "multi_select") {
    const name = (id: string) => prop.prop?.options.options?.find((o) => o.id === id)?.name ?? id;
    return Array.isArray(value) ? value.map(name) : typeof value === "string" ? name(value) : value;
  }
  if (prop.type === "person" || prop.type === "created_by") {
    const name = (id: string) => (id === "me" ? "me" : (dir.byId.get(id)?.name ?? id));
    return Array.isArray(value) ? value.map(name) : value;
  }
  return value;
}

function renderFilterNode(props: DatabaseProperty[], node: FilterCondition | FilterGroup, dir: PeopleDirectory): unknown {
  if (node.kind === "group") return { op: node.op, children: node.children.map((c) => renderFilterNode(props, c, dir)) };
  let prop: ResolvedProperty;
  try {
    prop = resolvePropertyRef(props, node.propertyId);
  } catch {
    return { property: node.propertyId, operator: node.operator, value: node.value };
  }
  const value = renderOperand(prop, node.value, dir);
  return value === undefined ? { property: prop.name, operator: node.operator } : { property: prop.name, operator: node.operator, value };
}

/** A view config with property and option ids replaced by names (the shape resolveFilterNames accepts back). */
export function renderViewConfig(props: DatabaseProperty[], config: DatabaseViewConfig, dir: PeopleDirectory) {
  const nameOf = (id: string) => {
    try {
      return resolvePropertyRef(props, id).name;
    } catch {
      return id;
    }
  };
  return {
    filter: renderFilterNode(props, config.filter, dir),
    sorts: config.sorts.map((s) => ({ property: nameOf(s.propertyId), direction: s.direction })),
    visibleProperties: config.visibleProperties.map(nameOf),
    groupBy: config.groupByPropertyId ? nameOf(config.groupByPropertyId) : null,
  };
}

/** Today's date in an IANA zone, "YYYY-MM-DD". Throws InvalidInputError for an unknown zone. */
export function todayInTimeZone(timeZone: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    throw new InvalidInputError(`Unknown time zone "${timeZone}". Use an IANA name such as "UTC" or "Asia/Jakarta"`);
  }
}

// ---------------------------------------------------------------------------------------------------
// Shared bodies of the MCP tools and REST routes
// ---------------------------------------------------------------------------------------------------

/** Schema of one property for output: names, never ids of options. */
function describeProperty(p: DatabaseProperty) {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    ...(p.options.options ? { options: p.options.options.map((o) => ({ id: o.id, name: o.name, color: o.color })) } : {}),
    ...(p.type === "number" ? { format: p.options.format ?? "number", ...(p.options.currency ? { currency: p.options.currency } : {}) } : {}),
    ...(p.type === "date" ? { includeTime: p.options.includeTime === true } : {}),
    operators: operatorsFor(p.type),
  };
}

/**
 * A database's schema and views for a caller that thinks in names: properties with their types and
 * option names, and each view with its shared config (and the caller's own, when it differs)
 * rendered by name. Needs view access. NotFoundError for anything else, without leaking a title.
 */
export async function describeDatabase(tx: Tx, databasePageId: string, ctx: AuthContext) {
  const detail = await getDatabase(tx, databasePageId, ctx);
  const dir = await loadPeopleDirectory(tx, ctx.organizationId);
  return {
    id: detail.page.id,
    title: detail.page.title,
    icon: detail.page.icon,
    canEdit: detail.canEdit,
    properties: [
      { id: "title", name: "Title", type: "title", operators: operatorsFor("title") },
      ...detail.properties.map(describeProperty),
      { id: "created_time", name: "Created time", type: "created_time", operators: operatorsFor("created_time") },
      { id: "last_edited_time", name: "Last edited time", type: "last_edited_time", operators: operatorsFor("last_edited_time") },
      { id: "created_by", name: "Created by", type: "created_by", operators: operatorsFor("created_by") },
    ],
    views: detail.views.map((v) => ({
      id: v.id,
      name: v.name,
      layout: v.layout,
      config: renderViewConfig(detail.properties, v.config, dir),
      ...(v.personalConfig ? { yourChanges: renderViewConfig(detail.properties, v.personalConfig, dir) } : {}),
    })),
  };
}

export interface QueryDatabaseNamedInput {
  databasePageId: string;
  viewId?: string;
  /** Filter by names; see resolveFilterNames. Replaces the view's filter when given. */
  filter?: unknown;
  /** Sorts by names; see resolveSortNames. Replaces the view's sorts when given. */
  sorts?: unknown;
  search?: string;
  limit?: number;
  offset?: number;
  /** IANA zone used for relative dates; default "UTC". */
  timeZone?: string;
}

/**
 * Queries a database with names. With a viewId, the view's effective config (your changes, else the
 * shared one) is the base; a `filter` and/or `sorts` replace the matching part. Without a view the
 * base is "no filter, manual order". `today` is computed in `timeZone` (default UTC).
 */
export async function queryDatabaseNamed(tx: Tx, input: QueryDatabaseNamedInput, ctx: AuthContext) {
  await requirePageAccess(tx, input.databasePageId, ctx, "view");
  const props = await listDatabaseProperties(tx, input.databasePageId);
  const dir = await loadPeopleDirectory(tx, ctx.organizationId);
  const timeZone = input.timeZone ?? "UTC";
  const today = todayInTimeZone(timeZone);

  let config: DatabaseViewConfig | undefined;
  if (input.filter !== undefined || input.sorts !== undefined) {
    let base: DatabaseViewConfig = DEFAULT_DATABASE_VIEW_CONFIG;
    if (input.viewId) {
      const detail = await getDatabase(tx, input.databasePageId, ctx);
      const view = detail.views.find((v) => v.id === input.viewId);
      if (!view) throw new NotFoundError(`View ${input.viewId} not found`);
      base = view.personalConfig ?? view.config;
    }
    config = {
      ...base,
      filter: input.filter !== undefined ? resolveFilterNames(props, input.filter, dir, ctx) : base.filter,
      sorts: input.sorts !== undefined ? resolveSortNames(props, input.sorts) : base.sorts,
    };
  }
  const result = await queryDatabase(
    tx,
    {
      databasePageId: input.databasePageId,
      viewId: config ? undefined : input.viewId,
      config,
      search: input.search,
      limit: input.limit,
      offset: input.offset,
      today,
      timeZone,
    },
    ctx,
  );
  return {
    rows: result.rows.map((r) => renderRow(props, r, dir)),
    total: result.total,
    hasMore: result.hasMore,
    appliedFilter: renderFilterNode(props, result.config.filter, dir),
    appliedSorts: result.config.sorts.map((s) => ({ property: resolvePropertyRef(props, s.propertyId).name, direction: s.direction })),
  };
}

export interface CreateDatabaseRowNamedInput {
  databasePageId: string;
  title?: string;
  /** Property name (or id) -> value; see resolveValueNames. */
  values?: unknown;
  origin: DatabaseOrigin;
  originClient?: string;
}

/** Creates a row from names; returns it rendered. */
export async function createRowNamed(tx: Tx, input: CreateDatabaseRowNamedInput, ctx: AuthContext): Promise<RenderedRow> {
  await requirePageAccess(tx, input.databasePageId, ctx, "view");
  const props = await listDatabaseProperties(tx, input.databasePageId);
  const dir = await loadPeopleDirectory(tx, ctx.organizationId);
  const { title: valuesTitle, ...values } = resolveValueNames(props, input.values, dir, ctx);
  const row = await createDatabaseRow(
    tx,
    { databasePageId: input.databasePageId, title: input.title ?? (typeof valuesTitle === "string" ? valuesTitle : undefined), values, origin: input.origin, originClient: input.originClient },
    ctx,
  );
  return renderRow(props, row, dir);
}

export interface UpdateDatabaseRowNamedInput {
  rowPageId: string;
  /** When set, the row must belong to this database (REST path check). */
  databasePageId?: string;
  /** Property name (or id) -> value, null clears; "Title" renames the row. */
  values?: unknown;
  title?: string;
  origin: DatabaseOrigin;
  originClient?: string;
}

/** The database a row belongs to (NotFoundError when the page isn't a visible database row). */
export async function requireRowDatabaseId(tx: Tx, rowPageId: string, expectedDatabaseId?: string): Promise<string> {
  const [row] = await tx.select({ parentPageId: schema.page.parentPageId }).from(schema.page).where(eq(schema.page.id, rowPageId));
  if (!row?.parentPageId || (expectedDatabaseId && row.parentPageId !== expectedDatabaseId)) throw new NotFoundError(`Row ${rowPageId} not found`);
  const [parent] = await tx.select({ type: schema.page.type }).from(schema.page).where(eq(schema.page.id, row.parentPageId));
  if (parent?.type !== "database") throw new NotFoundError(`Row ${rowPageId} not found`);
  return row.parentPageId;
}

/** Sets or clears values of a row by names; returns the row rendered. */
export async function updateRowNamed(tx: Tx, input: UpdateDatabaseRowNamedInput, ctx: AuthContext): Promise<RenderedRow> {
  // The row's own visibility decides, so an unreadable row looks exactly like a missing one.
  await requirePageAccess(tx, input.rowPageId, ctx, "view");
  const databasePageId = await requireRowDatabaseId(tx, input.rowPageId, input.databasePageId);
  const props = await listDatabaseProperties(tx, databasePageId);
  const dir = await loadPeopleDirectory(tx, ctx.organizationId);
  const values = resolveValueNames(props, input.values, dir, ctx);
  if (input.title !== undefined) values.title = input.title;
  if (Object.keys(values).length === 0) throw new InvalidInputError("Nothing to update: pass values or a title");
  const row = await setDatabaseRowValues(tx, { rowPageId: input.rowPageId, values, origin: input.origin, originClient: input.originClient }, ctx);
  return renderRow(props, row, dir);
}

export interface CreateDatabaseNamedInput extends Omit<CreateDatabaseInput, "organizationId" | "actorUserId" | "defaults"> {
  /** Extra properties to add after the defaults (Status, Date), or instead of them with `defaults: false`. */
  properties?: { name: string; type: PropertyType; options?: string[] | PropertyOptionsInput }[];
  /** Keep the default Status and Date properties (default true). */
  defaults?: boolean;
}

/** Creates a database and adds `properties` (select options may be plain names). Returns the described database. */
export async function createDatabaseNamed(tx: Tx, input: CreateDatabaseNamedInput, ctx: AuthContext) {
  const { properties, ...rest } = input;
  for (const p of properties ?? []) {
    if (!(PROPERTY_TYPES as readonly string[]).includes(p.type)) throw new InvalidInputError(`Unknown property type "${p.type}". Valid types: ${PROPERTY_TYPES.join(", ")}`);
  }
  const { pageId, viewId } = await createDatabase(tx, { ...rest, organizationId: ctx.organizationId, actorUserId: ctx.userId });
  for (const p of properties ?? []) {
    await addDatabaseProperty(tx, { databasePageId: pageId, name: p.name, type: p.type, options: toOptionsInput(p.options), origin: input.origin, originClient: input.originClient }, ctx);
  }
  return { ...(await describeDatabase(tx, pageId, ctx)), defaultViewId: viewId };
}

function toOptionsInput(o: string[] | PropertyOptionsInput | undefined): PropertyOptionsInput | undefined {
  if (!o) return undefined;
  return Array.isArray(o) ? { options: o.map((name) => ({ name })) } : o;
}

/** Adds a property to a database; returns it with its option ids. */
export async function addPropertyNamed(
  tx: Tx,
  input: { databasePageId: string; name: string; type: PropertyType; options?: string[] | PropertyOptionsInput; origin: DatabaseOrigin; originClient?: string },
  ctx: AuthContext,
) {
  if (!(PROPERTY_TYPES as readonly string[]).includes(input.type)) throw new InvalidInputError(`Unknown property type "${input.type}". Valid types: ${PROPERTY_TYPES.join(", ")}`);
  const p = await addDatabaseProperty(
    tx,
    { databasePageId: input.databasePageId, name: input.name, type: input.type, options: toOptionsInput(input.options), origin: input.origin, originClient: input.originClient },
    ctx,
  );
  return describeProperty(p);
}
