import { describe, expect, it } from "vitest";
import { resolveTreeDrop, zoneAt, type TreePage } from "../tree-drop";

const page = (id: string, parentPageId: string | null = null, extra: Partial<TreePage> = {}): TreePage => ({ id, parentPageId, ...extra });
const row = (pageId: string, zone: "before" | "inside" | "after", expandedWithChildren = false) => ({ kind: "row" as const, pageId, zone, expandedWithChildren });
const ws = { projectId: null, teamId: null };

describe("zoneAt", () => {
  const rect = { top: 100, height: 40 };
  it("splits a row into 25/50/25", () => {
    expect(zoneAt(101, rect)).toBe("before");
    expect(zoneAt(109, rect)).toBe("before");
    expect(zoneAt(110, rect)).toBe("inside");
    expect(zoneAt(130, rect)).toBe("inside");
    expect(zoneAt(131, rect)).toBe("after");
    expect(zoneAt(139, rect)).toBe("after");
  });
});

describe("resolveTreeDrop", () => {
  const pages = [page("a"), page("b"), page("c"), page("a1", "a"), page("a2", "a"), page("a1x", "a1")];

  it("refuses itself and descendants", () => {
    expect(resolveTreeDrop(pages, "a", row("a", "inside"))).toBeNull();
    expect(resolveTreeDrop(pages, "a", row("a1x", "inside"))).toBeNull();
    expect(resolveTreeDrop(pages, "a", row("a1", "before"))).toBeNull();
  });

  it("never offers dropping a page inside a database, but still allows reordering next to it", () => {
    const withDb = [page("a"), page("db", null, { type: "database" }), page("c")];
    expect(resolveTreeDrop(withDb, "a", row("db", "inside"))).toBeNull();
    expect(resolveTreeDrop(withDb, "c", row("db", "before"))).toEqual({ parentPageId: null, beforeId: "db", crossesSpace: false });
  });

  it("nests inside a row, no-op when it is already the parent", () => {
    expect(resolveTreeDrop(pages, "b", row("c", "inside"))).toEqual({ parentPageId: "c", crossesSpace: false });
    expect(resolveTreeDrop(pages, "a1", row("a", "inside"))).toBeNull();
  });

  it("places on the edges of a root row at the top level", () => {
    expect(resolveTreeDrop(pages, "c", row("a", "before"))).toEqual({ parentPageId: null, beforeId: "a", crossesSpace: false });
    expect(resolveTreeDrop(pages, "a1", row("b", "after"))).toEqual({ parentPageId: null, afterId: "b", crossesSpace: false });
  });

  it("is a no-op where the page already sits", () => {
    expect(resolveTreeDrop(pages, "b", row("a", "after"))).toBeNull();
    expect(resolveTreeDrop(pages, "a", row("b", "before"))).toBeNull();
    expect(resolveTreeDrop(pages, "a2", row("a1", "after"))).toBeNull();
  });

  it("after an expanded row with children lands as its first child", () => {
    expect(resolveTreeDrop(pages, "c", row("a", "after", true))).toEqual({ parentPageId: "a", beforeId: "a1", crossesSpace: false });
    expect(resolveTreeDrop(pages, "a2", row("a", "after", true))).toEqual({ parentPageId: "a", beforeId: "a1", crossesSpace: false });
    expect(resolveTreeDrop(pages, "a1", row("a", "after", true))).toBeNull();
  });

  it("skips the dragged page when finding the first child", () => {
    const p = [page("a"), page("a1", "a"), page("a2", "a"), page("z")];
    expect(resolveTreeDrop(p, "a1", row("a", "after", true))).toBeNull();
    expect(resolveTreeDrop(p, "z", row("a", "after", true))).toEqual({ parentPageId: "a", beforeId: "a1", crossesSpace: false });
  });

  it("refuses edges of orphan rows but allows nesting inside", () => {
    const p = [page("o", "gone"), page("b")];
    expect(resolveTreeDrop(p, "b", row("o", "before"))).toBeNull();
    expect(resolveTreeDrop(p, "b", row("o", "after"))).toBeNull();
    expect(resolveTreeDrop(p, "b", row("o", "inside"))).toEqual({ parentPageId: "o", crossesSpace: false });
  });

  it("section header appends to the space's top level", () => {
    expect(resolveTreeDrop(pages, "a1", { kind: "space", space: ws })).toEqual({ parentPageId: null, crossesSpace: false });
    expect(resolveTreeDrop(pages, "a", { kind: "space", space: ws })).toBeNull();
  });

  it("flags and describes cross-space moves", () => {
    const p = [page("w"), page("t", null, { teamId: "team1" }), page("t1", null, { teamId: "team1" })];
    expect(resolveTreeDrop(p, "w", { kind: "space", space: { projectId: null, teamId: "team1" } })).toEqual({
      parentPageId: null,
      space: { projectId: null, teamId: "team1", private: false },
      crossesSpace: true,
    });
    expect(resolveTreeDrop(p, "w", row("t", "inside"))?.crossesSpace).toBe(true);
    expect(resolveTreeDrop(p, "w", row("t", "after"))).toEqual({
      parentPageId: null,
      afterId: "t",
      space: { projectId: null, teamId: "team1", private: false },
      crossesSpace: true,
    });
    expect(resolveTreeDrop(p, "w", { kind: "space", space: { ...ws, private: true } })?.space).toEqual({ projectId: null, teamId: null, private: true });
  });

  it("Shared top level only accepts pages of the same shared group", () => {
    const shared = { privateOwnerId: "me", sharedWith: ["u1", "u2"] };
    const p = [
      page("s1", null, shared),
      page("s2", null, shared),
      page("s2k", "s2", shared),
      page("other", null, { privateOwnerId: "me", sharedWith: ["u3"] }),
      page("w"),
      page("mine", null, { privateOwnerId: "me" }),
    ];
    expect(resolveTreeDrop(p, "s2k", { kind: "space", space: { ...ws, shared: true } })).toEqual({ parentPageId: null, crossesSpace: false });
    expect(resolveTreeDrop(p, "s2", { kind: "space", space: { ...ws, shared: true } })).toBeNull();
    expect(resolveTreeDrop(p, "w", { kind: "space", space: { ...ws, shared: true } })).toBeNull();
    expect(resolveTreeDrop(p, "mine", { kind: "space", space: { ...ws, shared: true } })).toBeNull();
    expect(resolveTreeDrop(p, "s2", row("s1", "before"))).toEqual({ parentPageId: null, beforeId: "s1", crossesSpace: false });
    expect(resolveTreeDrop(p, "w", row("s1", "before"))).toBeNull();
    expect(resolveTreeDrop(p, "other", row("s1", "before"))).toBeNull();
    // nesting into a shared page is still allowed (the dialog confirms the space change)
    expect(resolveTreeDrop(p, "w", row("s1", "inside"))?.crossesSpace).toBe(true);
  });
});
