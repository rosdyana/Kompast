import { describe, expect, it, vi } from "vitest";
import { rankBetween } from "@kompast/core/rank";
import {
  applyIssueChangesToBoard,
  applyIssueChangesToDetail,
  applyIssueChangesToSprintRanks,
  cardDropNeighbours,
  cardDropPlacement,
  columnEdgeNeighbours,
  saveIssueChanges,
  type BoardShape,
  type IssueChange,
} from "../optimistic-issues";

interface Card {
  id: string;
  keySeq: number;
  rank: string;
  statusId: string;
  statusEnteredAt: Date;
  assigneeId: string | null;
  title: string;
  epicId: string | null;
  labels: string[];
  customFields: Record<string, unknown>;
}
interface Board extends BoardShape {
  columns: { id: string; statusIds: string[]; issues: Card[] }[];
  tableView: { id: string; config: unknown };
  users: { id: string; name: string }[];
  orgMembers: { userId: string; name: string }[];
}

const OLD = new Date("2024-01-01T00:00:00Z");
const NOW = new Date("2025-06-01T12:00:00Z");
const card = (id: string, rank: string, statusId: string, extra: Partial<Card> = {}): Card => ({
  id, keySeq: id.charCodeAt(0), rank, statusId, statusEnteredAt: OLD, assigneeId: null, title: id, epicId: null, labels: [], customFields: {}, ...extra,
});

// To Do has s1 and s1b; Doing has s2; Done has s3.
function board(): Board {
  return {
    columns: [
      { id: "todo", statusIds: ["s1", "s1b"], issues: [card("a", "a0", "s1"), card("b", "a1", "s1"), card("c", "a2", "s1b")] },
      { id: "doing", statusIds: ["s2"], issues: [card("d", "a3", "s2"), card("e", "a4", "s2")] },
      { id: "done", statusIds: ["s3"], issues: [] },
    ],
    tableView: { id: "v1", config: { groupBy: "column" } },
    users: [{ id: "u1", name: "Ann" }],
    orgMembers: [{ userId: "u1", name: "Ann" }, { userId: "u2", name: "Bob" }],
  };
}
const ids = (b: Board, col: string) => b.columns.find((c) => c.id === col)!.issues.map((i) => i.id);
const find = (b: Board, id: string) => b.columns.flatMap((c) => c.issues).find((i) => i.id === id)!;
const apply = (b: Board, ...changes: IssueChange[]) => applyIssueChangesToBoard(b, changes, NOW);
const move = (issueId: string, toStatusId: string, extra: Partial<Extract<IssueChange, { kind: "move" }>> = {}): IssueChange => ({ kind: "move", issueId, toStatusId, ...extra });

