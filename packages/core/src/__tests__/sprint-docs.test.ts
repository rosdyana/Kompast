import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq, inArray } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject, setSprintMinutesTemplate, setSprintRetroTemplate } from "../project";
import { createPage, getSprintMinutesPage, movePage, archivePage, permanentlyDeletePage, PageSpaceError } from "../page";
import { duplicatePageTree } from "../page-duplicate";
import { withAuthorizedTenant } from "../permissions";
import { UserFacingError } from "../errors";
import { id } from "../ids";
import { createSprint, getSprintRetroPage, getOrCreateSprintRetroPage, deleteSprint } from "../sprint";
import { setSprintDocsParent, getSprintDocsParent, resolveSprintDocsParentId } from "../sprint-docs";

describe("sprint docs location", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-sdocs-org";
  const aliceId = "test-sdocs-alice"; // in team1 + team2
  const bobId = "test-sdocs-bob"; // workspace member, in team2 only
  const team1 = "test-sdocs-team1";
  const team2 = "test-sdocs-team2";
  const alice = { userId: aliceId, organizationId: orgId };
  const bob = { userId: bobId, organizationId: orgId };

  async function cleanup() {
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    await admin.delete(schema.user).where(inArray(schema.user.id, [aliceId, bobId]));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  let projectId: string;
  let boardId: string;
  let otherProjectId: string;
  let key: string;

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "SDocs Org", slug: orgId });
    await admin.insert(schema.user).values([
      { id: aliceId, name: "Alice", email: `${aliceId}@example.com` },
      { id: bobId, name: "Bob", email: `${bobId}@example.com` },
    ]);
    await admin.insert(schema.member).values([
      { id: id("mem"), organizationId: orgId, userId: aliceId, role: "member" },
      { id: id("mem"), organizationId: orgId, userId: bobId, role: "member" },
    ]);
    await admin.insert(schema.team).values([
      { id: team1, organizationId: orgId, name: "Team 1" },
      { id: team2, organizationId: orgId, name: "Team 2" },
    ]);
    await admin.insert(schema.teamMember).values([
      { id: `tm-${team1}-${aliceId}`, teamId: team1, userId: aliceId, membershipKey: `${team1}:${aliceId}` },
      { id: `tm-${team2}-${aliceId}`, teamId: team2, userId: aliceId, membershipKey: `${team2}:${aliceId}` },
      { id: `tm-${team2}-${bobId}`, teamId: team2, userId: bobId, membershipKey: `${team2}:${bobId}` },
    ]);
    const p = await withAuthorizedTenant(alice, (tx) => createProject(tx, { organizationId: orgId, teamId: team1, key: "kpt", name: "Main", actorUserId: aliceId }));
    projectId = p.projectId;
    boardId = p.boardId;
    const o = await withAuthorizedTenant(alice, (tx) => createProject(tx, { organizationId: orgId, teamId: team1, key: "oth", name: "Other", actorUserId: aliceId }));
    otherProjectId = o.projectId;
    const [row] = await admin.select({ key: schema.project.key }).from(schema.project).where(eq(schema.project.id, projectId));
    key = row!.key;
  });

  afterAll(async () => {
    await cleanup();
    await adminClient.end();
  });

  const mk = (opts: { title: string; projectId?: string; teamId?: string; privateOwnerId?: string; parentPageId?: string; type?: "doc" | "template" }) =>
    withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, actorUserId: aliceId, ...opts }));
  const setParent = (pageId: string | null) => withAuthorizedTenant(alice, (tx) => setSprintDocsParent(tx, { projectId, pageId }));
  const newSprint = (number: number) => withAuthorizedTenant(alice, (tx) => createSprint(tx, { organizationId: orgId, boardId, number, actorUserId: aliceId }));
  const pageRow = async (pageId: string) => (await admin.select().from(schema.page).where(eq(schema.page.id, pageId)))[0]!;
  const docsOf = async (sprintId: string) => {
    const minutes = await withAuthorizedTenant(alice, (tx) => getSprintMinutesPage(tx, sprintId));
    const retro = await withAuthorizedTenant(alice, (tx) => getSprintRetroPage(tx, sprintId));
    return { minutes: minutes!, retro: retro! };
  };

  it("unset: docs land at the project root, unprefixed, and carry the marker", async () => {
    const { sprintId } = await newSprint(1);
    const { minutes, retro } = await docsOf(sprintId);
    for (const p of [minutes, retro]) {
      expect(p.parentPageId).toBeNull();
      expect(p.projectId).toBe(projectId);
      expect(p.sprintDocProjectId).toBe(projectId);
    }
    expect(minutes.title).toBe("Sprint 1 — Sprint Action");
    expect(retro.title).toBe("Sprint 1 — Retrospective");
    expect(await withAuthorizedTenant(alice, (tx) => getSprintDocsParent(tx, projectId))).toEqual({ status: "default" });
  });

  it("a Workspace parent receives both docs, with the project key in the title", async () => {
    const parent = await mk({ title: "Sprint" });
    await setParent(parent.id);
    const { sprintId } = await newSprint(12);
    const { minutes, retro } = await docsOf(sprintId);
    for (const p of [minutes, retro]) {
      expect(p.parentPageId).toBe(parent.id);
      expect(p.projectId).toBeNull();
      expect(p.teamId).toBeNull();
      expect(p.sprintDocProjectId).toBe(projectId);
    }
    expect(minutes.title).toBe(`${key} · Sprint 12 — Sprint Action`);
    expect(retro.title).toBe(`${key} · Sprint 12 — Retrospective`);
    const status = await withAuthorizedTenant(alice, (tx) => getSprintDocsParent(tx, projectId));
    expect(status.status).toBe("ok");
  });

  it("a parent in the same project keeps titles unprefixed", async () => {
    const parent = await mk({ title: "Sprints", projectId });
    await setParent(parent.id);
    const { sprintId } = await newSprint(2);
    const { minutes, retro } = await docsOf(sprintId);
    expect(minutes.parentPageId).toBe(parent.id);
    expect(minutes.projectId).toBe(projectId);
    expect(minutes.title).toBe("Sprint 2 — Sprint Action");
    expect(retro.title).toBe("Sprint 2 — Retrospective");
  });

  it("the project's own team space is eligible", async () => {
    const parent = await mk({ title: "Team sprints", teamId: team1 });
    await setParent(parent.id);
    const { sprintId } = await newSprint(3);
    const { minutes } = await docsOf(sprintId);
    expect(minutes.parentPageId).toBe(parent.id);
    expect(minutes.teamId).toBe(team1);
    expect(minutes.title).toBe(`${key} · Sprint 3 — Sprint Action`);
  });

  it("with templates configured, content still comes from the template", async () => {
    const minutesTpl = await mk({ title: "Minutes tpl", projectId, type: "template" });
    const retroTpl = await mk({ title: "Retro tpl", projectId, type: "template" });
    await admin.insert(schema.ydocState).values([
      { pageId: minutesTpl.id, state: Buffer.from("minutes-state") },
      { pageId: retroTpl.id, state: Buffer.from("retro-state") },
    ]);
    await withAuthorizedTenant(alice, async (tx) => {
      await setSprintMinutesTemplate(tx, projectId, minutesTpl.id);
      await setSprintRetroTemplate(tx, projectId, retroTpl.id);
    });
    const parent = await mk({ title: "Sprint" });
    await setParent(parent.id);
    const { sprintId } = await newSprint(4);
    const { minutes, retro } = await docsOf(sprintId);
    expect(minutes.parentPageId).toBe(parent.id);
    expect(retro.parentPageId).toBe(parent.id);
    expect(minutes.sprintDocProjectId).toBe(projectId);
    expect(retro.sprintDocProjectId).toBe(projectId);
    expect(minutes.title).toBe(`${key} · Sprint 4 — Sprint Action`);
    const [m] = await admin.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, minutes.id));
    const [r] = await admin.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, retro.id));
    expect(Buffer.from(m!.state).toString()).toBe("minutes-state");
    expect(Buffer.from(r!.state).toString()).toBe("retro-state");
  });

  describe("eligibility", () => {
    const refused = async (pageId: string, message: RegExp) => {
      const err = await setParent(pageId).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserFacingError);
      expect((err as Error).message).toMatch(message);
      const [row] = await admin.select({ p: schema.project.sprintDocsParentPageId }).from(schema.project).where(eq(schema.project.id, projectId));
      expect(row!.p).toBeNull();
    };

    it("refuses a private page", async () => refused((await mk({ title: "Mine", privateOwnerId: aliceId })).id, /Private/));
    it("refuses a restricted page", async () => {
      const page = await mk({ title: "Locked" });
      await admin.insert(schema.pagePermission).values({ id: id("pageperm"), pageId: page.id, subjectType: "user", subjectId: aliceId, role: "full" });
      await refused(page.id, /restricted/i);
    });
    it("refuses an archived page", async () => {
      const page = await mk({ title: "Old" });
      await withAuthorizedTenant(alice, (tx) => archivePage(tx, page.id));
      await refused(page.id, /trash/);
    });
    it("refuses another team's page", async () => refused((await mk({ title: "T2", teamId: team2 })).id, /another project or team/));
    it("refuses another project's page", async () => refused((await mk({ title: "P2", projectId: otherProjectId })).id, /another project or team/));
    it("refuses a missing page", async () => refused("page_nope", /doesn't exist/));
    it("null clears", async () => {
      const page = await mk({ title: "Sprint" });
      await setParent(page.id);
      await setParent(null);
      expect(await withAuthorizedTenant(alice, (tx) => resolveSprintDocsParentId(tx, projectId))).toBeNull();
    });
  });

  describe("falls back to the project root when the parent goes stale", () => {
    const expectRootFallback = async () => {
      const status = await withAuthorizedTenant(alice, (tx) => getSprintDocsParent(tx, projectId));
      expect(status.status).toBe("unavailable");
      const { sprintId } = await newSprint(7);
      const { minutes, retro } = await docsOf(sprintId);
      expect(minutes.parentPageId).toBeNull();
      expect(minutes.projectId).toBe(projectId);
      expect(minutes.title).toBe("Sprint 7 — Sprint Action");
      expect(retro.parentPageId).toBeNull();
      // Lazy retro path for a sprint without one still succeeds.
      await admin.update(schema.sprint).set({ retroPageId: null }).where(eq(schema.sprint.id, sprintId));
      const lazy = await withAuthorizedTenant(alice, (tx) => getOrCreateSprintRetroPage(tx, sprintId, aliceId));
      expect(lazy.parentPageId).toBeNull();
      expect(lazy.projectId).toBe(projectId);
    };

    it("archived", async () => {
      const parent = await mk({ title: "Sprint" });
      await setParent(parent.id);
      await withAuthorizedTenant(alice, (tx) => archivePage(tx, parent.id));
      await expectRootFallback();
    });
    it("deleted", async () => {
      const parent = await mk({ title: "Sprint" });
      await setParent(parent.id);
      await withAuthorizedTenant(alice, (tx) => permanentlyDeletePage(tx, parent.id));
      await expectRootFallback();
    });
    it("restricted", async () => {
      const parent = await mk({ title: "Sprint" });
      await setParent(parent.id);
      await admin.insert(schema.pagePermission).values({ id: id("pageperm"), pageId: parent.id, subjectType: "user", subjectId: aliceId, role: "full" });
      await expectRootFallback();
    });
  });

  describe("move guard", () => {
    async function seed() {
      const parent = await mk({ title: "Sprint" });
      await setParent(parent.id);
      const { sprintId } = await newSprint(9);
      const { minutes } = await docsOf(sprintId);
      return { parent, minutes, sprintId };
    }
    const toPrivate = (userCtx: typeof alice, pageId: string) =>
      withAuthorizedTenant(userCtx, (tx) => movePage(tx, pageId, { parentPageId: null, space: { privateOwnerId: userCtx.userId } }));
    const toTeam = (userCtx: typeof alice, pageId: string, teamId: string) =>
      withAuthorizedTenant(userCtx, (tx) => movePage(tx, pageId, { parentPageId: null, space: { teamId } }));

    it("refuses Private and other teams for the sprint doc and for a parent containing it, by a project member", async () => {
      const { parent, minutes } = await seed();
      for (const target of [minutes, parent]) {
        await expect(toPrivate(alice, target.id)).rejects.toThrow(PageSpaceError);
        await expect(toPrivate(alice, target.id)).rejects.toThrow(/sprint's docs/);
        await expect(toTeam(alice, target.id, team2)).rejects.toThrow(PageSpaceError);
      }
      expect((await pageRow(minutes.id)).privateOwnerId).toBeNull();
    });

    it("refuses the same for a workspace member outside the project's team who sees the doc only through Workspace", async () => {
      const { parent, minutes } = await seed();
      // Bob can see and edit it (Workspace) but not the project/sprint.
      const seen = await withAuthorizedTenant(bob, (tx) => tx.select({ id: schema.page.id }).from(schema.page).where(eq(schema.page.id, minutes.id)));
      expect(seen).toHaveLength(1);
      for (const target of [minutes, parent]) {
        await expect(toPrivate(bob, target.id)).rejects.toThrow(/sprint's docs/);
        await expect(toTeam(bob, target.id, team2)).rejects.toThrow(/sprint's docs/);
      }
    });

    it("allows the project's space, its team space and the Workspace", async () => {
      const { parent } = await seed();
      await withAuthorizedTenant(alice, (tx) => movePage(tx, parent.id, { parentPageId: null, space: { projectId } }));
      expect((await pageRow(parent.id)).projectId).toBe(projectId);
      await toTeam(alice, parent.id, team1);
      expect((await pageRow(parent.id)).teamId).toBe(team1);
      await withAuthorizedTenant(alice, (tx) => movePage(tx, parent.id, { parentPageId: null, space: {} }));
      expect((await pageRow(parent.id)).teamId).toBeNull();
    });

    it("refuses another project's space", async () => {
      const { parent } = await seed();
      await expect(withAuthorizedTenant(alice, (tx) => movePage(tx, parent.id, { parentPageId: null, space: { projectId: otherProjectId } }))).rejects.toThrow(/sprint's docs/);
    });

    it("a user's duplicate carries no marker and can go Private", async () => {
      const { minutes } = await seed();
      const { page } = await withAuthorizedTenant(alice, (tx) => duplicatePageTree(tx, minutes.id, alice));
      expect((await pageRow(page.id)).sprintDocProjectId).toBeNull();
      await toPrivate(alice, page.id);
      expect((await pageRow(page.id)).privateOwnerId).toBe(aliceId);
    });

    it("deleteSprint clears the marker", async () => {
      const { sprintId, minutes } = await seed();
      const { retro } = await docsOf(sprintId);
      await withAuthorizedTenant(alice, (tx) => deleteSprint(tx, { sprintId, actorId: aliceId, origin: "user", issues: "backlog" } as Parameters<typeof deleteSprint>[1]));
      expect((await pageRow(minutes.id)).sprintDocProjectId).toBeNull();
      expect((await pageRow(retro.id)).sprintDocProjectId).toBeNull();
    });
  });
});
