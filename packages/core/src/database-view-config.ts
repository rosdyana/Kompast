/**
 * The DatabaseViewConfig shape, its pure normalizer and the date helpers the
 * filter UI and the query compiler share. Deliberately dependency-free (no
 * @kompast/db import) so client components can import it through the
 * "@kompast/core/database-view-config" subpath export, the same way
 * table-view-config.ts is reached, without pulling the Postgres client into
 * the browser bundle.
 *
 * Name note: the main "@kompast/core" barrel re-exports these types under a
 * `Database` prefix where they would clash with table-view-config.ts
 * (DatabaseFilterCondition, DatabaseFilterOperator, DatabaseSortRule). The
 * subpath export keeps the unprefixed names.
 */

/** Value types of a stored database property. */
export type PropertyType = "text" | "number" | "select" | "multi_select" | "date" | "person" | "checkbox" | "url";

/** Read-only properties that come from the page row itself, not from `database_property`. */
export type VirtualPropertyId = "title" | "created_time" | "last_edited_time" | "created_by";

export const VIRTUAL_PROPERTY_IDS: readonly VirtualPropertyId[] = ["title", "created_time", "last_edited_time", "created_by"];

/** Every property type, in the order a "new property" picker should list them. */
export const PROPERTY_TYPES: readonly PropertyType[] = ["text", "number", "select", "multi_select", "date", "person", "checkbox", "url"];

/** Named colors an option can use. Map to CSS with SELECT_OPTION_COLOR_CSS. */
export const SELECT_OPTION_COLORS = ["gray", "blue", "green", "amber", "red", "violet"] as const;
export type SelectOptionColor = (typeof SELECT_OPTION_COLORS)[number];

/** CSS color (design tokens) per option color name, for `<Lozenge color=...>`. */
export const SELECT_OPTION_COLOR_CSS: Record<SelectOptionColor, string> = {
  gray: "var(--text2)",
  blue: "var(--accent)",
  green: "var(--green)",
  amber: "var(--amber)",
  red: "var(--danger)",
  violet: "var(--violet)",
};

/** Filter operators. Which ones apply to which property type: see operatorsFor. */
export type FilterOperator =
  // text, url, title
  | "contains"
  | "does_not_contain"
  | "equals"
  | "does_not_equal"
  | "starts_with"
  | "ends_with"
  // number
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  // date, created_time, last_edited_time
  | "date_is"
  | "date_before"
  | "date_after"
  | "date_on_or_before"
  | "date_on_or_after"
  | "date_between"
  // select (one option id for is/is_not), select/multi_select/person/created_by (ids for has_any/has_none; "me" allowed for person)
  | "is"
  | "is_not"
  | "has_any"
  | "has_none"
  // checkbox
  | "is_checked"
  | "is_not_checked"
  // every type
  | "is_empty"
  | "is_not_empty";

/** Relative date presets. Weeks start on Monday. */
export type RelativeDate =
  | "today"
  | "tomorrow"
  | "yesterday"
  | "this_week"
  | "last_week"
  | "next_week"
  | "this_month"
  | "last_month"
  | "next_month"
  | "past_7_days"
  | "next_7_days"
  | "past_30_days"
  | "next_30_days";

export const RELATIVE_DATES: readonly RelativeDate[] = [
  "today",
  "tomorrow",
  "yesterday",
  "this_week",
  "last_week",
  "next_week",
  "this_month",
  "last_month",
  "next_month",
  "past_7_days",
  "next_7_days",
  "past_30_days",
  "next_30_days",
];

/** Value of a date filter: one day, an explicit range, or a relative preset resolved against the caller's `today`. */
export type DateFilterValue = { date: string } | { start: string; end: string } | { relative: RelativeDate };

/**
 * Filter operand. string for text operators and select `is`/`is_not`; number
 * for number operators; string[] for has_any/has_none (option ids, user ids or
 * the placeholder "me"); DateFilterValue for date operators. Absent for
 * operators that take none (is_empty, is_checked, ...). A condition whose
 * value is missing or empty is incomplete and matches everything.
 */
export type FilterValue = string | number | string[] | DateFilterValue;

/** One rule: `propertyId` (a property id or a virtual one) + operator + operand. */
export interface FilterCondition {
  kind: "condition";
  propertyId: string;
  operator: FilterOperator;
  value?: FilterValue;
}