describe("move", () => {
  it("uses the server's rank: rankBetween(predecessor, successor)", () => {
    const out = apply(board(), move("a", "s2", { beforeIssueId: "d", afterIssueId: "e" }));
    expect(find(out, "a").rank).toBe(rankBetween("a3", "a4"));
    expect(ids(out, "doing")).toEqual(["d", "a", "e"]);
  });

  it("lands at the top: successor only", () => {
    const out = apply(board(), move("a", "s2", { afterIssueId: "d" }));
    expect(find(out, "a").rank).toBe(rankBetween(null, "a3"));
    expect(ids(out, "doing")).toEqual(["a", "d", "e"]);
  });

  it("lands at the bottom: predecessor only", () => {
    const out = apply(board(), move("a", "s2", { beforeIssueId: "e" }));
    expect(find(out, "a").rank).toBe(rankBetween("a4", null));
    expect(ids(out, "doing")).toEqual(["d", "e", "a"]);
  });

  it("with no neighbours the server writes the first rank, so does the client", () => {
    const out = apply(board(), move("e", "s3"));
    expect(find(out, "e").rank).toBe(rankBetween(null, null));
    expect(ids(out, "done")).toEqual(["e"]);
    expect(ids(out, "doing")).toEqual(["d"]);
  });

  it("looks a neighbour up in any column and treats an unknown one as none", () => {
    const out = apply(board(), move("a", "s3", { beforeIssueId: "d" }));
    expect(find(out, "a").rank).toBe(rankBetween("a3", null));
    const unknown = apply(board(), move("a", "s3", { beforeIssueId: "nope" }));
    expect(find(unknown, "a").rank).toBe(rankBetween(null, null));
  });

  it("reorders within a column and keeps the status date", () => {
    const out = apply(board(), move("a", "s1", { beforeIssueId: "b", afterIssueId: "c" }));
    expect(ids(out, "todo")).toEqual(["b", "a", "c"]);
    expect(find(out, "a").statusEnteredAt).toBe(OLD);
  });

  it("sets the status date when the status changes, also between statuses of one column", () => {
    expect(find(apply(board(), move("a", "s2")), "a").statusEnteredAt).toBe(NOW);
    const sameColumn = apply(board(), move("a", "s1b"));
    expect(find(sameColumn, "a").statusEnteredAt).toBe(NOW);
    expect(find(sameColumn, "a").statusId).toBe("s1b");
    const stamped = applyIssueChangesToBoard(board(), [move("a", "s2", { movedAt: new Date("2025-02-02") })], NOW);
    expect(find(stamped, "a").statusEnteredAt).toEqual(new Date("2025-02-02"));
  });

  it("sets the assignee for a swimlane drop, including none", () => {
    expect(find(apply(board(), move("a", "s2", { assigneeId: "u1" })), "a").assigneeId).toBe("u1");
    const b = board();
    find(b, "a").assigneeId = "u1";
    expect(find(apply(b, move("a", "s2", { assigneeId: null })), "a").assigneeId).toBeNull();
    expect(find(apply(b, move("a", "s2")), "a").assigneeId).toBe("u1");
  });

  it("leaves everything alone for an unknown status or card", () => {
    const b = board();
    expect(apply(b, move("a", "nope"))).toBe(b);
    expect(apply(b, move("zzz", "s2"))).toBe(b);
  });

  it("keeps the old rank when rankBetween would throw", () => {
    const out = apply(board(), move("a", "s2", { beforeIssueId: "d", afterIssueId: "d" }));
    expect(find(out, "a").rank).toBe("a0");
  });

  it("is harmless to apply twice", () => {
    const change = move("a", "s2", { beforeIssueId: "d", afterIssueId: "e" });
    const once = apply(board(), change);
    const twice = apply(once, change);
    expect(twice.columns).toEqual(once.columns);
  });

  it("orders by plain code units, like COLLATE C", () => {
    const b = board();
    b.columns[1]!.issues = [card("d", "Zz", "s2"), card("e", "a0", "s2")];
    const out = apply(b, move("a", "s2", { beforeIssueId: "d", afterIssueId: "e" }));
    expect(find(out, "a").rank).toBe(rankBetween("Zz", "a0"));
    expect(ids(out, "doing")).toEqual(["d", "a", "e"]);
  });
});

describe("bulkMove", () => {
  const server = (position: "top" | "bottom", moved: string[], edge: string | undefined, column: string[]) => {
    // The server's loops, on a plain list of ranks.
    const ranks = new Map([["d", "a3"], ["e", "a4"], ["a", "a0"], ["b", "a1"], ["c", "a2"]]);
    const ids = [...new Set(moved)];
    const e = edge && ids.includes(edge) ? undefined : edge;
    const step = (id: string, before?: string, after?: string) => ranks.set(id, rankBetween(before ? ranks.get(before)! : null, after ? ranks.get(after)! : null));
    if (position === "bottom") {
      let prev = e;
      for (const id of ids) { step(id, prev); prev = id; }
    } else {
      let next = e;
      for (const id of [...ids].reverse()) { step(id, undefined, next); next = id; }
    }
    return [...ranks.entries()].filter(([id]) => column.includes(id) || ids.includes(id)).sort((x, y) => (x[1] < y[1] ? -1 : 1)).map(([id]) => id);
  };

  it("to the bottom keeps the given order after the edge card, as the server does", () => {
    const out = apply(board(), { kind: "bulkMove", issueIds: ["a", "c", "b"], toStatusId: "s2", position: "bottom", edgeIssueId: "e" });
    expect(ids(out, "doing")).toEqual(["d", "e", "a", "c", "b"]);
    expect(ids(out, "doing")).toEqual(server("bottom", ["a", "c", "b"], "e", ["d", "e"]));
    expect(ids(out, "todo")).toEqual([]);
  });

  it("to the top keeps the given order before the edge card, as the server does", () => {
    const out = apply(board(), { kind: "bulkMove", issueIds: ["a", "c", "b"], toStatusId: "s2", position: "top", edgeIssueId: "d" });
    expect(ids(out, "doing")).toEqual(["a", "c", "b", "d", "e"]);
    expect(ids(out, "doing")).toEqual(server("top", ["a", "c", "b"], "d", ["d", "e"]));
  });

  it("works into an empty column, ignores an edge that is itself moved, and dedupes", () => {
    const out = apply(board(), { kind: "bulkMove", issueIds: ["a", "b", "a"], toStatusId: "s3", position: "bottom", edgeIssueId: "b" });
    expect(ids(out, "done")).toEqual(["a", "b"]);
    const top = apply(board(), { kind: "bulkMove", issueIds: ["a", "b"], toStatusId: "s3", position: "top" });
    expect(ids(top, "done")).toEqual(["a", "b"]);
  });

  it("stamps the status date of cards that changed status only", () => {
    const out = apply(board(), { kind: "bulkMove", issueIds: ["d", "a"], toStatusId: "s2", position: "bottom", edgeIssueId: "e" });
    expect(find(out, "d").statusEnteredAt).toBe(OLD);
    expect(find(out, "a").statusEnteredAt).toBe(NOW);
  });

  it("is harmless to apply twice", () => {
    const change: IssueChange = { kind: "bulkMove", issueIds: ["a", "b"], toStatusId: "s2", position: "top", edgeIssueId: "d" };
    const once = apply(board(), change);
    expect(apply(once, change).columns).toEqual(once.columns);
  });
});

