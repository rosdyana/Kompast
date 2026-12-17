import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createPage, listPageTree, movePage, archivePage, restorePage, PageSpaceError } from "../page";
import { duplicatePageTree } from "../page-duplicate";
import { canAccessPage, setPagePermission, requireCanMovePage, grantPageAccess } from "../page-permission";
import { ForbiddenError, withAuthorizedTenant } from "../permissions";
import { id } from "../ids";

describe("page tree operations", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-pagetree-org";
  const aliceId = "test-pagetree-alice";
  const bobId = "test-pagetree-bob";
  const alice = { userId: aliceId, organizationId: orgId };
  const bob = { userId: bobId, organizationId: orgId };

  async function cleanup() {
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    await admin.delete(schema.user).where(eq(schema.user.id, aliceId));
    await admin.delete(schema.user).where(eq(schema.user.id, bobId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "Tree Org", slug: orgId });
    await admin.insert(schema.user).values([
      { id: aliceId, name: "Alice", email: `${aliceId}@example.com` },
      { id: bobId, name: "Bob", email: `${bobId}@example.com` },
    ]);
    await admin.insert(schema.member).values([
      { id: id("mem"), organizationId: orgId, userId: aliceId, role: "member" },
      { id: id("mem"), organizationId: orgId, userId: bobId, role: "member" },
    ]);
  });

  afterAll(async () => {
    await cleanup();
    await adminClient.end();
  });

  const mk = (title: string, parentPageId?: string) =>
    withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, title, parentPageId, actorUserId: aliceId }));

  it("nesting into a parent that has children puts the page last with a distinct rank", async () => {
    const parent = await mk("Parent");
    const c1 = await mk("C1", parent.id);
    const c2 = await mk("C2", parent.id);
    const loose = await mk("Loose");
    await withAuthorizedTenant(alice, (tx) => movePage(tx, loose.id, { parentPageId: parent.id }));
    const tree = await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId));
    const kids = tree.filter((p) => p.parentPageId === parent.id);
    expect(kids.map((p) => p.title)).toEqual(["C1", "C2", "Loose"]);
    expect(new Set(kids.map((p) => p.rank)).size).toBe(3);
    expect(c1.rank < c2.rank).toBe(true);
  });

  describe("placement next to a sibling", () => {
    const titlesUnder = async (parentId: string | null) => {
      const tree = await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId));
      return tree.filter((p) => p.parentPageId === parentId).map((p) => p.title);
    };

    it("afterId only lands between the neighbour and its following sibling", async () => {
      const a = await mk("A");
      await mk("B");
      await mk("C");
      const x = await mk("X");
      await withAuthorizedTenant(alice, (tx) => movePage(tx, x.id, { parentPageId: null, afterId: a.id }));
      expect(await titlesUnder(null)).toEqual(["A", "X", "B", "C"]);
    });

    it("beforeId only lands between the preceding sibling and the neighbour", async () => {
      await mk("A");
      await mk("B");
      const c = await mk("C");
      const x = await mk("X");
      await withAuthorizedTenant(alice, (tx) => movePage(tx, x.id, { parentPageId: null, beforeId: c.id }));
      expect(await titlesUnder(null)).toEqual(["A", "B", "X", "C"]);
    });

    it("lands before the first and after the last sibling", async () => {
      const a = await mk("A");
      const b = await mk("B");
      const x = await mk("X");
      await withAuthorizedTenant(alice, (tx) => movePage(tx, x.id, { parentPageId: null, beforeId: a.id }));
      expect(await titlesUnder(null)).toEqual(["X", "A", "B"]);
      await withAuthorizedTenant(alice, (tx) => movePage(tx, x.id, { parentPageId: null, afterId: b.id }));
      expect(await titlesUnder(null)).toEqual(["A", "B", "X"]);
    });

    it("repairs tied sibling ranks and places in the expected order", async () => {
      const a = await mk("A");
      const b = await mk("B");
      const c = await mk("C");
      const x = await mk("X");
      await admin.update(schema.page).set({ rank: a.rank }).where(eq(schema.page.id, b.id));
      await admin.update(schema.page).set({ rank: a.rank }).where(eq(schema.page.id, c.id));
      const ordered = (await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId))).filter((p) => ["A", "B", "C"].includes(p.title)).map((p) => p.id);
      await withAuthorizedTenant(alice, (tx) => movePage(tx, x.id, { parentPageId: null, afterId: ordered[0]! }));
      const titles = await titlesUnder(null);
      expect(titles.indexOf("X")).toBe(1);
      expect(titles).toHaveLength(4);
      const ranks = (await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId))).map((p) => p.rank);
      expect(new Set(ranks).size).toBe(4);
    });

    it("refuses a neighbour from a different parent", async () => {
      const parent = await mk("Parent");
      const kid = await mk("Kid", parent.id);
      const x = await mk("X");
      await expect(withAuthorizedTenant(alice, (tx) => movePage(tx, x.id, { parentPageId: null, afterId: kid.id }))).rejects.toBeInstanceOf(PageSpaceError);
    });

    it("reorders within the same parent", async () => {
      const parent = await mk("Parent");
      const c1 = await mk("C1", parent.id);
      await mk("C2", parent.id);
      const c3 = await mk("C3", parent.id);
      await withAuthorizedTenant(alice, (tx) => movePage(tx, c3.id, { parentPageId: parent.id, beforeId: c1.id }));
      expect(await titlesUnder(parent.id)).toEqual(["C3", "C1", "C2"]);
      await withAuthorizedTenant(alice, (tx) => movePage(tx, c3.id, { parentPageId: parent.id, afterId: c1.id }));
      expect(await titlesUnder(parent.id)).toEqual(["C1", "C3", "C2"]);
    });
  });

  it("refuses to move a page under an archived parent", async () => {
    const parent = await mk("Parent");
    const page = await mk("Page");
    await withAuthorizedTenant(alice, (tx) => archivePage(tx, parent.id));
    await expect(withAuthorizedTenant(alice, (tx) => movePage(tx, page.id, { parentPageId: parent.id }))).rejects.toBeInstanceOf(PageSpaceError);
  });

  it("restore brings back the same-batch subtree but not a child trashed earlier", async () => {
    const top = await mk("Top");
    const kept = await mk("Kept", top.id);
    const keptChild = await mk("KeptChild", kept.id);
    const early = await mk("Early", top.id);
    const earlyChild = await mk("EarlyChild", early.id);
    await withAuthorizedTenant(alice, (tx) => archivePage(tx, early.id));
    await new Promise((r) => setTimeout(r, 5));
    await withAuthorizedTenant(alice, (tx) => archivePage(tx, top.id));
    await withAuthorizedTenant(alice, (tx) => restorePage(tx, top.id));
    const titles = (await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId))).map((p) => p.title).sort();
    expect(titles).toEqual(["Kept", "KeptChild", "Top"]);
    const [stillTrashed] = await admin.select().from(schema.page).where(eq(schema.page.id, earlyChild.id));
    expect(stillTrashed!.archivedAt).not.toBeNull();
    expect(keptChild.id).toBeTruthy();
  });

  it("duplicatePageTree copies nested children in order with Yjs state, unsuffixed titles, and skips archived pages", async () => {
    const root = await mk("Root");
    const a = await mk("A", root.id);
    const b = await mk("B", root.id);
    const a1 = await mk("A1", a.id);
    const gone = await mk("Gone", root.id);
    await withAuthorizedTenant(alice, (tx) => archivePage(tx, gone.id));
    await admin.insert(schema.ydocState).values({ pageId: a1.id, state: Buffer.from([1, 2, 3]) });

    const res = await withAuthorizedTenant(alice, (tx) => duplicatePageTree(tx, root.id, alice, { titleSuffix: " (copy)" }));
    expect(res.copiedCount).toBe(4);
    expect(res.skippedCount).toBe(0);
    expect(res.page.title).toBe("Root (copy)");
    const all = await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId));
    const copyKids = all.filter((p) => p.parentPageId === res.page.id);
    expect(copyKids.map((p) => p.title)).toEqual(["A", "B"]);
    const copyA1 = all.find((p) => p.parentPageId === copyKids[0]!.id);
    expect(copyA1?.title).toBe("A1");
    const [state] = await admin.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, copyA1!.id));
    expect(Array.from(state!.state)).toEqual([1, 2, 3]);
    expect(b.id).toBeTruthy();
  });

  it("duplicatePageTree skips restricted sub-pages the caller cannot copy, with their subtrees", async () => {
    const root = await mk("Root");
    const open = await mk("Open", root.id);
    const secret = await mk("Secret", root.id);
    await mk("SecretChild", secret.id);
    await withAuthorizedTenant(alice, async (tx) => {
      await setPagePermission(tx, secret.id, { type: "user", id: aliceId }, "full");
      await setPagePermission(tx, secret.id, { type: "user", id: bobId }, "view");
    });
    const res = await withAuthorizedTenant(bob, (tx) => duplicatePageTree(tx, root.id, bob, { titleSuffix: " (copy)" }));
    expect(res.copiedCount).toBe(2);
    expect(res.skippedCount).toBe(2);
    const all = await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId));
    expect(all.filter((p) => p.parentPageId === res.page.id).map((p) => p.title)).toEqual(["Open"]);
    expect(open.id).toBeTruthy();
  });

  it("duplicatePageTree keeps restrictions on the copies, root and sub-pages alike", async () => {
    const root = await mk("Root");
    const secret = await mk("Secret", root.id);
    await withAuthorizedTenant(alice, (tx) => setPagePermission(tx, secret.id, { type: "user", id: aliceId }, "full"));
    const tree = await withAuthorizedTenant(alice, (tx) => duplicatePageTree(tx, root.id, alice));
    const all = await withAuthorizedTenant(alice, (tx) => listPageTree(tx, orgId));
    const secretCopy = all.find((p) => p.parentPageId === tree.page.id)!;
    const direct = await withAuthorizedTenant(alice, (tx) => duplicatePageTree(tx, secret.id, alice));
    for (const copyId of [secretCopy.id, direct.page.id]) {
      expect(await withAuthorizedTenant(alice, (tx) => canAccessPage(tx, copyId, alice, "full"))).toBe(true);
      expect(await withAuthorizedTenant(bob, (tx) => canAccessPage(tx, copyId, bob))).toBe(false);
    }
    expect(await withAuthorizedTenant(bob, (tx) => canAccessPage(tx, tree.page.id, bob))).toBe(true);
  });

  it("duplicatePageTree puts the copy directly below the original, at the top level and nested", async () => {
    await withAuthorizedTenant(alice, async (tx) => {
      const mk = (title: string, parentPageId?: string) => createPage(tx, { organizationId: orgId, parentPageId, title, actorUserId: aliceId });
      const a = await mk("A");
      await mk("B");
      const a1 = await mk("A1", a.id);
      await mk("A2", a.id);
      const copy = await duplicatePageTree(tx, a1.id, alice, { titleSuffix: " (copy)" });
      await duplicatePageTree(tx, a.id, alice, { titleSuffix: " (copy)" });

      const pages = await listPageTree(tx, orgId);
      expect(pages.filter((p) => p.parentPageId === null).map((p) => p.title)).toEqual(["A", "A (copy)", "B"]);
      expect(pages.filter((p) => p.parentPageId === a.id).map((p) => p.title)).toEqual(["A1", "A1 (copy)", "A2"]);
      expect(pages.find((p) => p.id === copy.page.id)!.rank).toBe(copy.page.rank);
    });
  });

  it("duplicatePageTree of a page shared with the caller still lands in their own Private space", async () => {
    const shared = await withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, privateOwnerId: aliceId, title: "Shared", actorUserId: aliceId }));
    await withAuthorizedTenant(alice, (tx) => grantPageAccess(tx, { pageId: shared.id, subject: { type: "user", id: bobId }, role: "full", actorUserId: aliceId }));
    const res = await withAuthorizedTenant(bob, (tx) => duplicatePageTree(tx, shared.id, bob));
    expect(res.page).toMatchObject({ privateOwnerId: bobId, sharedWith: [], parentPageId: null });
  });

  it("duplicatePageTree into the source's own subtree terminates", async () => {
    const root = await mk("Root");
    const child = await mk("Child", root.id);
    const res = await withAuthorizedTenant(alice, (tx) => duplicatePageTree(tx, root.id, alice, { parentPageId: child.id, titleSuffix: " (copy)" }));
    expect(res.copiedCount).toBe(2);
    expect(res.page.parentPageId).toBe(child.id);
  });

  it("requireCanMovePage refuses a view-only user", async () => {
    const page = await mk("Locked");
    const target = await mk("Target");
    await withAuthorizedTenant(alice, async (tx) => {
      await setPagePermission(tx, page.id, { type: "user", id: aliceId }, "full");
      await setPagePermission(tx, page.id, { type: "user", id: bobId }, "view");
    });
    await expect(withAuthorizedTenant(bob, (tx) => requireCanMovePage(tx, page.id, { parentPageId: target.id }, bob))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(withAuthorizedTenant(alice, (tx) => requireCanMovePage(tx, page.id, { parentPageId: target.id }, alice))).resolves.toBeUndefined();
  });

  it("requireCanMovePage refuses an unauthorised personal crossing", async () => {
    const personal = await withAuthorizedTenant(alice, (tx) =>
      createPage(tx, { organizationId: orgId, title: "Mine", privateOwnerId: aliceId, actorUserId: aliceId }),
    );
    await withAuthorizedTenant(alice, (tx) => grantPageAccess(tx, { pageId: personal.id, subject: { type: "user", id: bobId }, role: "edit", actorUserId: aliceId }));
    const open = await mk("Open");
    // Bob can edit the shared page but doesn't manage its access, so he can't take it out of the personal space.
    await expect(withAuthorizedTenant(bob, (tx) => requireCanMovePage(tx, personal.id, { parentPageId: open.id }, bob))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(withAuthorizedTenant(bob, (tx) => requireCanMovePage(tx, personal.id, { parentPageId: null, space: {} }, bob))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(withAuthorizedTenant(alice, (tx) => requireCanMovePage(tx, personal.id, { parentPageId: open.id }, alice))).resolves.toBeUndefined();
  });
});