/** AND/OR group. The root of a config's filter is always a group. */
export interface FilterGroup {
  kind: "group";
  op: "and" | "or";
  children: (FilterCondition | FilterGroup)[];
}

/** Sort rule, applied in list order. Empty values always sort last, in both directions. */
export interface SortRule {
  propertyId: string;
  direction: "asc" | "desc";
}

/** Everything a view remembers: filters, sorts, visible columns, widths and board grouping. */
export interface DatabaseViewConfig {
  /** Root group; nesting is limited to MAX_FILTER_DEPTH. */
  filter: FilterGroup;
  /** Empty = manual order (page.rank). Otherwise page.rank is the last tie-break. */
  sorts: SortRule[];
  /** Ordered ids, virtual ones included. "title" is always first and always present. */
  visibleProperties: string[];
  columnWidths?: Record<string, number>;
  /** Board layout: a select or person property. Table ignores it. */
  groupByPropertyId?: string | null;
  hideEmptyGroups?: boolean;
}

/** Root group (depth 1) -> condition or group (depth 2) -> conditions only. */
export const MAX_FILTER_DEPTH = 2;

/** Minimum a normalizer needs to know about a database property. */
export interface ConfigProperty {
  id: string;
  type: PropertyType;
}

export const DEFAULT_DATABASE_VIEW_CONFIG: DatabaseViewConfig = {
  filter: { kind: "group", op: "and", children: [] },
  sorts: [],
  visibleProperties: ["title"],
};

const TEXT_OPS: FilterOperator[] = ["contains", "does_not_contain", "equals", "does_not_equal", "starts_with", "ends_with", "is_empty", "is_not_empty"];
const NUMBER_OPS: FilterOperator[] = ["eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"];
const DATE_OPS: FilterOperator[] = ["date_is", "date_before", "date_after", "date_on_or_before", "date_on_or_after", "date_between", "is_empty", "is_not_empty"];
const DATE_OPS_NO_EMPTY = DATE_OPS.filter((o) => o !== "is_empty" && o !== "is_not_empty");
const SELECT_OPS: FilterOperator[] = ["is", "is_not", "has_any", "has_none", "is_empty", "is_not_empty"];
const MULTI_OPS: FilterOperator[] = ["has_any", "has_none", "is_empty", "is_not_empty"];

/** Operators valid for a property type (stored or virtual), in picker order. */
export function operatorsFor(type: PropertyType | VirtualPropertyId): FilterOperator[] {
  switch (type) {
    case "text":
    case "url":
      return TEXT_OPS;
    case "title":
      return TEXT_OPS;
    case "number":
      return NUMBER_OPS;
    case "select":
      return SELECT_OPS;
    case "multi_select":
    case "person":
      return MULTI_OPS;
    case "created_by":
      return ["has_any", "has_none"];
    case "date":
      return DATE_OPS;
    case "created_time":
    case "last_edited_time":
      return DATE_OPS_NO_EMPTY;
    case "checkbox":
      return ["is_checked", "is_not_checked"];
  }
}

/** Operators that take no operand. */
export function operatorTakesValue(op: FilterOperator): boolean {
  return !["is_empty", "is_not_empty", "is_checked", "is_not_checked"].includes(op);
}