describe("patch, archive, tableView", () => {
  it("patches the card, merges custom fields and leaves other cards", () => {
    const b = board();
    find(b, "a").customFields = { x: 1, y: 2 };
    const out = apply(b, { kind: "patch", issueId: "a", patch: { title: "New", labels: ["l"], customFields: { y: 3, z: null } } });
    expect(find(out, "a")).toMatchObject({ title: "New", labels: ["l"], customFields: { x: 1, y: 3, z: null } });
    expect(find(out, "b")).toBe(find(b, "b"));
    const again = apply(out, { kind: "patch", issueId: "a", patch: { title: "New", labels: ["l"], customFields: { y: 3, z: null } } });
    expect(again).toBe(out);
  });

  it("skips fields a board card doesn't have", () => {
    const b = board();
    const out = apply(b, { kind: "patch", issueId: "a", patch: { startDate: new Date(), sprintId: "s" } });
    expect(out).toBe(b);
  });

  it("names a newly assigned person the board's own list lacks", () => {
    const out = apply(board(), { kind: "patch", issueId: "a", patch: { assigneeId: "u2" } });
    expect(out.users).toContainEqual({ id: "u2", name: "Bob" });
  });

  it("hides an archived card", () => {
    const out = apply(board(), { kind: "archive", issueId: "d" });
    expect(ids(out, "doing")).toEqual(["e"]);
  });

  it("replaces the saved view's config only for that view", () => {
    const out = apply(board(), { kind: "tableView", viewId: "v1", config: { groupBy: "none" } });
    expect(out.tableView.config).toEqual({ groupBy: "none" });
    const b = board();
    expect(apply(b, { kind: "tableView", viewId: "other", config: {} })).toBe(b);
  });

  it("applies changes in the order they were made", () => {
    const out = apply(board(), { kind: "patch", issueId: "a", patch: { title: "one" } }, { kind: "patch", issueId: "a", patch: { title: "two" } });
    expect(find(out, "a").title).toBe("two");
  });

  it("returns the same board when there is nothing to apply", () => {
    const b = board();
    expect(applyIssueChangesToBoard(b, [], NOW)).toBe(b);
  });
});

describe("issue page data", () => {
  const detail = () => ({
    issue: { id: "a", statusId: "s1", typeId: "t1", epicId: null as string | null, assigneeId: null as string | null, customFields: { k: 1 }, dueDate: null as Date | null, sprintId: null as string | null },
    type: { id: "t1" } as unknown,
    status: { id: "s1" } as unknown,
    epic: null as unknown,
    allTypes: [{ id: "t1" }, { id: "t2" }],
    statuses: [{ id: "s1" }, { id: "s2" }],
    candidateEpics: [{ id: "ep", keySeq: 7, title: "Epic" }],
  });

  it("follows type, status, epic and the issue's own fields", () => {
    const out = applyIssueChangesToDetail(detail(), [
      { kind: "patch", issueId: "a", patch: { typeId: "t2", epicId: "ep", dueDate: new Date("2025-01-01"), sprintId: "sp", customFields: { j: 2 } } },
      { kind: "move", issueId: "a", toStatusId: "s2", assigneeId: "u" },
    ]);
    expect(out.type).toEqual({ id: "t2" });
    expect(out.status).toEqual({ id: "s2" });
    expect(out.epic).toEqual({ id: "ep", keySeq: 7, title: "Epic" });
    expect(out.issue).toMatchObject({ statusId: "s2", assigneeId: "u", sprintId: "sp", customFields: { k: 1, j: 2 } });
  });

  it("ignores changes to other issues and is harmless twice", () => {
    const d = detail();
    expect(applyIssueChangesToDetail(d, [{ kind: "patch", issueId: "other", patch: { title: "x" } }])).toBe(d);
    const change: IssueChange = { kind: "patch", issueId: "a", patch: { epicId: "ep" } };
    const once = applyIssueChangesToDetail(d, [change]);
    expect(applyIssueChangesToDetail(once, [change])).toBe(once);
  });

  it("follows a bulk move that includes the issue", () => {
    const out = applyIssueChangesToDetail(detail(), [{ kind: "bulkMove", issueIds: ["x", "a"], toStatusId: "s2", position: "top" }]);
    expect(out.issue.statusId).toBe("s2");
  });
});

