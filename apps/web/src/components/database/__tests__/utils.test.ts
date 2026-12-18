import { describe, expect, it } from "vitest";
import { DEFAULT_DATABASE_VIEW_CONFIG, normalizeDatabaseViewConfig, type FilterCondition, type FilterGroup } from "@kompast/core/database-view-config";
import {
  addChild,
  addSort,
  applyRowChanges,
  canAddGroupAt,
  columnRowValue,
  countActiveConditions,
  dateToInput,
  formatNumber,
  groupRows,
  moveBetweenColumns,
  inputToDate,
  isConditionComplete,
  moveSort,
  moveTarget,
  moveVisible,
  newCondition,
  newGroup,
  NO_VALUE_COLUMN,
  parseNumberInput,
  removeNode,
  reorderIds,
  retargetCondition,
  safeHref,
  setColumnWidth,
  setGroupOp,
  toggleVisible,
  updateNode,
  withOperator,
  withValue,
  type DbRow,
} from "../utils";

const root = (children: FilterGroup["children"] = [], op: "and" | "or" = "and"): FilterGroup => ({ kind: "group", op, children });
const cond = (propertyId: string, operator: FilterCondition["operator"], value?: FilterCondition["value"]): FilterCondition =>
  value === undefined ? { kind: "condition", propertyId, operator } : { kind: "condition", propertyId, operator, value };

const row = (id: string, values: DbRow["values"] = {}, title = id): DbRow => ({
  pageId: id,
  title,
  icon: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  createdBy: null,
  values,
});

describe("filter tree editing", () => {
  it("adds rules and groups, and edits them by path without mutating the input", () => {
    const start = root();
    const a = addChild(start, [], newCondition("title", "title"));
    const b = addChild(a, [], newGroup("or"));
    const c = addChild(b, [1], newCondition("p1", "number"));
    expect(start.children).toHaveLength(0);
    expect(c.children).toHaveLength(2);
    const group = c.children[1] as FilterGroup;
    expect(group.op).toBe("or");
    expect(group.children).toHaveLength(1);
    expect((group.children[0] as FilterCondition).operator).toBe("eq");
  });

  it("changes a group's operator at any level", () => {
    const tree = root([newGroup("and")]);
    expect(setGroupOp(tree, [], "or").op).toBe("or");
    expect((setGroupOp(tree, [0], "or").children[0] as FilterGroup).op).toBe("or");
  });

  it("removes a rule or a whole group, and ignores the root and unknown paths", () => {
    const tree = root([cond("title", "contains", "a"), { kind: "group", op: "and", children: [cond("p", "eq", 1), cond("q", "eq", 2)] }]);
    expect(removeNode(tree, [0]).children).toHaveLength(1);
    expect(removeNode(tree, [1]).children).toHaveLength(1);
    const inner = removeNode(tree, [1, 0]).children[1] as FilterGroup;
    expect(inner.children).toHaveLength(1);
    expect(removeNode(tree, [])).toBe(tree);
    expect(removeNode(tree, [5]).children).toHaveLength(2);
  });

  it("replaces a node and returns the same tree for a path that does not exist", () => {
    const tree = root([cond("title", "contains", "a")]);
    const next = updateNode(tree, [0], () => cond("title", "equals", "b"));
    expect((next.children[0] as FilterCondition).value).toBe("b");
    expect(updateNode(tree, [3], (n) => n)).toBe(tree);
    expect(updateNode(tree, [0, 0], (n) => n)).toBe(tree);
  });

  it("allows one nested level only", () => {
    expect(canAddGroupAt([])).toBe(true);
    expect(canAddGroupAt([0])).toBe(false);
  });

  it("keeps the operator on retarget when it still fits and drops the value", () => {
    const c = cond("title", "contains", "x");
    expect(retargetCondition(c, "other", "text")).toEqual({ kind: "condition", propertyId: "other", operator: "contains" });
    expect(retargetCondition(c, "n", "number")).toEqual({ kind: "condition", propertyId: "n", operator: "eq" });
    expect(retargetCondition(cond("d", "date_before", { date: "2026-01-01" }), "c", "checkbox").operator).toBe("is_checked");
  });

  it("withOperator drops the old operand, withValue(undefined) clears it", () => {
    expect(withOperator(cond("t", "contains", "x"), "is_empty")).toEqual({ kind: "condition", propertyId: "t", operator: "is_empty" });
    expect(withValue(cond("t", "contains", "x"), undefined)).toEqual({ kind: "condition", propertyId: "t", operator: "contains" });
    expect(withValue(cond("t", "contains"), "y").value).toBe("y");
  });

  it("knows when a rule is complete and counts only complete ones, nested too", () => {
    expect(isConditionComplete(cond("t", "contains"))).toBe(false);
    expect(isConditionComplete(cond("t", "contains", ""))).toBe(false);
    expect(isConditionComplete(cond("t", "has_any", []))).toBe(false);
    expect(isConditionComplete(cond("t", "is_empty"))).toBe(true);
    expect(isConditionComplete(cond("c", "is_checked"))).toBe(true);
    expect(isConditionComplete(cond("n", "eq", 0))).toBe(true);
    const tree = root([cond("t", "contains", "a"), cond("t", "contains"), { kind: "group", op: "or", children: [cond("c", "is_checked"), cond("n", "gt")] }]);
    expect(countActiveConditions(tree)).toBe(2);
  });

  it("survives the server normalizer unchanged for a tree the editor builds", () => {
    const tree = addChild(addChild(root(), [], newCondition("title", "title")), [], newGroup());
    const cfg = normalizeDatabaseViewConfig({ ...DEFAULT_DATABASE_VIEW_CONFIG, filter: tree }, []);
    expect(cfg.filter).toEqual(tree);
  });
});