/** What a property id is: a stored type, a virtual id, or null when unknown. */
export function propertyTypeOf(propertyId: string, properties: ConfigProperty[]): PropertyType | VirtualPropertyId | null {
  if ((VIRTUAL_PROPERTY_IDS as readonly string[]).includes(propertyId)) return propertyId as VirtualPropertyId;
  return properties.find((p) => p.id === propertyId)?.type ?? null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(s: unknown): s is string {
  if (typeof s !== "string" || !ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseDay(s: string): number {
  return Date.parse(`${s}T00:00:00Z`);
}
function fmtDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
const DAY = 86_400_000;

/** `today` shifted by a number of days, pure UTC calendar arithmetic. */
export function addDays(day: string, n: number): string {
  return fmtDay(parseDay(day) + n * DAY);
}

function startOfWeek(day: string): string {
  const dow = new Date(parseDay(day)).getUTCDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

function monthRange(day: string, offset: number): { start: string; end: string } {
  const d = new Date(parseDay(day));
  const first = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1);
  const last = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset + 1, 0);
  return { start: fmtDay(first), end: fmtDay(last) };
}

/**
 * Resolves a date filter operand to an inclusive calendar-day range against
 * the caller's `today` (YYYY-MM-DD). Past/next N days include today
 * (past_7_days = today-7 .. today, next_7_days = today .. today+7). Returns
 * null for a value that is not a valid date operand.
 */
export function resolveDateFilterValue(value: unknown, today: string): { start: string; end: string } | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.relative === "string") {
    switch (v.relative as RelativeDate) {
      case "today":
        return { start: today, end: today };
      case "tomorrow":
        return { start: addDays(today, 1), end: addDays(today, 1) };
      case "yesterday":
        return { start: addDays(today, -1), end: addDays(today, -1) };
      case "this_week":
      case "last_week":
      case "next_week": {
        const shift = v.relative === "this_week" ? 0 : v.relative === "last_week" ? -7 : 7;
        const monday = addDays(startOfWeek(today), shift);
        return { start: monday, end: addDays(monday, 6) };
      }
      case "this_month":
        return monthRange(today, 0);
      case "last_month":
        return monthRange(today, -1);
      case "next_month":
        return monthRange(today, 1);
      case "past_7_days":
        return { start: addDays(today, -7), end: today };
      case "next_7_days":
        return { start: today, end: addDays(today, 7) };
      case "past_30_days":
        return { start: addDays(today, -30), end: today };
      case "next_30_days":
        return { start: today, end: addDays(today, 30) };
      default:
        return null;
    }
  }
  if (isIsoDate(v.date)) return { start: v.date, end: v.date };
  if (isIsoDate(v.start) && isIsoDate(v.end)) {
    return v.start <= v.end ? { start: v.start, end: v.end } : { start: v.end, end: v.start };
  }
  return null;
}

function normalizeDateValue(raw: unknown): DateFilterValue | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const v = raw as Record<string, unknown>;
  if (typeof v.relative === "string" && (RELATIVE_DATES as readonly string[]).includes(v.relative)) return { relative: v.relative as RelativeDate };
  if (isIsoDate(v.date)) return { date: v.date };
  if (isIsoDate(v.start) && isIsoDate(v.end)) return { start: v.start, end: v.end };
  return undefined;
}

function normalizeValue(op: FilterOperator, raw: unknown): FilterValue | undefined {
  if (!operatorTakesValue(op)) return undefined;
  switch (op) {
    case "contains":
    case "does_not_contain":
    case "equals":
    case "does_not_equal":
    case "starts_with":
    case "ends_with":
    case "is":
    case "is_not":
      return typeof raw === "string" ? raw : undefined;
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
      return typeof n === "number" && Number.isFinite(n) ? n : undefined;
    }
    case "has_any":
    case "has_none": {
      const arr = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : undefined;
      if (!arr) return undefined;
      return [...new Set(arr.filter((x): x is string => typeof x === "string" && x !== ""))];
    }
    default:
      return normalizeDateValue(raw);
  }
}

function normalizeCondition(raw: unknown, properties: ConfigProperty[]): FilterCondition | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.propertyId !== "string" || typeof r.operator !== "string") return null;
  const type = propertyTypeOf(r.propertyId, properties);
  if (!type) return null;
  const operator = r.operator as FilterOperator;
  if (!operatorsFor(type).includes(operator)) return null;
  const value = normalizeValue(operator, r.value);
  return value === undefined ? { kind: "condition", propertyId: r.propertyId, operator } : { kind: "condition", propertyId: r.propertyId, operator, value };
}

function normalizeGroup(raw: unknown, properties: ConfigProperty[], depth: number): FilterGroup {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const children: (FilterCondition | FilterGroup)[] = [];
  if (Array.isArray(r.children)) {
    for (const child of r.children) {
      if (!child || typeof child !== "object") continue;
      const kind = (child as Record<string, unknown>).kind;
      if (kind === "group") {
        if (depth < MAX_FILTER_DEPTH) children.push(normalizeGroup(child, properties, depth + 1));
      } else {
        const c = normalizeCondition(child, properties);
        if (c) children.push(c);
      }
    }
  }
  return { kind: "group", op: r.op === "or" ? "or" : "and", children };
}

/**
 * Turns whatever is stored (jsonb, unvalidated at rest) or sent by a client
 * into a valid DatabaseViewConfig for `properties`: drops ids of deleted
 * properties, operators that don't fit the property's type, malformed
 * conditions and groups nested deeper than MAX_FILTER_DEPTH; "title" is forced
 * first in visibleProperties. Incomplete conditions are kept (the editor needs
 * them); the query compiler ignores them. Every reader goes through this, so a
 * personal config that mentions a since-deleted property degrades gracefully.
 */
