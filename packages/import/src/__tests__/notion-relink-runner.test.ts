import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { adminDb as admin, and, eq, inArray, schema } from "@kompast/db";
import {
  DOC_FRAGMENT,
  FIRST_RANK,
  getNotionRelinkRun,
  pageMentionIds,
  relinkNotionLinks,
  requestNotionRelink,
  withAuthorizedTenant,
  type AuthContext,
  type RelinkTarget,
} from "@kompast/core";
import { id } from "@kompast/core/ids";
import { blocksToYDocState, yDocStateToBlocks } from "@kompast/editor";
import { CollabRelinkError, runNotionRelinkTick, type NotionRelinkRunnerDeps } from "../notion-relink/runner";

/**
 * "Fix links to Notion" end to end on real Postgres: request, claim, scan,
 * resolve and report. apps/collab's edit is stood in for by the same
 * relinkNotionLinks applied to the stored state (the collab route itself is
 * tested in apps/collab).
 */

const orgId = "test-notion-relink-org";
const adminId = "test-notion-relink-admin";
const memberId = "test-notion-relink-member";
const teamAdminId = "test-notion-relink-team-admin"; // a second team admin: not the person whose import made the pages
const teamId = "test-notion-relink-team";
const ctx: AuthContext = { userId: adminId, organizationId: orgId };
const memberCtx: AuthContext = { userId: memberId, organizationId: orgId };

// Notion ids: dashed and undashed spellings both appear in external_ref (API importer vs zip importer).
const GUIDE = "2388fca6-9d60-814a-94fb-d146666634df"; // imported into Workspace (API key)
const ZIPPED = "3808fca69d60805f900bc6430e1838ea"; // imported into Workspace by the zip importer (undashed key)
const TEAM_ONLY = "3808fca6-9d60-806b-b8d3-f69212abf383"; // imported into the team space only
const MISSING = "11111111-1111-4111-8111-111111111111"; // never imported

const hex = (notionId: string) => notionId.replace(/-/g, "");
const text = (t: string) => ({ type: "text", text: t, styles: {} });
const link = (href: string, label: string) => ({ type: "link", href, content: [text(label)] });

