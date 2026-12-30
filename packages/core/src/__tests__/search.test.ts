import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject } from "../project";
import { createIssue } from "../issue";
import { resolveIssueRef, searchPages, searchPeople, searchWorkspace } from "../search";
import { withAuthorizedTenant } from "../permissions";
import { id } from "../ids";

describe("search", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-search-org";
  const otherOrgId = "test-search-other-org";
  const userId = "test-search-user";
  const otherUserId = "test-search-other-user";
  const teamId = "test-search-team";
  const otherTeamId = "test-search-other-team";

  async function cleanup() {
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.project).where(eq(schema.project.organizationId, otherOrgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, otherOrgId));
    await admin.delete(schema.member).where(eq(schema.member.userId, userId));
    await admin.delete(schema.member).where(eq(schema.member.userId, otherUserId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.user).where(eq(schema.user.id, otherUserId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, otherOrgId));
  }

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values([
      { id: orgId, name: "Search Org", slug: orgId },
      { id: otherOrgId, name: "Other Org", slug: otherOrgId },
    ]);
    await admin.insert(schema.user).values([
      { id: userId, name: "Rani Adyatma", email: `${userId}@example.com` },
      { id: otherUserId, name: "Budi Santoso", email: `${otherUserId}@example.com` },
    ]);
    await admin.insert(schema.member).values([
      { id: id("mem"), organizationId: orgId, userId, role: "member" },
      { id: id("mem"), organizationId: otherOrgId, userId: otherUserId, role: "member" },
    ]);
    await admin.insert(schema.team).values([
      { id: teamId, organizationId: orgId, name: "Test Team" },
      { id: otherTeamId, organizationId: otherOrgId, name: "Other Test Team" },
    ]);
    // Each user belongs to their own org's team, or team-scoped RLS hides the projects they create.
    await admin.insert(schema.teamMember).values([
      { id: `tmem-${teamId}`, teamId, userId, membershipKey: `${teamId}:${userId}` },
      { id: `tmem-${otherTeamId}`, teamId: otherTeamId, userId: otherUserId, membershipKey: `${otherTeamId}:${otherUserId}` },
    ]);
  });

  afterAll(async () => {
    await cleanup();
    await adminClient.end();
  });

  it("finds issues by a substring of the title, scoped to the caller's org", async () => {
    const { projectId, boardId, issueTypes, statuses } = await withAuthorizedTenant(
      { userId, organizationId: orgId },
      (tx) => createProject(tx, { organizationId: orgId, teamId, key: "srch", name: "Search Test", actorUserId: userId }),
    );
    void boardId;

    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, {
        organizationId: orgId,
        projectId,
        typeId: issueTypes[0]!.id,
        statusId: statuses[0]!.id,
        title: "Fix flaky checkout button",
        reporterId: userId,
      }),
    );

    const { projectId: otherProjectId, issueTypes: otherTypes, statuses: otherStatuses } = await withAuthorizedTenant(
      { userId: otherUserId, organizationId: otherOrgId },
      (tx) => createProject(tx, { organizationId: otherOrgId, teamId: otherTeamId, key: "othr", name: "Other Project", actorUserId: otherUserId }),
    );
    await withAuthorizedTenant({ userId: otherUserId, organizationId: otherOrgId }, (tx) =>
      createIssue(tx, {
        organizationId: otherOrgId,
        projectId: otherProjectId,
        typeId: otherTypes[0]!.id,
        statusId: otherStatuses[0]!.id,
        title: "Checkout button also broken here",
        reporterId: otherUserId,
      }),
    );

    const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      searchWorkspace(tx, orgId, "checkout"),
    );

    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.title).toBe("Fix flaky checkout button");
  });

  it("finds an issue by its exact key", async () => {
    const { projectId, issueTypes, statuses } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "keyt", name: "Key Test", actorUserId: userId }),
    );
    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, {
        organizationId: orgId,
        projectId,
        typeId: issueTypes[0]!.id,
        statusId: statuses[0]!.id,
        title: "Totally unrelated title",
        reporterId: userId,
      }),
    );

    const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      searchWorkspace(tx, orgId, "KEYT-1"),
    );

    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.title).toBe("Totally unrelated title");
  });

  it("finds people by name, scoped to members of the caller's org", async () => {
    const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      searchWorkspace(tx, orgId, "budi"),
    );
    expect(result.people).toHaveLength(0);

    const own = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => searchWorkspace(tx, orgId, "rani"));
    expect(own.people).toHaveLength(1);
    expect(own.people[0]?.name).toBe("Rani Adyatma");
  });

  it("returns nothing for a query shorter than 2 characters", async () => {
    const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => searchWorkspace(tx, orgId, "a"));
    expect(result.issues).toHaveLength(0);
    expect(result.people).toHaveLength(0);
  });

  describe("mention pickers", () => {
    const ctx = { userId, organizationId: orgId };

    it("searchPeople matches from one character, by name or email local part, ranked by where the name matches", async () => {
      const extra = [
        { id: "test-search-anita", name: "Anita Wijaya" },
        { id: "test-search-zaki", name: "Zaki Andika" },
      ];
      const drop = async () => {
        for (const u of extra) {
          await admin.delete(schema.member).where(eq(schema.member.userId, u.id));
          await admin.delete(schema.user).where(eq(schema.user.id, u.id));
        }
      };
      await drop();
      await admin.insert(schema.user).values(extra.map((u) => ({ ...u, email: `${u.id}@example.com` })));
      await admin.insert(schema.member).values(extra.map((u) => ({ id: id("mem"), organizationId: orgId, userId: u.id, role: "member" as const })));
      try {
        const names = async (q: string) => (await withAuthorizedTenant(ctx, (tx) => searchPeople(tx, orgId, q))).map((p) => p.name);
        // Name starts with "an", then a later word does, then "an" inside a word (alphabetical would be Anita, Rani, Zaki).
        expect(await names("an")).toEqual(["Anita Wijaya", "Zaki Andika", "Rani Adyatma"]);
        expect(await names("r")).toContain("Rani Adyatma");
        expect(await names("test-search-zaki")).toEqual(["Zaki Andika"]);
        // Every fixture email is @example.com: a piece of the domain matches no one.
        expect(await names("example")).toEqual([]);
        // Members of another org never show, and LIKE wildcards are literal.
        expect(await names("budi")).toEqual([]);
        expect(await names("%")).toEqual([]);
      } finally {
        await drop();
      }
    });

    it("searchPages returns only picker fields for visible, live pages", async () => {
      await admin.insert(schema.page).values([
        { id: "test-search-page-a", organizationId: orgId, rank: "a0", title: "Roadmap 2027" },
        { id: "test-search-page-b", organizationId: orgId, rank: "a0", title: "Old roadmap", archivedAt: new Date() },
        { id: "test-search-page-c", organizationId: orgId, rank: "a0", title: "Secret roadmap" },
        { id: "test-search-page-d", organizationId: orgId, rank: "a0", title: "Roadmap template", type: "template" },
        { id: "test-search-page-e", organizationId: orgId, rank: "a0", title: "Team roadmap", teamId },
      ]);
      // Restricted to someone else: the caller (a plain member) can't view it.
      await admin.insert(schema.pagePermission).values({ id: id("pp"), pageId: "test-search-page-c", subjectType: "user", subjectId: otherUserId, role: "view" });

      const hits = await withAuthorizedTenant(ctx, (tx) => searchPages(tx, ctx, "roadmap"));
      expect(hits.map((p) => p.id).sort()).toEqual(["test-search-page-a", "test-search-page-d", "test-search-page-e"]);
      expect(Object.keys(hits[0]!).sort()).toEqual(["icon", "id", "title"]);

      const excluded = await withAuthorizedTenant(ctx, (tx) => searchPages(tx, ctx, "roadmap", { excludePageId: "test-search-page-a" }));
      expect(excluded.map((p) => p.id).sort()).toEqual(["test-search-page-d", "test-search-page-e"]);
    });
  });

  describe("resolveIssueRef", () => {
    const ctx = { userId, organizationId: orgId };

    async function projectWithIssue() {
      const { projectId, issueTypes, statuses } = await withAuthorizedTenant(ctx, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key: "rslv", name: "Resolve Test", actorUserId: userId }),
      );
      const { issueId } = await withAuthorizedTenant(ctx, (tx) =>
        createIssue(tx, { organizationId: orgId, projectId, typeId: issueTypes[0]!.id, statusId: statuses[0]!.id, title: "Paste me", reporterId: userId }),
      );
      return { projectId, issueId };
    }

    it("resolves team + key + sequence to the issue, case-insensitively on the key", async () => {
      const { issueId } = await projectWithIssue();
      const ref = await withAuthorizedTenant(ctx, (tx) => resolveIssueRef(tx, { organizationId: orgId, teamId, projectKey: "rslv", keySeq: 1 }));
      expect(ref).toEqual({ issueId, projectKey: "RSLV", keySeq: 1, teamId, title: "Paste me" });
    });

    it("returns null for a missing sequence, the wrong team, or an archived issue", async () => {
      const { issueId } = await projectWithIssue();
      const resolve = (input: { teamId: string | null; keySeq: number }) =>
        withAuthorizedTenant(ctx, (tx) => resolveIssueRef(tx, { organizationId: orgId, projectKey: "RSLV", ...input }));
      expect(await resolve({ teamId, keySeq: 99 })).toBeNull();
      expect(await resolve({ teamId: null, keySeq: 1 })).toBeNull();
      await admin.update(schema.issue).set({ archivedAt: new Date() }).where(eq(schema.issue.id, issueId));
      expect(await resolve({ teamId, keySeq: 1 })).toBeNull();
    });

    it("returns null when the issue's project belongs to a team the caller isn't in", async () => {
      const { projectId } = await projectWithIssue();
      const hiddenTeamId = "test-search-hidden-team";
      await admin.insert(schema.team).values({ id: hiddenTeamId, organizationId: orgId, name: "Hidden Team" });
      await admin.update(schema.project).set({ teamId: hiddenTeamId }).where(eq(schema.project.id, projectId));
      const ref = await withAuthorizedTenant(ctx, (tx) => resolveIssueRef(tx, { organizationId: orgId, teamId: hiddenTeamId, projectKey: "RSLV", keySeq: 1 }));
      expect(ref).toBeNull();
    });
  });
});
