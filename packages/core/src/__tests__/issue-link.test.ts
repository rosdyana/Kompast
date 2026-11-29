import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject } from "../project";
import { createIssue } from "../issue";
import { linkIssues, listIssueLinks, listIssueLinksDetailed, unlinkIssue } from "../issue-link";
import { withAuthorizedTenant } from "../permissions";
import { id } from "../ids";

describe("issue links", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-ilink-org";
  const userId = "test-ilink-user";
  const teamId = "test-ilink-team";
  const ctx = { userId, organizationId: orgId };
  const otherUserId = "test-ilink-other";
  const otherTeamId = "test-ilink-team-2";
  const otherCtx = { userId: otherUserId, organizationId: orgId };

  async function cleanup() {
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.user).where(eq(schema.user.id, otherUserId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "Test Issue Link Org", slug: orgId });
    await admin.insert(schema.user).values({ id: userId, name: "User", email: `${userId}@example.com` });
    await admin.insert(schema.member).values({ id: id("mem"), organizationId: orgId, userId, role: "member" });
    await admin.insert(schema.team).values({ id: teamId, organizationId: orgId, name: "Test Team" });
    // The fixture user must belong to the team that owns the project, or
    // team-scoped RLS (packages/db/rls.sql) hides it from them.
    await admin.insert(schema.teamMember).values({ id: `tmem-${teamId}-${userId}`, teamId, userId, membershipKey: `${teamId}:${userId}` });
  });

  afterAll(async () => {
    await cleanup();
    await adminClient.end();
  });

  async function seedTwoIssues() {
    return withAuthorizedTenant(ctx, async (tx) => {
      const { projectId, issueTypes, statuses } = await createProject(tx, { organizationId: orgId, teamId, key: "ilnk", name: "Issue Link Test", actorUserId: userId });
      const a = await createIssue(tx, { organizationId: orgId, projectId, typeId: issueTypes[0]!.id, statusId: statuses[0]!.id, title: "Issue A", reporterId: userId });
      const b = await createIssue(tx, { organizationId: orgId, projectId, typeId: issueTypes[0]!.id, statusId: statuses[0]!.id, title: "Issue B", reporterId: userId });
      return { issueAId: a.issueId, issueBId: b.issueId };
    });
  }

  it("links two issues directionally and finds the link from either side", async () => {
    const { issueAId, issueBId } = await seedTwoIssues();

    await withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueBId, type: "blocks" }));

    const fromA = await withAuthorizedTenant(ctx, (tx) => listIssueLinks(tx, issueAId));
    expect(fromA).toHaveLength(1);
    expect(fromA[0]).toMatchObject({ fromIssueId: issueAId, toIssueId: issueBId, type: "blocks" });

    const fromB = await withAuthorizedTenant(ctx, (tx) => listIssueLinks(tx, issueBId));
    expect(fromB).toHaveLength(1);
    expect(fromB[0]?.fromIssueId).toBe(issueAId);
  });

  it("supports multiple link types between the same pair without conflict", async () => {
    const { issueAId, issueBId } = await seedTwoIssues();

    await withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueBId, type: "relates" }));
    await withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueBId, toIssueId: issueAId, type: "duplicates" }));

    const links = await withAuthorizedTenant(ctx, (tx) => listIssueLinks(tx, issueAId));
    expect(links.map((l) => l.type).sort()).toEqual(["duplicates", "relates"]);
  });

  it("unlinks, and a second unlink is not found", async () => {
    const { issueAId, issueBId } = await seedTwoIssues();
    const { linkId } = await withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueBId, type: "blocks" }));
    await withAuthorizedTenant(ctx, (tx) => unlinkIssue(tx, linkId));
    expect(await withAuthorizedTenant(ctx, (tx) => listIssueLinks(tx, issueAId))).toHaveLength(0);
    await expect(withAuthorizedTenant(ctx, (tx) => unlinkIssue(tx, linkId))).rejects.toThrow("Link not found");
  });

  it("rejects a self-link and an exact duplicate", async () => {
    const { issueAId, issueBId } = await seedTwoIssues();
    await expect(withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueAId, type: "relates" }))).rejects.toThrow("itself");
    await withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueBId, type: "relates" }));
    await expect(withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueBId, type: "relates" }))).rejects.toThrow("already linked");
  });

  it("reports direction from both sides and hides linked issues the caller can't see", async () => {
    const { issueAId, issueBId } = await seedTwoIssues();
    await withAuthorizedTenant(ctx, (tx) => linkIssues(tx, { fromIssueId: issueAId, toIssueId: issueBId, type: "blocks" }));

    const fromA = await withAuthorizedTenant(ctx, (tx) => listIssueLinksDetailed(tx, issueAId));
    expect(fromA).toMatchObject([{ type: "blocks", direction: "outward", issue: { id: issueBId, title: "Issue B", projectKey: "ilnk" } }]);
    const fromB = await withAuthorizedTenant(ctx, (tx) => listIssueLinksDetailed(tx, issueBId));
    expect(fromB).toMatchObject([{ type: "blocks", direction: "inward", issue: { id: issueAId } }]);

    // A second user in a second team links their own issue to A by raw id, which they can't see.
    await admin.insert(schema.user).values({ id: otherUserId, name: "Other", email: `${otherUserId}@example.com` });
    await admin.insert(schema.member).values({ id: id("mem"), organizationId: orgId, userId: otherUserId, role: "member" });
    await admin.insert(schema.team).values({ id: otherTeamId, organizationId: orgId, name: "Other Team" });
    await admin.insert(schema.teamMember).values({ id: `tmem-${otherTeamId}-${otherUserId}`, teamId: otherTeamId, userId: otherUserId, membershipKey: `${otherTeamId}:${otherUserId}` });
    const hiddenId = await withAuthorizedTenant(otherCtx, async (tx) => {
      const { projectId, issueTypes, statuses } = await createProject(tx, { organizationId: orgId, teamId: otherTeamId, key: "hidn", name: "Hidden", actorUserId: otherUserId });
      const c = await createIssue(tx, { organizationId: orgId, projectId, typeId: issueTypes[0]!.id, statusId: statuses[0]!.id, title: "Hidden C", reporterId: otherUserId });
      return c.issueId;
    });
    await expect(withAuthorizedTenant(otherCtx, (tx) => linkIssues(tx, { fromIssueId: hiddenId, toIssueId: issueAId, type: "relates" }))).rejects.toThrow("Issue not found");

    // A link written directly (as the importer's admin path could) still doesn't surface the hidden issue to A's viewer.
    await admin.insert(schema.issueLink).values({ id: id("ilink"), fromIssueId: hiddenId, toIssueId: issueAId, type: "relates" });
    const visibleFromA = await withAuthorizedTenant(ctx, (tx) => listIssueLinksDetailed(tx, issueAId));
    expect(visibleFromA.map((l) => l.issue.id)).toEqual([issueBId]);
  });
});