describe("sprint ranks", () => {
  const rows = () => [{ id: "a", sprintRank: "a0" }, { id: "b", sprintRank: "a1" }, { id: "c", sprintRank: null }];

  it("ranks between the neighbours the way reorderSprintIssue does", () => {
    const out = applyIssueChangesToSprintRanks(rows(), "sp", [{ kind: "sprintRank", sprintId: "sp", issueId: "b", beforeIssueId: "a" }]);
    expect(out.find((r) => r.id === "b")!.sprintRank).toBe(rankBetween("a0", null));
    const top = applyIssueChangesToSprintRanks(rows(), "sp", [{ kind: "sprintRank", sprintId: "sp", issueId: "b", afterIssueId: "a" }]);
    expect(top.find((r) => r.id === "b")!.sprintRank).toBe(rankBetween(null, "a0"));
  });

  it("ignores other sprints and unknown rows, and is harmless twice", () => {
    const r = rows();
    expect(applyIssueChangesToSprintRanks(r, "sp", [{ kind: "sprintRank", sprintId: "other", issueId: "b", beforeIssueId: "a" }])).toBe(r);
    expect(applyIssueChangesToSprintRanks(r, "sp", [{ kind: "sprintRank", sprintId: "sp", issueId: "zz", beforeIssueId: "a" }])).toBe(r);
    const change: IssueChange = { kind: "sprintRank", sprintId: "sp", issueId: "b", beforeIssueId: "a" };
    const once = applyIssueChangesToSprintRanks(r, "sp", [change]);
    expect(applyIssueChangesToSprintRanks(once, "sp", [change])).toEqual(once);
  });
});

describe("client rank matches the server's helper", () => {
  it.each([[null, null], ["a0", null], [null, "a0"], ["a0", "a1"], ["a0", "a0V"], ["Zz", "a0"]] as const)("between %s and %s", (before, after) => {
    const b = board();
    b.columns[1]!.issues = [card("d", before ?? "a5", "s2"), card("e", after ?? "a6", "s2")];
    const out = apply(b, move("a", "s2", { beforeIssueId: before ? "d" : undefined, afterIssueId: after ? "e" : undefined }));
    expect(find(out, "a").rank).toBe(rankBetween(before, after));
  });
});

