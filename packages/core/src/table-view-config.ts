/**
 * The TableViewConfig shape + its pure normalizer — deliberately dependency-
 * free (no @kompast/db import) so client components (TableView.tsx,
 * KompastViewBlock.tsx) can import this exact module (via the
 * "@kompast/core/table-view-config" subpath export) without pulling
 * @kompast/db's Node-only `postgres` client into the browser bundle, the
 * same way @kompast/core/ids and @kompast/core/collab-token already do for
 * their own callers. saved-view.ts re-exports everything here for
 * server-side callers going through the main "@kompast/core" barrel.
 */

/** "manual" sorts by the table's own drag-and-drop rank (issue.rank, or sprint_issue.rank in the Sprint Review context) rather than any issue field. */
export type SortField = "manual" | "priority" | "dueDate" | "points" | "key" | "epic" | "label" | "status" | "title" | "assignee";

export interface SortRule {
  field: SortField;
  direction: "asc" | "desc";
}

export type FilterField = "column" | "assignee" | "priority" | "type" | "points" | "dueDate" | "title";

export type FilterOperator =
  | "is"
  | "isNot"
  | "isAnyOf"
  | "contains"
  | "doesNotContain"
  | "isEmpty"
  | "isNotEmpty"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "before"
  | "after";

export interface FilterCondition {
  id: string;
  field: FilterField;
  operator: FilterOperator;
  /** string | string[] | number | null depending on field+operator — the UI (FilterBuilder) and evaluator (table-filters.ts) agree on the shape per field. */
  value: unknown;
}

export interface TableViewConfig {
  groupBy: "column" | "assignee" | "none";
  /**
   * Kanban-board-only swimlane grouping — independent of `groupBy` (which
   * only affects the Sprint Hub's flat table) so switching one never
   * silently changes the other's rendering, even though both views share
   * this one saved_view.config blob.
   */
  swimlaneBy: "none" | "assignee";
  /** Ordered by priority — the first rule is the primary sort, later rules break ties. */
  sort: SortRule[];
  /** ANDed together — every condition must match for a row to show. No OR/grouping (deliberately out of scope). */
  filters: FilterCondition[];
  /**
   * User-chosen order of board columns (board_column ids) used by the table's
   * "status" sort and status grouping. Shared by everyone viewing the board
   * (it lives on the board's table saved_view). Empty = the board's own column
   * order. Stale ids are dropped and new columns appended by resolveStatusOrder.
   * Kanban keeps using board_column.order.
   */
  statusOrder: string[];
}

export const DEFAULT_TABLE_VIEW_CONFIG: TableViewConfig = {
  groupBy: "column",
  swimlaneBy: "none",
  sort: [{ field: "manual", direction: "asc" }],
  filters: [],
  statusOrder: [],
};

/** The shape every saved_view.config row had before multi-sort/filters shipped. */
interface LegacyTableViewConfig {
  groupBy: "column" | "assignee" | "none";
  sortBy: "rank" | "priority" | "dueDate" | "points" | "key";
  sortDir: "asc" | "desc";
}

/**
 * Upgrades whatever shape is actually stored in saved_view.config (jsonb,
 * unvalidated at rest) into the current TableViewConfig shape. No
 * destructive migration was run against existing rows — a saved_view
 * written before this shipped keeps its old {sortBy, sortDir} shape until
 * it's next saved through updateSavedViewConfig, so every reader must go
 * through this rather than casting the jsonb value directly.
 */
export function normalizeTableViewConfig(raw: unknown): TableViewConfig {
  const config = (raw ?? {}) as Partial<TableViewConfig> & Partial<LegacyTableViewConfig>;
  const groupBy = config.groupBy ?? DEFAULT_TABLE_VIEW_CONFIG.groupBy;
  const swimlaneBy = config.swimlaneBy ?? DEFAULT_TABLE_VIEW_CONFIG.swimlaneBy;
  const filters = Array.isArray(config.filters) ? (config.filters as FilterCondition[]) : [];
  const statusOrder = Array.isArray(config.statusOrder) ? config.statusOrder.filter((id): id is string => typeof id === "string") : [];

  if (Array.isArray(config.sort) && config.sort.length > 0) {
    return { groupBy, swimlaneBy, sort: config.sort, filters, statusOrder };
  }
  if (config.sortBy) {
    const field: SortField = config.sortBy === "rank" ? "manual" : config.sortBy;
    return { groupBy, swimlaneBy, sort: [{ field, direction: config.sortDir ?? "asc" }], filters, statusOrder };
  }
  return { groupBy, swimlaneBy, sort: DEFAULT_TABLE_VIEW_CONFIG.sort, filters, statusOrder };
}

/**
 * The effective status (board column) order for a table view: ids from the
 * saved `statusOrder` that still exist on the board (in saved order, deduped),
 * followed by any columns not yet in it, in the board's own column order.
 */
export function resolveStatusOrder(columnIds: string[], statusOrder: string[]): string[] {
  const existing = new Set(columnIds);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of statusOrder) {
    if (existing.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  for (const id of columnIds) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}
