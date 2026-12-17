import { describe, expect, it } from "vitest";
import { applyPageChange, type OptimisticPage, type PageChange } from "../optimistic-pages";

const page = (id: string, parentPageId: string | null = null, extra: Partial<OptimisticPage> = {}): OptimisticPage => ({
  id, title: id.toUpperCase(), icon: null, parentPageId, projectId: null, teamId: null, privateOwnerId: null, sharedWith: [], ...extra,
});
const tree = () => [page("a"), page("b"), page("b1", "b"), page("b2", "b1"), page("c")];
const ids = (pages: OptimisticPage[]) => pages.map((p) => p.id);

describe("applyPageChange", () => {
  it("hides a trashed page with everything under it", () => {
    expect(ids(applyPageChange(tree(), { kind: "remove", pageId: "b" }))).toEqual(["a", "c"]);
  });

  it("puts a copy directly after its original, and not twice once the reload contains it", () => {
    const change: PageChange = { kind: "copy", sourceId: "a", copy: { id: "a-copy", pending: false }, titleSuffix: " (copy)", userId: "me" };
    const once = applyPageChange(tree(), change);
    expect(ids(once)).toEqual(["a", "a-copy", "b", "b1", "b2", "c"]);
    expect(once[1]!.title).toBe("A (copy)");
    expect(ids(applyPageChange(once, change))).toEqual(ids(once));
  });

  it("shows a copy of someone's Shared page in the copier's Private space", () => {
    const shared = [page("s", null, { privateOwnerId: "owner", sharedWith: ["me"] }), page("z")];
    const out = applyPageChange(shared, { kind: "copy", sourceId: "s", copy: { id: "s2", pending: true }, titleSuffix: "", userId: "me" });
    expect(out.at(-1)).toMatchObject({ id: "s2", privateOwnerId: "me", sharedWith: [], pending: true });
  });

  it.each<[string, PageChange, string[]]>([
    ["after a sibling", { kind: "move", pageId: "a", parentPageId: null, afterId: "c" }, ["b", "b1", "b2", "c", "a"]],
    ["before a sibling", { kind: "move", pageId: "c", parentPageId: null, beforeId: "a" }, ["c", "a", "b", "b1", "b2"]],
    ["into a page, last", { kind: "move", pageId: "a", parentPageId: "b" }, ["b", "b1", "b2", "c", "a"]],
  ])("moves %s, and again without effect", (_name, change, expected) => {
    const out = applyPageChange(tree(), change);
    expect(ids(out)).toEqual(expected);
    expect(applyPageChange(out, change)).toEqual(out);
  });

  it("carries the subtree into the new space", () => {
    const out = applyPageChange(tree(), { kind: "move", pageId: "b", parentPageId: null, space: { projectId: null, teamId: null, privateOwnerId: "me" } });
    expect(out.filter((p) => p.privateOwnerId === "me").map((p) => p.id).sort()).toEqual(["b", "b1", "b2"]);
  });

  it("takes a page out of the list when its new parent lives in another one", () => {
    expect(ids(applyPageChange(tree(), { kind: "move", pageId: "b", parentPageId: "elsewhere" }))).toEqual(["a", "c"]);
  });
});
