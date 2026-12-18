import {
  MAX_FILTER_DEPTH,
  SELECT_OPTION_COLORS,
  operatorsFor,
  type DatabaseViewConfig,
  type FilterCondition,
  type FilterGroup,
  type FilterOperator,
  type PropertyType,
  type SelectOptionColor,
  type VirtualPropertyId,
} from "@kompast/core/database-view-config";
import type { RowValue } from "@kompast/core";
import type { getDatabaseFn, queryDatabaseFn } from "@/lib/server-fns/databases";

/** Pure helpers of the database UI: filter-tree editing, ordering, board grouping, optimistic row changes, value formatting. No React. */

export type DatabaseDetail = Awaited<ReturnType<typeof getDatabaseFn>>;
export type DbProperty = DatabaseDetail["properties"][number];
export type DbView = DatabaseDetail["views"][number];
export type QueryResult = Awaited<ReturnType<typeof queryDatabaseFn>>;
export type DbRow = QueryResult["rows"][number];
export type DbPerson = { id: string; name: string; image: string | null };
export type { RowValue };

/**
 * The server functions validate the filter with a depth-limited zod schema, so TypeScript can't see that the recursive
 * DatabaseViewConfig fits it (it does: nesting is limited to two levels). The server re-normalizes whatever it gets.
 */
export const wire = (config: DatabaseViewConfig): never => config as never;

export type FilterNode = FilterCondition | FilterGroup;

/** A column the user can show: a stored property or one of the virtual ones. */
export interface ColumnInfo {
  id: string;
  type: PropertyType | VirtualPropertyId;
  name: string;
  /** Only stored properties can be edited, and only title is a virtual column with an editable value. */
  property: DbProperty | null;
}

export const VIRTUAL_COLUMNS: VirtualPropertyId[] = ["title", "created_time", "last_edited_time", "created_by"];

// ---------------------------------------------------------------------------------------------------
// Filter tree
// ---------------------------------------------------------------------------------------------------

/** Child indexes from the root group: [] = root, [2] = the third child, [2, 0] = its first child. */
export type NodePath = number[];

export function isGroup(n: FilterNode): n is FilterGroup {
  return n.kind === "group";
}

export function getNode(root: FilterGroup, path: NodePath): FilterNode | undefined {
  let node: FilterNode = root;
  for (const i of path) {
    if (!isGroup(node)) return undefined;
    const next: FilterNode | undefined = node.children[i];
    if (!next) return undefined;
    node = next;
  }
  return node;
}

/** Returns a copy of `root` with the node at `path` replaced by `fn(node)`. An unknown path returns `root` unchanged. */
export function updateNode(root: FilterGroup, path: NodePath, fn: (n: FilterNode) => FilterNode): FilterGroup {
  if (path.length === 0) {
    const next = fn(root);
    return isGroup(next) ? next : root;
  }
  const [head, ...rest] = path as [number, ...number[]];
  const target = root.children[head];
  if (!target) return root;
  const replaced = rest.length === 0 ? fn(target) : isGroup(target) ? updateNode(target, rest, fn) : target;
  if (replaced === target) return root;
  return { ...root, children: root.children.map((c, i) => (i === head ? replaced : c)) };
}

export function removeNode(root: FilterGroup, path: NodePath): FilterGroup {
  if (path.length === 0) return root;
  const parentPath = path.slice(0, -1);
  const index = path[path.length - 1]!;
  return updateNode(root, parentPath, (n) => (isGroup(n) ? { ...n, children: n.children.filter((_, i) => i !== index) } : n));
}

export function addChild(root: FilterGroup, groupPath: NodePath, child: FilterNode): FilterGroup {
  return updateNode(root, groupPath, (n) => (isGroup(n) ? { ...n, children: [...n.children, child] } : n));
}

export function setGroupOp(root: FilterGroup, groupPath: NodePath, op: "and" | "or"): FilterGroup {
  return updateNode(root, groupPath, (n) => (isGroup(n) ? { ...n, op } : n));
}

