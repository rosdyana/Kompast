import { describe, expect, it } from "vitest";
import { sortIssues } from "../table-view-utils";

const base = { columnId: "todo", rank: "a0", priority: "medium", dueDate: null, storyPoints: null, title: "Issue" };
const issues = [
  { ...base, keySeq: 1, epicId: "e-zeta", labels: ["ui"] },
  { ...base, keySeq: 2, epicId: null, labels: [] },
  { ...base, keySeq: 3, epicId: "e-alpha", labels: ["backend", "api"] },
  { ...base, keySeq: 4, epicId: "e-alpha", labels: ["design"] },
];
const epicTitles = new Map([
  ["e-alpha", "Alpha launch"],
  ["e-zeta", "Zeta cleanup"],
]);

describe("sortIssues: epic and label", () => {
  it("sorts by epic title, ties broken by the next rule, no-epic issues last in both directions", () => {
    const asc = sortIssues(issues, [{ field: "epic", direction: "asc" }, { field: "key", direction: "desc" }], {}, epicTitles);
    expect(asc.map((i) => i.keySeq)).toEqual([4, 3, 1, 2]);
    const desc = sortIssues(issues, [{ field: "epic", direction: "desc" }], {}, epicTitles);
    expect(desc.map((i) => i.keySeq)[0]).toBe(1);
    expect(desc.map((i) => i.keySeq).at(-1)).toBe(2);
  });

  it("sorts by the alphabetically-first label, unlabeled issues last", () => {
    const asc = sortIssues(issues, [{ field: "label", direction: "asc" }], {});
    // #3's labels sort to "api, backend" — ahead of "design" and "ui".
    expect(asc.map((i) => i.keySeq)).toEqual([3, 4, 1, 2]);
    const desc = sortIssues(issues, [{ field: "label", direction: "desc" }], {});
    expect(desc.map((i) => i.keySeq)).toEqual([1, 4, 3, 2]);
  });
});

describe("sortIssues: status", () => {
  const statusRank = new Map([
    ["todo", 0],
    ["doing", 1],
    ["done", 2],
  ]);
  const byStatus = [
    { ...base, keySeq: 1, columnId: "doing" },
    { ...base, keySeq: 2, columnId: "todo" },
    { ...base, keySeq: 3, columnId: "done" },
    { ...base, keySeq: 4, columnId: "todo" },
  ];

  it("sorts ascending by status rank, ties broken by the next rule", () => {
    const asc = sortIssues(byStatus, [{ field: "status", direction: "asc" }, { field: "key", direction: "asc" }], {}, new Map(), statusRank);
    expect(asc.map((i) => i.keySeq)).toEqual([2, 4, 1, 3]);
  });

  it("sorts descending by status rank (reversed)", () => {
    const desc = sortIssues(byStatus, [{ field: "status", direction: "desc" }, { field: "key", direction: "asc" }], {}, new Map(), statusRank);
    expect(desc.map((i) => i.keySeq)).toEqual([3, 1, 2, 4]);
  });

  it("puts a column missing from the rank map last ascending, without NaN from Infinity arithmetic", () => {
    const withUnknown = [...byStatus, { ...base, keySeq: 5, columnId: "gone" }, { ...base, keySeq: 6, columnId: "gone" }];
    const asc = sortIssues(withUnknown, [{ field: "status", direction: "asc" }, { field: "key", direction: "asc" }], {}, new Map(), statusRank);
    expect(asc.map((i) => i.keySeq)).toEqual([2, 4, 1, 3, 5, 6]);
  });
});

describe("sortIssues: title", () => {
  const byTitle = [
    { ...base, keySeq: 1, title: "item 10" },
    { ...base, keySeq: 2, title: "Banana" },
    { ...base, keySeq: 3, title: "Item 2" },
    { ...base, keySeq: 4, title: "apple" },
  ];

  it("sorts A–Z ignoring case, with numbers in natural order", () => {
    const asc = sortIssues(byTitle, [{ field: "title", direction: "asc" }], {});
    expect(asc.map((i) => i.keySeq)).toEqual([4, 2, 3, 1]);
    const desc = sortIssues(byTitle, [{ field: "title", direction: "desc" }], {});
    expect(desc.map((i) => i.keySeq)).toEqual([1, 3, 2, 4]);
  });
});

describe("sortIssues: assignee", () => {
  const names = new Map([
    ["u-zoe", "Zoe"],
    ["u-adi", "adi"],
  ]);
  const byAssignee = [
    { ...base, keySeq: 1, assigneeId: "u-zoe" },
    { ...base, keySeq: 2, assigneeId: null },
    { ...base, keySeq: 3, assigneeId: "u-adi" },
  ];

  it("sorts by display name ignoring case, unassigned last in both directions", () => {
    const asc = sortIssues(byAssignee, [{ field: "assignee", direction: "asc" }], {}, new Map(), new Map(), names);
    expect(asc.map((i) => i.keySeq)).toEqual([3, 1, 2]);
    const desc = sortIssues(byAssignee, [{ field: "assignee", direction: "desc" }], {}, new Map(), new Map(), names);
    expect(desc.map((i) => i.keySeq)).toEqual([1, 3, 2]);
  });
});
