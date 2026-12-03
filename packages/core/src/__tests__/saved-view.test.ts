import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, schema, eq } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject } from "../project";
import { getOrCreateDefaultTableView, listSavedViews, updateSavedViewConfig, normalizeTableViewConfig, DEFAULT_TABLE_VIEW_CONFIG } from "../saved-view";
import { withAuthorizedTenant } from "../permissions";
import { id } from "../ids";

describe("saved views", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-view-org";
  const userId = "test-view-user";
  const teamId = "test-view-team";

  beforeEach(async () => {
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.userId, userId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));

    await admin.insert(schema.organization).values({ id: orgId, name: "Test View Org", slug: orgId });
    await admin.insert(schema.user).values({ id: userId, name: "Test User", email: `${userId}@example.com` });
    await admin.insert(schema.member).values({ id: id("mem"), organizationId: orgId, userId, role: "member" });
    await admin.insert(schema.team).values({ id: teamId, organizationId: orgId, name: "Test Team" });
    // The fixture user must belong to the team that owns the project, or
    // team-scoped RLS (packages/db/rls.sql) hides it from them.
    await admin.insert(schema.teamMember).values({ id: `tmem-${teamId}-${userId}`, teamId, userId, membershipKey: `${teamId}:${userId}` });
  });

  afterAll(async () => {
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.userId, userId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await adminClient.end();
  });

  it("creates exactly one default table view per board even when called repeatedly", async () => {
    const { boardId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "view1", name: "V1", actorUserId: userId }),
    );

    const first = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      getOrCreateDefaultTableView(tx, boardId, userId),
    );
    const second = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      getOrCreateDefaultTableView(tx, boardId, userId),
    );

    expect(second.id).toBe(first.id);
    expect(first.config).toEqual(DEFAULT_TABLE_VIEW_CONFIG);

    const views = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => listSavedViews(tx, boardId));
    expect(views).toHaveLength(1);
  });

  it("persists grouping/sorting changes", async () => {
    const { boardId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "view2", name: "V2", actorUserId: userId }),
    );
    const view = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      getOrCreateDefaultTableView(tx, boardId, userId),
    );

    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      updateSavedViewConfig(tx, view.id, {
        groupBy: "assignee",
        swimlaneBy: "none",
        sort: [{ field: "priority", direction: "desc" }],
        filters: [],
        statusOrder: [],
      }),
    );

    const [updated] = await admin.select().from(schema.savedView).where(eq(schema.savedView.id, view.id));
    expect(updated?.config).toEqual({
      groupBy: "assignee",
      swimlaneBy: "none",
      sort: [{ field: "priority", direction: "desc" }],
      filters: [],
      statusOrder: [],
    });
  });

  it("upgrades a legacy {sortBy, sortDir} config to the current {sort, filters} shape", () => {
    expect(normalizeTableViewConfig({ groupBy: "column", sortBy: "priority", sortDir: "desc" })).toEqual({
      groupBy: "column",
      swimlaneBy: "none",
      sort: [{ field: "priority", direction: "desc" }],
      filters: [],
      statusOrder: [],
    });
    // The legacy "rank" sortBy value becomes "manual" — see saved-view.ts's SortField doc comment.
    expect(normalizeTableViewConfig({ groupBy: "column", sortBy: "rank", sortDir: "asc" })).toEqual({
      groupBy: "column",
      swimlaneBy: "none",
      sort: [{ field: "manual", direction: "asc" }],
      filters: [],
      statusOrder: [],
    });
  });

  it("passes an already-current config through unchanged, and defaults a missing/empty one", () => {
    const current = {
      groupBy: "assignee" as const,
      swimlaneBy: "assignee" as const,
      sort: [{ field: "points" as const, direction: "asc" as const }],
      filters: [],
      statusOrder: [],
    };
    expect(normalizeTableViewConfig(current)).toEqual(current);
    expect(normalizeTableViewConfig(null)).toEqual(DEFAULT_TABLE_VIEW_CONFIG);
    expect(normalizeTableViewConfig({})).toEqual(DEFAULT_TABLE_VIEW_CONFIG);
  });
});