/** A group may only be added where it would still be within MAX_FILTER_DEPTH (root = depth 1). */
export function canAddGroupAt(groupPath: NodePath): boolean {
  return groupPath.length + 1 < MAX_FILTER_DEPTH;
}

export function newGroup(op: "and" | "or" = "and"): FilterGroup {
  return { kind: "group", op, children: [] };
}

/** A fresh rule for a property, using the first operator that fits its type. */
export function newCondition(propertyId: string, type: PropertyType | VirtualPropertyId): FilterCondition {
  return { kind: "condition", propertyId, operator: operatorsFor(type)[0]! };
}

/** Points a rule at another property: keeps the operator when it still fits, drops the value. */
export function retargetCondition(c: FilterCondition, propertyId: string, type: PropertyType | VirtualPropertyId): FilterCondition {
  const ops = operatorsFor(type);
  const operator = ops.includes(c.operator) ? c.operator : ops[0]!;
  return { kind: "condition", propertyId, operator };
}

export function withOperator(c: FilterCondition, operator: FilterOperator): FilterCondition {
  return { kind: "condition", propertyId: c.propertyId, operator };
}

export function withValue(c: FilterCondition, value: FilterCondition["value"]): FilterCondition {
  const next: FilterCondition = { kind: "condition", propertyId: c.propertyId, operator: c.operator };
  if (value !== undefined) next.value = value;
  return next;
}