describe("Notion relink runner (real Postgres)", () => {
  const applied: string[] = [];

  async function cleanup() {
    await admin.delete(schema.externalRef).where(eq(schema.externalRef.organizationId, orgId));
    await admin.delete(schema.importRun).where(eq(schema.importRun.organizationId, orgId));
    await admin.delete(schema.link).where(eq(schema.link.organizationId, orgId));
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    await admin.delete(schema.user).where(inArray(schema.user.id, [adminId, memberId, teamAdminId]));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  async function addPage(pageId: string, title: string, space: { teamId?: string } = {}, blocks?: unknown[]) {
    await admin.insert(schema.page).values({ id: pageId, organizationId: orgId, title, rank: FIRST_RANK, createdBy: adminId, teamId: space.teamId ?? null });
    if (blocks) await admin.insert(schema.ydocState).values({ pageId, state: Buffer.from(blocksToYDocState(blocks)) });
  }

  async function addRef(sourceId: string, pageId: string) {
    const importRunId = id("imprun");
    await admin.insert(schema.importRun).values({ id: importRunId, organizationId: orgId, source: "notion", config: {}, createdBy: adminId, status: "completed" });
    await admin.insert(schema.externalRef).values({ id: id("xref"), organizationId: orgId, source: "notion", sourceId, entityType: "page", entityId: pageId, importRunId });
  }

  beforeEach(async () => {
    await cleanup();
    applied.length = 0;
    await admin.insert(schema.organization).values({ id: orgId, name: "Relink Org", slug: orgId });
    await admin.insert(schema.user).values([
      { id: adminId, name: "Admin", email: "relink-admin@example.test" },
      { id: memberId, name: "Member", email: "relink-member@example.test" },
      { id: teamAdminId, name: "Team admin", email: "relink-team-admin@example.test" },
    ]);
    await admin.insert(schema.member).values([
      { id: id("mem"), organizationId: orgId, userId: adminId, role: "admin" },
      { id: id("mem"), organizationId: orgId, userId: memberId, role: "member" },
      { id: id("mem"), organizationId: orgId, userId: teamAdminId, role: "member" },
    ]);
    await admin.insert(schema.team).values({ id: teamId, organizationId: orgId, name: "Relink Team" });
    await admin.insert(schema.teamMember).values([
      { id: `tmem-${teamId}-${adminId}`, teamId, userId: adminId, membershipKey: `${teamId}:${adminId}`, role: "admin" },
      { id: `tmem-${teamId}-${teamAdminId}`, teamId, userId: teamAdminId, membershipKey: `${teamId}:${teamAdminId}`, role: "admin" },
    ]);

    await addPage("relink-guide", "Engineering Guideline");
    await addPage("relink-zipped", "Automation List");
    await addPage("relink-team-copy", "Team only", { teamId });
    await addRef(`workspace:${GUIDE}`, "relink-guide");
    await addRef(`workspace:${ZIPPED}`, "relink-zipped");
    await addRef(`team:${teamId}:${TEAM_ONLY}`, "relink-team-copy");

    await addPage("relink-hub", "Tech space", {}, [
      {
        type: "paragraph",
        content: [
          link(`https://app.notion.com/p/Engineering-Guideline-${hex(GUIDE)}`, "Engineering Guideline"),
          text(" · "),
          link(`https://www.notion.so/${ZIPPED}`, "Automation List"),
          text(" · "),
          link(`https://www.notion.so/${hex(TEAM_ONLY)}`, "Team only"),
          text(" · "),
          link(`https://www.notion.so/${hex(MISSING)}`, "Missing"),
        ],
      },
    ]);
    // Restricted to someone else: the admin can't edit it, so it's left alone.
    await addPage("relink-locked", "Locked", {}, [{ type: "paragraph", content: [link(`https://www.notion.so/${hex(GUIDE)}`, "guide")] }]);
    await admin.insert(schema.pagePermission).values({ id: id("pperm"), pageId: "relink-locked", subjectType: "user", subjectId: memberId, role: "full" });
    // A team page linking to the team copy: resolves there, since it's the same space.
    await addPage("relink-team-page", "Team page", { teamId }, [{ type: "paragraph", content: [link(`https://www.notion.so/${hex(TEAM_ONLY)}`, "team link")] }]);
  });

  afterAll(cleanup);

  /** The stand-in for collab: the same edit, on the stored state. */
  const applyInProcess: NotionRelinkRunnerDeps["applyRelink"] = async ({ pageId, targets }) => {
    applied.push(pageId);
    const [row] = await admin.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, pageId));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, row!.state);
    let replaced = 0;
    doc.transact(() => {
      replaced = relinkNotionLinks(doc.getXmlFragment(DOC_FRAGMENT), new Map(Object.entries(targets) as [string, RelinkTarget][]));
    });
    await admin.update(schema.ydocState).set({ state: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(schema.ydocState.pageId, pageId));
    return { replaced, mentionedPageIds: pageMentionIds(doc.getXmlFragment(DOC_FRAGMENT)) };
  };

  function deps(overrides: Partial<NotionRelinkRunnerDeps> = {}, onlyIds?: string[]): NotionRelinkRunnerDeps {
    return { adminDb: admin, withTenantAs: withAuthorizedTenant, applyRelink: applyInProcess, sleep: async () => {}, onlyIds, ...overrides };
  }

  async function contentOf(pageId: string) {
    const [row] = await admin.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, pageId));
    return yDocStateToBlocks(row!.state)[0].content as any[];
  }

  it("turns links to imported pages into mentions, in this space or Workspace only, and reports the rest", async () => {
    const { importRunId } = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    expect(await runNotionRelinkTick(deps({}, [importRunId]))).toBe(true);

    const run = await withAuthorizedTenant(ctx, (tx) => getNotionRelinkRun(tx, importRunId));
    expect(run.status).toBe("completed");
    expect(run.counts).toEqual({ pagesScanned: 4, pagesWithLinks: 2, pagesChanged: 1, linksReplaced: 2, linksLeft: 2, pagesNotEditable: 1 });
    expect(run.notes).toEqual([
      {
        page: "Tech space",
        pageId: "relink-hub",
        error: `Links to Notion pages that aren't in Kompast: https://www.notion.so/${hex(TEAM_ONLY)}, https://www.notion.so/${hex(MISSING)}`,
      },
    ]);
    // The team page is in another space: this run doesn't touch it, and the locked page isn't edited.
    expect(applied).toEqual(["relink-hub"]);

    const hub = await contentOf("relink-hub");
    expect(hub.filter((n) => n.type === "mention").map((n) => n.props)).toEqual([
      { pageId: "relink-guide", title: "Engineering Guideline", icon: "" },
      { pageId: "relink-zipped", title: "Automation List", icon: "" },
    ]);
    // The team-only copy is never shown to Workspace readers: that link stays on Notion, as does the missing one.
    expect(hub.filter((n) => n.type === "link").map((n) => n.href)).toEqual([`https://www.notion.so/${hex(TEAM_ONLY)}`, `https://www.notion.so/${hex(MISSING)}`]);
    expect((await contentOf("relink-locked"))[0].type).toBe("link");

    const links = await admin.select().from(schema.link).where(and(eq(schema.link.fromId, "relink-hub"), eq(schema.link.kind, "mention")));
    expect(links.map((l) => l.toId).sort()).toEqual(["relink-guide", "relink-zipped"]);

    // A second run finds nothing more to change.
    const again = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    await runNotionRelinkTick(deps({}, [again.importRunId]));
    const second = await withAuthorizedTenant(ctx, (tx) => getNotionRelinkRun(tx, again.importRunId));
    expect(second.counts).toMatchObject({ pagesChanged: 0, linksReplaced: 0, linksLeft: 2 });
    expect(applied).toEqual(["relink-hub"]);
  });

  it("resolves a team page's link to the copy imported into that team, for a team admin who didn't run the import", async () => {
    const teamAdminCtx: AuthContext = { userId: teamAdminId, organizationId: orgId };
    const { importRunId } = await withAuthorizedTenant(teamAdminCtx, (tx) => requestNotionRelink(tx, teamAdminCtx, { team: teamId }));
    await runNotionRelinkTick(deps({}, [importRunId]));
    const run = await withAuthorizedTenant(teamAdminCtx, (tx) => getNotionRelinkRun(tx, importRunId));
    expect(run.counts).toMatchObject({ pagesScanned: 2, pagesChanged: 1, linksReplaced: 1, linksLeft: 0 });
    expect((await contentOf("relink-team-page"))[0]).toMatchObject({ type: "mention", props: { pageId: "relink-team-copy" } });
  });

  it("takes the request only from someone who may import into the space, and queues one run per space", async () => {
    await expect(withAuthorizedTenant(memberCtx, (tx) => requestNotionRelink(tx, memberCtx, "workspace"))).rejects.toThrow(/workspace admins/i);
    await expect(withAuthorizedTenant(memberCtx, (tx) => requestNotionRelink(tx, memberCtx, { team: teamId }))).rejects.toThrow();
    const first = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    const second = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    expect(second.importRunId).toBe(first.importRunId);
    // Another person can't read the run.
    await expect(withAuthorizedTenant(memberCtx, (tx) => getNotionRelinkRun(tx, first.importRunId))).rejects.toThrow(/not found/i);
  });

  it("fails the run with a clear message when collab can't be reached, and changes nothing", async () => {
    const { importRunId } = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    let calls = 0;
    await runNotionRelinkTick(
      deps(
        {
          applyRelink: async () => {
            calls++;
            throw new TypeError("fetch failed");
          },
        },
        [importRunId],
      ),
    );
    expect(calls).toBe(3);
    const run = await withAuthorizedTenant(ctx, (tx) => getNotionRelinkRun(tx, importRunId));
    expect(run.status).toBe("failed");
    expect(run.errors[0]!.error).toMatch(/collaboration server/);
    expect((await contentOf("relink-hub")).filter((n) => n.type === "mention")).toHaveLength(0);
  });

  it("writes the backlink when collab made the edit but the answer was lost, and the retry finds nothing left", async () => {
    const { importRunId } = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    let calls = 0;
    await runNotionRelinkTick(
      deps(
        {
          applyRelink: async (input) => {
            calls++;
            const result = await applyInProcess(input);
            if (calls === 1) throw new Error("The operation was aborted due to timeout");
            return result;
          },
        },
        [importRunId],
      ),
    );
    const run = await withAuthorizedTenant(ctx, (tx) => getNotionRelinkRun(tx, importRunId));
    expect(run.status).toBe("completed");
    expect((await contentOf("relink-hub")).filter((n) => n.type === "mention")).toHaveLength(2);
    const links = await admin.select().from(schema.link).where(and(eq(schema.link.fromId, "relink-hub"), eq(schema.link.kind, "mention")));
    expect(links.map((l) => l.toId).sort()).toEqual(["relink-guide", "relink-zipped"]);
  });

  it("reports a page collab keeps failing on and still fixes the other pages", async () => {
    await addPage("relink-second", "Second", {}, [{ type: "paragraph", content: [link(`https://www.notion.so/${hex(GUIDE)}`, "guide")] }]);
    const { importRunId } = await withAuthorizedTenant(ctx, (tx) => requestNotionRelink(tx, ctx, "workspace"));
    await runNotionRelinkTick(
      deps(
        {
          applyRelink: async (input) => {
            if (input.pageId === "relink-hub") throw new CollabRelinkError(500, "Relink failed");
            return applyInProcess(input);
          },
        },
        [importRunId],
      ),
    );
    const run = await withAuthorizedTenant(ctx, (tx) => getNotionRelinkRun(tx, importRunId));
    expect(run.status).toBe("completed");
    expect(run.errors).toEqual([{ page: "Tech space", pageId: "relink-hub", error: "Links not changed: Relink failed (500)" }]);
    expect(run.counts).toMatchObject({ pagesChanged: 1, linksReplaced: 1 });
    expect((await contentOf("relink-second"))[0]).toMatchObject({ type: "mention", props: { pageId: "relink-guide" } });
  });
});