export function normalizeDatabaseViewConfig(raw: unknown, properties: ConfigProperty[]): DatabaseViewConfig {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const known = (id: unknown): id is string => typeof id === "string" && propertyTypeOf(id, properties) !== null;

  const sorts: SortRule[] = [];
  if (Array.isArray(r.sorts)) {
    for (const s of r.sorts) {
      const sr = s as Record<string, unknown> | null;
      if (!sr || !known(sr.propertyId) || sorts.some((x) => x.propertyId === sr.propertyId)) continue;
      sorts.push({ propertyId: sr.propertyId, direction: sr.direction === "desc" ? "desc" : "asc" });
    }
  }

  const visible: string[] = ["title"];
  if (Array.isArray(r.visibleProperties)) {
    for (const id of r.visibleProperties) if (known(id) && !visible.includes(id)) visible.push(id);
  }

  const config: DatabaseViewConfig = { filter: normalizeGroup(r.filter, properties, 1), sorts, visibleProperties: visible };

  if (r.columnWidths && typeof r.columnWidths === "object") {
    const widths: Record<string, number> = {};
    for (const [k, w] of Object.entries(r.columnWidths as Record<string, unknown>)) {
      if (known(k) && typeof w === "number" && Number.isFinite(w)) widths[k] = Math.min(800, Math.max(60, Math.round(w)));
    }
    if (Object.keys(widths).length > 0) config.columnWidths = widths;
  }
  if (typeof r.groupByPropertyId === "string") {
    const t = propertyTypeOf(r.groupByPropertyId, properties);
    if (t === "select" || t === "person") config.groupByPropertyId = r.groupByPropertyId;
  }
  if (r.hideEmptyGroups === true) config.hideEmptyGroups = true;
  return config;
}

/** Deterministic JSON with sorted keys and the optional fields' defaults folded away, so two configs that mean the same thing compare equal. */
function canonical(c: DatabaseViewConfig): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, stable(x)]),
      );
    }
    return v;
  };
  const widths = c.columnWidths && Object.keys(c.columnWidths).length > 0 ? c.columnWidths : undefined;
  return JSON.stringify(
    stable({ ...c, columnWidths: widths, groupByPropertyId: c.groupByPropertyId ?? undefined, hideEmptyGroups: c.hideEmptyGroups ? true : undefined }),
  );
}

/** Structural equality ignoring key order and absent-vs-default optional fields. Used for the "only visible to you" bar. */
export function isConfigEqual(a: DatabaseViewConfig, b: DatabaseViewConfig): boolean {
  return canonical(a) === canonical(b);
}

/** Replaces every property id in a config through `map` (ids not in the map are dropped). Used when duplicating a database. */
export function remapConfigPropertyIds(config: DatabaseViewConfig, map: Map<string, string>): DatabaseViewConfig {
  const mapId = (id: string) => (VIRTUAL_PROPERTY_IDS as readonly string[]).includes(id) ? id : map.get(id);
  const group = (g: FilterGroup): FilterGroup => ({
    ...g,
    children: g.children.flatMap((c): (FilterCondition | FilterGroup)[] => {
      if (c.kind === "group") return [group(c)];
      const pid = mapId(c.propertyId);
      return pid ? [{ ...c, propertyId: pid }] : [];
    }),
  });
  const out: DatabaseViewConfig = {
    filter: group(config.filter),
    sorts: config.sorts.flatMap((s) => {
      const pid = mapId(s.propertyId);
      return pid ? [{ ...s, propertyId: pid }] : [];
    }),
    visibleProperties: config.visibleProperties.flatMap((id) => {
      const pid = mapId(id);
      return pid ? [pid] : [];
    }),
  };
  if (config.columnWidths) {
    const widths: Record<string, number> = {};
    for (const [k, w] of Object.entries(config.columnWidths)) {
      const pid = mapId(k);
      if (pid) widths[pid] = w;
    }
    out.columnWidths = widths;
  }
  if (config.groupByPropertyId) {
    const pid = mapId(config.groupByPropertyId);
    if (pid) out.groupByPropertyId = pid;
  }
  if (config.hideEmptyGroups) out.hideEmptyGroups = true;
  return out;
}
