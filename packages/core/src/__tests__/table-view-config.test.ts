import { describe, expect, it } from "vitest";
import { DEFAULT_TABLE_VIEW_CONFIG, normalizeTableViewConfig, resolveStatusOrder } from "../table-view-config";

describe("resolveStatusOrder", () => {
  it("returns the board column order when no status order is saved", () => {
    expect(resolveStatusOrder(["c1", "c2", "c3"], [])).toEqual(["c1", "c2", "c3"]);
  });

  it("uses the saved order for columns that still exist", () => {
    expect(resolveStatusOrder(["c1", "c2", "c3"], ["c3", "c1", "c2"])).toEqual(["c3", "c1", "c2"]);
  });

  it("drops stale ids (deleted columns) from the saved order", () => {
    expect(resolveStatusOrder(["c1", "c2"], ["gone", "c2", "also-gone", "c1"])).toEqual(["c2", "c1"]);
  });

  it("appends columns missing from the saved order, in their board order", () => {
    expect(resolveStatusOrder(["c1", "c2", "c3", "c4"], ["c3"])).toEqual(["c3", "c1", "c2", "c4"]);
  });

  it("dedupes repeated ids, keeping the first occurrence", () => {
    expect(resolveStatusOrder(["c1", "c2", "c3"], ["c2", "c2", "c1", "c2"])).toEqual(["c2", "c1", "c3"]);
  });
});

describe("normalizeTableViewConfig statusOrder", () => {
  it("carries statusOrder through the current shape", () => {
    expect(
      normalizeTableViewConfig({
        groupBy: "column",
        swimlaneBy: "none",
        sort: [{ field: "status", direction: "desc" }],
        filters: [],
        statusOrder: ["c2", "c1"],
      }),
    ).toEqual({
      groupBy: "column",
      swimlaneBy: "none",
      sort: [{ field: "status", direction: "desc" }],
      filters: [],
      statusOrder: ["c2", "c1"],
    });
  });

  it("carries statusOrder through the legacy {sortBy, sortDir} shape", () => {
    expect(normalizeTableViewConfig({ groupBy: "column", sortBy: "priority", sortDir: "desc", statusOrder: ["c2"] })).toEqual({
      groupBy: "column",
      swimlaneBy: "none",
      sort: [{ field: "priority", direction: "desc" }],
      filters: [],
      statusOrder: ["c2"],
    });
  });

  it("carries statusOrder through the default branch", () => {
    expect(normalizeTableViewConfig({ statusOrder: ["c2"] })).toEqual({
      ...DEFAULT_TABLE_VIEW_CONFIG,
      statusOrder: ["c2"],
    });
  });

  it("defaults statusOrder to [] when missing or malformed", () => {
    expect(normalizeTableViewConfig({}).statusOrder).toEqual([]);
    expect(normalizeTableViewConfig({ statusOrder: "c1" }).statusOrder).toEqual([]);
    expect(normalizeTableViewConfig({ statusOrder: ["c1", 7, null, "c2"] }).statusOrder).toEqual(["c1", "c2"]);
  });
});
