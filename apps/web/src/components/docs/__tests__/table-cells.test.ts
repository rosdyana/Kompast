import { describe, expect, it } from "vitest";
import { flattenCell, tableBlockToRows } from "../table-cells";

const text = (t: string, styles = {}) => ({ type: "text", text: t, styles });

describe("flattenCell", () => {
  it("joins styled text, links and chips into plain text", () => {
    const cell = {
      type: "tableCell",
      props: {},
      content: [
        text("Fix "),
        text("login", { bold: true }),
        { type: "link", href: "https://x.test", content: [text(" page")] },
        { type: "mention", props: { pageId: "p1", title: " Spec", icon: "" } },
        { type: "userMention", props: { userId: "u1", name: "Ana" } },
        { type: "issueMention", props: { issueId: "i1", projectKey: "KPT", keySeq: "12" } },
      ],
    };
    expect(flattenCell(cell)).toBe("Fix login page Spec@AnaKPT-12");
  });

  it("accepts the older bare inline-array cell shape and collapses line breaks", () => {
    expect(flattenCell([text("a\nb")])).toBe("a b");
    expect(flattenCell([])).toBe("");
    expect(flattenCell(undefined)).toBe("");
  });
});

describe("tableBlockToRows", () => {
  it("returns header-first rows, padded to the widest row", () => {
    const block = {
      type: "table",
      content: {
        type: "tableContent",
        rows: [
          { cells: [[text("Name")], [text("Qty")]] },
          { cells: [[text("Apple")], [text("3")]] },
          { cells: [[text("Pear")]] },
        ],
      },
    };
    expect(tableBlockToRows(block)).toEqual([
      ["Name", "Qty"],
      ["Apple", "3"],
      ["Pear", ""],
    ]);
  });

  it("is null for non-tables and empty tables", () => {
    expect(tableBlockToRows({ type: "paragraph", content: [] })).toBeNull();
    expect(tableBlockToRows({ type: "table", content: { type: "tableContent", rows: [] } })).toBeNull();
  });
});