/** Operators without an operand count as complete; the rest need a non-empty operand. Matches what the query compiler applies. */
export function isConditionComplete(c: FilterCondition): boolean {
  if (["is_empty", "is_not_empty", "is_checked", "is_not_checked"].includes(c.operator)) return true;
  const v = c.value;
  if (v === undefined || v === null || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/** Complete rules anywhere in the tree. */
export function countActiveConditions(group: FilterGroup): number {
  let n = 0;
  for (const c of group.children) n += isGroup(c) ? countActiveConditions(c) : isConditionComplete(c) ? 1 : 0;
  return n;
}

// ---------------------------------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------------------------------

/** Moves `activeId` to where `overId` is (it lands on the far side of the target when moving down, like the docs tree). */
export function reorderIds(ids: string[], activeId: string, overId: string): string[] {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return ids;
  const next = ids.filter((id) => id !== activeId);
  next.splice(to, 0, activeId);
  return next;
}

/** What to tell the server for a drag: place after the target when moving down, before it when moving up. */
export function moveTarget(ids: string[], activeId: string, overId: string): { beforeId?: string; afterId?: string } | null {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  return from < to ? { afterId: overId } : { beforeId: overId };
}

export function addSort(config: DatabaseViewConfig, propertyId: string): DatabaseViewConfig {
  if (config.sorts.some((s) => s.propertyId === propertyId)) return config;
  return { ...config, sorts: [...config.sorts, { propertyId, direction: "asc" }] };
}

export function moveSort(config: DatabaseViewConfig, activeId: string, overId: string): DatabaseViewConfig {
  const ids = reorderIds(
    config.sorts.map((s) => s.propertyId),
    activeId,
    overId,
  );
  return { ...config, sorts: ids.map((id) => config.sorts.find((s) => s.propertyId === id)!) };
}

/** Shows or hides a column. Title can't be hidden. A shown column goes last. */
export function toggleVisible(config: DatabaseViewConfig, propertyId: string): DatabaseViewConfig {
  if (propertyId === "title") return config;
  const visible = config.visibleProperties.includes(propertyId)
    ? config.visibleProperties.filter((id) => id !== propertyId)
    : [...config.visibleProperties, propertyId];
  return { ...config, visibleProperties: visible };
}

/** Reorders visible columns; "title" stays first. */
export function moveVisible(config: DatabaseViewConfig, activeId: string, overId: string): DatabaseViewConfig {
  if (activeId === "title" || overId === "title") return config;
  return { ...config, visibleProperties: reorderIds(config.visibleProperties, activeId, overId) };
}

export function setColumnWidth(config: DatabaseViewConfig, propertyId: string, width: number): DatabaseViewConfig {
  return { ...config, columnWidths: { ...config.columnWidths, [propertyId]: Math.min(800, Math.max(60, Math.round(width))) } };
}

// ---------------------------------------------------------------------------------------------------
// Board grouping
// ---------------------------------------------------------------------------------------------------

export const NO_VALUE_COLUMN = "__none__";

export interface BoardColumn {
  /** NO_VALUE_COLUMN or an option id / user id. */
  key: string;
  rows: DbRow[];
}

/** The board column of a row: the select option id, the first person, or null. Unknown ids count as no value. */
export function groupValueOf(row: DbRow, propertyId: string, type: "select" | "person", knownValues: Set<string>): string | null {
  return groupValuesOf(row, propertyId, type, knownValues)[0] ?? null;
}

/** Every board column a row belongs to: its select option, or each of its people (a person property holds several). Unknown ids are skipped. */
export function groupValuesOf(row: DbRow, propertyId: string, type: "select" | "person", knownValues: Set<string>): string[] {
  const v = row.values[propertyId];
  const all = type === "select" ? (typeof v === "string" ? [v] : []) : Array.isArray(v) ? v : [];
  return [...new Set(all.filter((x): x is string => typeof x === "string" && knownValues.has(x)))];
}

/**
 * "No value" first (hidden only when empty and `hideEmptyGroups`), then one column per option/person in order. A row
 * with several people appears in every one of their columns (like Notion), so the counts add up to more than the rows.
 */
export function groupRows(
  rows: DbRow[],
  propertyId: string,
  type: "select" | "person",
  columnValues: string[],
  hideEmptyGroups: boolean,
): BoardColumn[] {
  const known = new Set(columnValues);
  const buckets = new Map<string, DbRow[]>(columnValues.map((v) => [v, []]));
  const none: DbRow[] = [];
  for (const row of rows) {
    const keys = groupValuesOf(row, propertyId, type, known);
    if (keys.length === 0) none.push(row);
    else for (const k of keys) buckets.get(k)!.push(row);
  }
  const columns: BoardColumn[] = [];
  if (none.length > 0 || !hideEmptyGroups) columns.push({ key: NO_VALUE_COLUMN, rows: none });
  for (const v of columnValues) {
    const list = buckets.get(v)!;
    if (list.length === 0 && hideEmptyGroups) continue;
    columns.push({ key: v, rows: list });
  }
  return columns;
}

/** The row value that puts a row in `columnKey`. `null` clears it (the "No value" column). */
export function columnRowValue(type: "select" | "person", columnKey: string): RowValue | null {
  if (columnKey === NO_VALUE_COLUMN) return null;
  return type === "select" ? columnKey : [columnKey];
}

/**
 * The value a row gets when its card is dragged from column `fromKey` to `toKey`. Select: the target option. Person:
 * `fromKey` is replaced by `toKey` and the other people stay (no duplicate when the target is already there); null
 * clears the property.
 */
export function moveBetweenColumns(row: DbRow, propertyId: string, type: "select" | "person", fromKey: string, toKey: string): RowValue | null {
  if (type === "select") return columnRowValue("select", toKey);
  const current = row.values[propertyId];
  const people = (Array.isArray(current) ? current : []).filter((x): x is string => typeof x === "string");
  const next = people.filter((id) => id !== fromKey);
  if (toKey !== NO_VALUE_COLUMN && !next.includes(toKey)) next.push(toKey);
  return next.length > 0 ? next : null;
}

// ---------------------------------------------------------------------------------------------------
// Optimistic row changes
// ---------------------------------------------------------------------------------------------------

export type RowChange =
  | { kind: "values"; rowId: string; values: Record<string, RowValue | null> }
  | { kind: "create"; databasePageId: string; row: DbRow }
  | { kind: "move"; rowId: string; beforeId?: string; afterId?: string };

/**
 * Draws unconfirmed changes on top of loaded rows. Applying a change to data that already contains it is harmless:
 * a reload can pick it up before its own request has answered.
 */
export function applyRowChanges(rows: DbRow[], total: number, changes: RowChange[], databasePageId: string): { rows: DbRow[]; total: number } {
  let list = rows;
  let count = total;
  for (const change of changes) {
    if (change.kind === "values") {
      list = list.map((r) => {
        if (r.pageId !== change.rowId) return r;
        const values = { ...r.values };
        let title = r.title;
        for (const [key, value] of Object.entries(change.values)) {
          if (key === "title") {
            if (typeof value === "string") title = value;
          } else if (value === null || value === false) delete values[key];
          else values[key] = value;
        }
        return { ...r, title, values, updatedAt: new Date() };
      });
    } else if (change.kind === "create") {
      if (change.databasePageId !== databasePageId) continue;
      const at = list.findIndex((r) => r.pageId === change.row.pageId);
      if (at >= 0) {
        // The reload has it already; keep its (server) copy.
        continue;
      }
      list = [...list, change.row];
      count += 1;
    } else {
      const from = list.findIndex((r) => r.pageId === change.rowId);
      const neighbourId = change.afterId ?? change.beforeId;
      if (from < 0 || !neighbourId) continue;
      const moved = list[from]!;
      const rest = list.filter((r) => r.pageId !== change.rowId);
      const at = rest.findIndex((r) => r.pageId === neighbourId);
      if (at < 0) continue;
      rest.splice(change.afterId ? at + 1 : at, 0, moved);
      list = rest;
    }
  }
  return { rows: list, total: count };
}

// ---------------------------------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------------------------------

export function nextOptionColor(count: number): SelectOptionColor {
  return SELECT_OPTION_COLORS[count % SELECT_OPTION_COLORS.length]!;
}

/** Parses what a number cell holds: null = cleared, undefined = not a number. */
export function parseNumberInput(raw: string): number | null | undefined {
  const s = raw.trim().replace(",", ".");
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function formatNumber(n: number, options: { format?: "number" | "percent" | "currency"; currency?: string }, locale: string): string {
  if (options.format === "percent") return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(n)}%`;
  if (options.format === "currency") {
    try {
      return new Intl.NumberFormat(locale, { style: "currency", currency: options.currency || "USD" }).format(n);
    } catch {
      return String(n);
    }
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(n);
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local YYYY-MM-DD; what the filters' "today" means. */
export function localToday(now = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** A stored date value as the text an <input type="date"> / "datetime-local"> holds. */
export function dateToInput(value: string | null | undefined, includeTime: boolean): string {
  if (!value) return "";
  if (!includeTime) return value.slice(0, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** The inverse of dateToInput: a day stays a day, a local moment becomes an ISO timestamp. Null for incomplete input. */
export function inputToDate(text: string, includeTime: boolean): string | null {
  if (!text) return null;
  if (!includeTime) return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export type DateRowValue = { start: string; end?: string | null };

export function isDateRowValue(v: unknown): v is DateRowValue {
  return !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as { start?: unknown }).start === "string";
}

function formatOneDate(value: string, includeTime: boolean, locale: string): string {
  if (!includeTime) {
    const d = new Date(`${value.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return value;
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(d);
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(d);
}

export function formatDateValue(v: DateRowValue, includeTime: boolean, locale: string): string {
  const start = formatOneDate(v.start, includeTime, locale);
  return v.end ? `${start} → ${formatOneDate(v.end, includeTime, locale)}` : start;
}

/** Date / time of a page column (created, edited): always a moment. */
export function formatMoment(value: Date | string, locale: string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(d);
}

/** Only http(s), mailto and tel links are rendered as anchors. */
export function safeHref(url: string): string | null {
  const s = url.trim();
  if (/^(https?:\/\/|mailto:|tel:)/i.test(s)) return s;
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s)) return `https://${s}`;
  return null;
}