describe("ordering", () => {
  it("reorders ids to where the target is", () => {
    expect(reorderIds(["a", "b", "c", "d"], "a", "c")).toEqual(["b", "c", "a", "d"]);
    expect(reorderIds(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
    expect(reorderIds(["a", "b"], "a", "a")).toEqual(["a", "b"]);
    expect(reorderIds(["a", "b"], "x", "a")).toEqual(["a", "b"]);
  });

  it("tells the server to place after the target when moving down and before when moving up", () => {
    const ids = ["a", "b", "c"];
    expect(moveTarget(ids, "a", "c")).toEqual({ afterId: "c" });
    expect(moveTarget(ids, "c", "a")).toEqual({ beforeId: "a" });
    expect(moveTarget(ids, "b", "b")).toBeNull();
    expect(moveTarget(ids, "z", "a")).toBeNull();
  });

  it("adds a sort once and reorders sorts", () => {
    const base = { ...DEFAULT_DATABASE_VIEW_CONFIG };
    const one = addSort(base, "a");
    expect(addSort(one, "a")).toBe(one);
    const two = addSort(one, "b");
    expect(moveSort(two, "b", "a").sorts.map((s) => s.propertyId)).toEqual(["b", "a"]);
  });

  it("shows, hides and reorders columns; title stays first and can't be hidden", () => {
    const cfg = { ...DEFAULT_DATABASE_VIEW_CONFIG, visibleProperties: ["title", "a", "b", "c"] };
    expect(toggleVisible(cfg, "title")).toBe(cfg);
    expect(toggleVisible(cfg, "b").visibleProperties).toEqual(["title", "a", "c"]);
    expect(toggleVisible(toggleVisible(cfg, "b"), "b").visibleProperties).toEqual(["title", "a", "c", "b"]);
    expect(moveVisible(cfg, "c", "a").visibleProperties).toEqual(["title", "c", "a", "b"]);
    expect(moveVisible(cfg, "a", "title")).toBe(cfg);
  });

  it("clamps column widths", () => {
    expect(setColumnWidth(DEFAULT_DATABASE_VIEW_CONFIG, "a", 10).columnWidths).toEqual({ a: 60 });
    expect(setColumnWidth(DEFAULT_DATABASE_VIEW_CONFIG, "a", 5000).columnWidths).toEqual({ a: 800 });
    expect(setColumnWidth({ ...DEFAULT_DATABASE_VIEW_CONFIG, columnWidths: { x: 100 } }, "a", 200.4).columnWidths).toEqual({ x: 100, a: 200 });
  });
});

describe("board grouping", () => {
  const rows = [row("r1", { s: "todo" }), row("r2", { s: "done" }), row("r3", {}), row("r4", { s: "gone" }), row("r5", { s: "todo" })];

  it("puts rows in the column of their option, unknown and missing values in No value", () => {
    const cols = groupRows(rows, "s", "select", ["todo", "doing", "done"], false);
    expect(cols.map((c) => c.key)).toEqual([NO_VALUE_COLUMN, "todo", "doing", "done"]);
    expect(cols[0]!.rows.map((r) => r.pageId)).toEqual(["r3", "r4"]);
    expect(cols[1]!.rows.map((r) => r.pageId)).toEqual(["r1", "r5"]);
    expect(cols[2]!.rows).toEqual([]);
  });

  it("hides empty groups, including an empty No value, on request", () => {
    const cols = groupRows([row("r1", { s: "todo" })], "s", "select", ["todo", "doing"], true);
    expect(cols.map((c) => c.key)).toEqual(["todo"]);
    expect(groupRows([row("r1", { s: "todo" })], "s", "select", ["todo"], false).map((c) => c.key)).toEqual([NO_VALUE_COLUMN, "todo"]);
  });

  it("puts a row with several people in every one of their columns", () => {
    const cols = groupRows([row("r1", { p: ["u2", "u1"] }), row("r2", { p: [] }), row("r3", { p: ["u1", "ghost"] })], "p", "person", ["u1", "u2"], false);
    expect(cols.find((c) => c.key === "u2")!.rows.map((r) => r.pageId)).toEqual(["r1"]);
    expect(cols.find((c) => c.key === "u1")!.rows.map((r) => r.pageId)).toEqual(["r1", "r3"]);
    expect(cols[0]!.rows.map((r) => r.pageId)).toEqual(["r2"]);
    expect(groupRows([row("r4", { p: ["ghost"] })], "p", "person", ["u1"], false)[0]!.rows.map((r) => r.pageId)).toEqual(["r4"]);
  });

  it("replaces only the source column's person when a card moves", () => {
    const r = row("r1", { p: ["u1", "u2"] });
    expect(moveBetweenColumns(r, "p", "person", "u1", "u3")).toEqual(["u2", "u3"]);
    expect(moveBetweenColumns(r, "p", "person", "u1", "u2")).toEqual(["u2"]); // already there: no duplicate
    expect(moveBetweenColumns(r, "p", "person", "u1", NO_VALUE_COLUMN)).toEqual(["u2"]);
    expect(moveBetweenColumns(row("r2", { p: ["u1"] }), "p", "person", "u1", NO_VALUE_COLUMN)).toBeNull();
    expect(moveBetweenColumns(row("r3", {}), "p", "person", NO_VALUE_COLUMN, "u1")).toEqual(["u1"]);
    expect(moveBetweenColumns(row("r4", { s: "a" }), "s", "select", "a", "b")).toBe("b");
  });

  it("builds the value a drop sets", () => {
    expect(columnRowValue("select", "todo")).toBe("todo");
    expect(columnRowValue("person", "u1")).toEqual(["u1"]);
    expect(columnRowValue("select", NO_VALUE_COLUMN)).toBeNull();
  });
});

describe("applyRowChanges", () => {
  const rows = [row("a", { x: "1" }, "A"), row("b", {}, "B"), row("c", {}, "C")];

  it("sets, clears and renames", () => {
    const out = applyRowChanges(
      rows,
      3,
      [
        { kind: "values", rowId: "a", values: { x: null, y: 5, title: "Alpha" } },
        { kind: "values", rowId: "b", values: { done: false } },
      ],
      "db",
    );
    expect(out.rows[0]!.values).toEqual({ y: 5 });
    expect(out.rows[0]!.title).toBe("Alpha");
    expect(out.rows[1]!.values).toEqual({});
    expect(rows[0]!.values).toEqual({ x: "1" });
  });

  it("is harmless to apply twice", () => {
    const change = { kind: "values" as const, rowId: "a", values: { y: 5 } };
    const once = applyRowChanges(rows, 3, [change], "db");
    const twice = applyRowChanges(once.rows, once.total, [change], "db");
    expect(twice.rows[0]!.values).toEqual(once.rows[0]!.values);
  });

  it("adds a created row once, only for its own database, and counts it", () => {
    const created = row("n", {}, "New");
    const out = applyRowChanges(rows, 3, [{ kind: "create", databasePageId: "db", row: created }], "db");
    expect(out.rows.map((r) => r.pageId)).toEqual(["a", "b", "c", "n"]);
    expect(out.total).toBe(4);
    const again = applyRowChanges(out.rows, out.total, [{ kind: "create", databasePageId: "db", row: created }], "db");
    expect(again.rows).toHaveLength(4);
    expect(again.total).toBe(4);
    expect(applyRowChanges(rows, 3, [{ kind: "create", databasePageId: "other", row: created }], "db").rows).toHaveLength(3);
  });

  it("moves a row next to its neighbour", () => {
    expect(applyRowChanges(rows, 3, [{ kind: "move", rowId: "a", afterId: "c" }], "db").rows.map((r) => r.pageId)).toEqual(["b", "c", "a"]);
    expect(applyRowChanges(rows, 3, [{ kind: "move", rowId: "c", beforeId: "a" }], "db").rows.map((r) => r.pageId)).toEqual(["c", "a", "b"]);
    expect(applyRowChanges(rows, 3, [{ kind: "move", rowId: "c", beforeId: "zzz" }], "db").rows.map((r) => r.pageId)).toEqual(["a", "b", "c"]);
  });
});

describe("value helpers", () => {
  it("parses number input", () => {
    expect(parseNumberInput("")).toBeNull();
    expect(parseNumberInput(" 12.5 ")).toBe(12.5);
    expect(parseNumberInput("3,5")).toBe(3.5);
    expect(parseNumberInput("abc")).toBeUndefined();
  });

  it("formats numbers", () => {
    expect(formatNumber(1234.5, {}, "en-US")).toBe("1,234.5");
    expect(formatNumber(12, { format: "percent" }, "en-US")).toBe("12%");
    expect(formatNumber(10, { format: "currency", currency: "USD" }, "en-US")).toBe("$10.00");
    expect(formatNumber(10, { format: "currency", currency: "??" }, "en-US")).toBe("10");
  });

  it("round-trips a day and a moment through the date inputs", () => {
    expect(dateToInput("2026-12-17", false)).toBe("2026-12-17");
    expect(dateToInput("2026-12-17T00:00:00.000Z", false)).toBe("2026-12-17");
    expect(inputToDate("2026-12-17", false)).toBe("2026-12-17");
    expect(inputToDate("", false)).toBeNull();
    expect(inputToDate("17/12/2026", false)).toBeNull();
    const iso = inputToDate("2026-12-17T09:30", true)!;
    expect(dateToInput(iso, true)).toBe("2026-12-17T09:30");
    expect(inputToDate("nope", true)).toBeNull();
  });

  it("only links safe URLs", () => {
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHref("example.com")).toBe("https://example.com");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
  });
});
