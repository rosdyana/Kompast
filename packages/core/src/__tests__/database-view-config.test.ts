import { describe, expect, it } from "vitest";
import {
  DEFAULT_DATABASE_VIEW_CONFIG,
  isConfigEqual,
  normalizeDatabaseViewConfig,
  operatorsFor,
  remapConfigPropertyIds,
  resolveDateFilterValue,
  type DatabaseViewConfig,
} from "../database-view-config";

const props = [
  { id: "p_status", type: "select" as const },
  { id: "p_num", type: "number" as const },
  { id: "p_date", type: "date" as const },
  { id: "p_people", type: "person" as const },
];

describe("normalizeDatabaseViewConfig", () => {
  it("returns the default shape for garbage", () => {
    expect(normalizeDatabaseViewConfig(null, props)).toEqual({ filter: { kind: "group", op: "and", children: [] }, sorts: [], visibleProperties: ["title"] });
    expect(normalizeDatabaseViewConfig("x", props).filter.children).toEqual([]);
  });

  it("drops unknown properties, invalid operators for the type, and malformed conditions", () => {
    const cfg = normalizeDatabaseViewConfig(
      {
        filter: {
          kind: "group",
          op: "or",
          children: [
            { kind: "condition", propertyId: "gone", operator: "is", value: "x" },
            { kind: "condition", propertyId: "p_num", operator: "contains", value: "x" }, // text op on a number
            { kind: "condition", propertyId: "p_num", operator: "gt", value: "5" }, // numeric string coerced
            { kind: "condition", propertyId: "title", operator: "contains", value: "abc" },
            { kind: "condition", propertyId: "p_status", operator: "is_empty", value: "ignored" },
            "nonsense",
            { kind: "condition", operator: "is" },
          ],
        },
        sorts: [
          { propertyId: "p_num", direction: "desc" },
          { propertyId: "p_num", direction: "asc" }, // duplicate
          { propertyId: "gone", direction: "asc" },
        ],
        visibleProperties: ["p_num", "gone", "title", "created_time", "p_num"],
      },
      props,
    );
    expect(cfg.filter.op).toBe("or");
    expect(cfg.filter.children).toEqual([
      { kind: "condition", propertyId: "p_num", operator: "gt", value: 5 },
      { kind: "condition", propertyId: "title", operator: "contains", value: "abc" },
      { kind: "condition", propertyId: "p_status", operator: "is_empty" },
    ]);
    expect(cfg.sorts).toEqual([{ propertyId: "p_num", direction: "desc" }]);
    expect(cfg.visibleProperties).toEqual(["title", "p_num", "created_time"]);
  });

  it("limits group nesting to depth 2 (root -> group of conditions)", () => {
    const cond = { kind: "condition", propertyId: "title", operator: "contains", value: "a" };
    const cfg = normalizeDatabaseViewConfig(
      { filter: { kind: "group", op: "and", children: [cond, { kind: "group", op: "or", children: [cond, { kind: "group", op: "and", children: [cond] }, cond] }] } },
      props,
    );
    const nested = cfg.filter.children[1];
    expect(nested?.kind).toBe("group");
    if (nested?.kind === "group") {
      expect(nested.children).toHaveLength(2);
      expect(nested.children.every((c) => c.kind === "condition")).toBe(true);
    }
  });

  it("validates date operands and groupBy", () => {
    const cfg = normalizeDatabaseViewConfig(
      {
        filter: {
          kind: "group",
          op: "and",
          children: [
            { kind: "condition", propertyId: "p_date", operator: "date_is", value: { date: "2026-02-30" } }, // not a real day
            { kind: "condition", propertyId: "p_date", operator: "date_between", value: { start: "2026-01-01", end: "2026-01-31" } },
            { kind: "condition", propertyId: "p_date", operator: "date_is", value: { relative: "this_week" } },
          ],
        },
        groupByPropertyId: "p_num", // not select/person
      },
      props,
    );
    expect(cfg.filter.children).toEqual([
      { kind: "condition", propertyId: "p_date", operator: "date_is" },
      { kind: "condition", propertyId: "p_date", operator: "date_between", value: { start: "2026-01-01", end: "2026-01-31" } },
      { kind: "condition", propertyId: "p_date", operator: "date_is", value: { relative: "this_week" } },
    ]);
    expect(cfg.groupByPropertyId).toBeUndefined();
    expect(normalizeDatabaseViewConfig({ groupByPropertyId: "p_status" }, props).groupByPropertyId).toBe("p_status");
  });

  it("operatorsFor matches the spec per type", () => {
    expect(operatorsFor("checkbox")).toEqual(["is_checked", "is_not_checked"]);
    expect(operatorsFor("select")).toContain("is");
    expect(operatorsFor("multi_select")).not.toContain("is");
    expect(operatorsFor("created_time")).not.toContain("is_empty");
  });
});