describe("saveIssueChanges", () => {
  it("reloads once the queue drains, including reloads asked for by earlier saves", async () => {
    const router = { invalidate: vi.fn(() => Promise.resolve()) };
    const reload = vi.fn();
    const first = saveIssueChanges(router, { kind: "sprintRank", sprintId: "sp", issueId: "a" }, async () => "one", { reload });
    const second = saveIssueChanges(router, { kind: "patch", issueId: "a", patch: { title: "t" } }, async () => "two");
    expect(await Promise.all([first, second])).toEqual(["one", "two"]);
    await Promise.resolve();
    expect(router.invalidate).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("rethrows a failure and still reloads", async () => {
    const router = { invalidate: vi.fn(() => Promise.resolve()) };
    await expect(saveIssueChanges(router, { kind: "archive", issueId: "a" }, async () => { throw new Error("no"); })).rejects.toThrow("no");
    expect(router.invalidate).toHaveBeenCalledTimes(1);
  });
});

describe("cardDropNeighbours", () => {
  // Full list of one column, with a card hidden between b and c (another swimlane or filtered out).
  const col = [
    { id: "a", rank: "a0" },
    { id: "b", rank: "a1" },
    { id: "hidden", rank: "a2" },
    { id: "c", rank: "a3" },
    { id: "d", rank: "a4" },
  ];

  it("dragged up: lands immediately above the card, below its real predecessor", () => {
    expect(cardDropNeighbours(col, "d", "b", "above")).toEqual({ beforeIssueId: "a", afterIssueId: "b" });
  });

  it("dragged down: lands immediately below the card, above its real successor (a hidden card counts)", () => {
    expect(cardDropNeighbours(col, "a", "b", "below")).toEqual({ beforeIssueId: "b", afterIssueId: "hidden" });
    expect(cardDropNeighbours(col, "a", "c", "below")).toEqual({ beforeIssueId: "c", afterIssueId: "d" });
  });

  it("adjacent down swaps with the next card", () => {
    const out = cardDropNeighbours(col, "a", "b", "below");
    const next = [{ id: "a", rank: rankBetween("a1", "a2") }, ...col.slice(1)];
    expect(out.beforeIssueId).toBe("b");
    expect(next.map((i) => i.rank).sort()[1]).toBe(rankBetween("a1", "a2"));
  });

  it("from another column lands above the card", () => {
    expect(cardDropNeighbours(col, "elsewhere", "c", "above")).toEqual({ beforeIssueId: "hidden", afterIssueId: "c" });
  });

  it("first and last cards have one side open", () => {
    expect(cardDropNeighbours(col, "d", "a", "above")).toEqual({ beforeIssueId: undefined, afterIssueId: "a" });
    expect(cardDropNeighbours(col, "a", "d", "below")).toEqual({ beforeIssueId: "d", afterIssueId: undefined });
  });

  it("between cards with equal ranks: sends both, and the cards are told apart in issue-number order", () => {
    const b = board();
    b.columns[0]!.issues = ["a", "b", "c"].map((id) => card(id, "a0", "s1"));
    const n = cardDropNeighbours(b.columns[0]!.issues, "e", "c", "above");
    expect(n).toEqual({ beforeIssueId: "b", afterIssueId: "c" });
    const once = apply(b, move("e", "s1", n));
    expect(ids(once, "todo")).toEqual(["a", "b", "e", "c"]);
    expect(ids(apply(once, move("e", "s1", n)), "todo")).toEqual(["a", "b", "e", "c"]);
  });

  it("an unknown anchor sends nothing", () => {
    expect(cardDropNeighbours(col, "a", "zzz", "above")).toEqual({});
  });

  it("lands between the neighbours on the board, same ranks as the server", () => {
    const b = board();
    // Drop "e" (doing, a4) on "a" from another column: above a, nothing before it.
    const n = cardDropNeighbours(b.columns[0]!.issues, "e", "b", "above");
    const out = apply(b, move("e", "s1", n));
    expect(find(out, "e").rank).toBe(rankBetween("a0", "a1"));
    expect(ids(out, "todo")).toEqual(["a", "e", "b", "c"]);
  });

  it("swimlanes: the neighbour comes from the whole column, not the lane", () => {
    // Lane cards a and c; b (another lane) sits between them.
    const full = [{ id: "a", rank: "a0" }, { id: "b", rank: "a1" }, { id: "c", rank: "a2" }];
    expect(cardDropNeighbours(full, "x", "a", "below")).toEqual({ beforeIssueId: "a", afterIssueId: "b" });
  });
});

describe("cardDropPlacement", () => {
  const cell = [{ id: "a" }, { id: "b" }, { id: "c" }];
  it("below when dragged down its own cell, above otherwise", () => {
    expect(cardDropPlacement(cell, "a", "b")).toBe("below");
    expect(cardDropPlacement(cell, "c", "a")).toBe("above");
    expect(cardDropPlacement(cell, "elsewhere", "c")).toBe("above");
  });
});

describe("columnEdgeNeighbours", () => {
  const col = [{ id: "a" }, { id: "h" }, { id: "c" }];
  it("bottom: last visible card plus the card after it", () => {
    expect(columnEdgeNeighbours(col, "x", "bottom", "a")).toEqual({ beforeIssueId: "a", afterIssueId: "h" });
  });
  it("top: first visible card plus the card before it", () => {
    expect(columnEdgeNeighbours(col, "x", "top", "c")).toEqual({ beforeIssueId: "h", afterIssueId: "c" });
  });
  it("an empty cell has no neighbours", () => {
    expect(columnEdgeNeighbours(col, "x", "bottom", undefined)).toEqual({});
  });
});