describe("resolveDateFilterValue", () => {
  const today = "2026-12-18"; // a Friday
  it("resolves relative presets with weeks starting Monday", () => {
    expect(resolveDateFilterValue({ relative: "today" }, today)).toEqual({ start: today, end: today });
    expect(resolveDateFilterValue({ relative: "this_week" }, today)).toEqual({ start: "2026-12-14", end: "2026-12-20" });
    expect(resolveDateFilterValue({ relative: "last_week" }, today)).toEqual({ start: "2026-12-07", end: "2026-12-13" });
    expect(resolveDateFilterValue({ relative: "next_week" }, today)).toEqual({ start: "2026-12-21", end: "2026-12-27" });
    expect(resolveDateFilterValue({ relative: "this_month" }, today)).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect(resolveDateFilterValue({ relative: "next_month" }, today)).toEqual({ start: "2027-01-01", end: "2027-01-31" });
    expect(resolveDateFilterValue({ relative: "last_month" }, "2027-03-10")).toEqual({ start: "2027-02-01", end: "2027-02-28" });
    expect(resolveDateFilterValue({ relative: "past_7_days" }, today)).toEqual({ start: "2026-12-11", end: today });
    expect(resolveDateFilterValue({ relative: "next_30_days" }, today)).toEqual({ start: today, end: "2027-01-17" });
  });
  it("handles a Sunday as the end of its week", () => {
    expect(resolveDateFilterValue({ relative: "this_week" }, "2026-12-20")).toEqual({ start: "2026-12-14", end: "2026-12-20" });
  });
  it("orders reversed ranges and rejects junk", () => {
    expect(resolveDateFilterValue({ start: "2026-02-01", end: "2026-01-01" }, today)).toEqual({ start: "2026-01-01", end: "2026-02-01" });
    expect(resolveDateFilterValue({ date: "nope" }, today)).toBeNull();
    expect(resolveDateFilterValue(null, today)).toBeNull();
  });
});

describe("isConfigEqual / remapConfigPropertyIds", () => {
  it("ignores key order and default optionals", () => {
    const a: DatabaseViewConfig = { ...DEFAULT_DATABASE_VIEW_CONFIG, columnWidths: {}, groupByPropertyId: null, hideEmptyGroups: false };
    expect(isConfigEqual(a, DEFAULT_DATABASE_VIEW_CONFIG)).toBe(true);
    expect(isConfigEqual({ ...a, sorts: [{ propertyId: "title", direction: "asc" }] }, a)).toBe(false);
  });
  it("remaps property ids everywhere and drops unmapped ones", () => {
    const cfg: DatabaseViewConfig = {
      filter: { kind: "group", op: "and", children: [{ kind: "condition", propertyId: "a", operator: "is_empty" }, { kind: "group", op: "or", children: [{ kind: "condition", propertyId: "z", operator: "is_empty" }, { kind: "condition", propertyId: "title", operator: "is_empty" }] }] },
      sorts: [{ propertyId: "a", direction: "asc" }],
      visibleProperties: ["title", "a", "z"],
      columnWidths: { a: 100, z: 90 },
      groupByPropertyId: "a",
    };
    const out = remapConfigPropertyIds(cfg, new Map([["a", "A2"]]));
    expect(out.sorts).toEqual([{ propertyId: "A2", direction: "asc" }]);
    expect(out.visibleProperties).toEqual(["title", "A2"]);
    expect(out.columnWidths).toEqual({ A2: 100 });
    expect(out.groupByPropertyId).toBe("A2");
    expect(JSON.stringify(out.filter)).toContain("A2");
    expect(JSON.stringify(out.filter)).not.toContain('"z"');
    expect(JSON.stringify(out.filter)).toContain('"title"');
  });
});
