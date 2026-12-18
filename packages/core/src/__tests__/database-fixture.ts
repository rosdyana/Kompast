import { schema, eq } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { id } from "../ids";

/**
 * Shared fixture for the database tests: one org, one team (A) with alice, bob and carol, a second
 * team (B) with dave, and erin, a workspace member in no team. Every id is namespaced by `prefix`
 * (vitest runs files in parallel on one Postgres).
 */
export function databaseFixture(prefix: string) {
  const env = loadEnv();
  const client = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(client);
  const orgId = `test-${prefix}-org`;
  const teamA = `test-${prefix}-team-a`;
  const teamB = `test-${prefix}-team-b`;
  const u = (n: string) => `test-${prefix}-${n}`;
  const ids = { alice: u("alice"), bob: u("bob"), carol: u("carol"), dave: u("dave"), erin: u("erin"), outsider: u("outsider") };
  const ctxOf = (userId: string) => ({ userId, organizationId: orgId });

  async function cleanup() {
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    for (const uid of Object.values(ids)) await admin.delete(schema.user).where(eq(schema.user.id, uid));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  async function setup() {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: `${prefix} Org`, slug: orgId });
    await admin.insert(schema.user).values(Object.entries(ids).map(([name, uid]) => ({ id: uid, name: name[0]!.toUpperCase() + name.slice(1), email: `${uid}@example.com` })));
    // `outsider` is a user who is not a member of the workspace at all.
    await admin.insert(schema.member).values(
      Object.entries(ids)
        .filter(([name]) => name !== "outsider")
        .map(([, uid]) => ({ id: id("mem"), organizationId: orgId, userId: uid, role: "member" })),
    );
    await admin.insert(schema.team).values([
      { id: teamA, organizationId: orgId, name: "Team A" },
      { id: teamB, organizationId: orgId, name: "Team B" },
    ]);
    const tm = (teamId: string, userId: string) => ({ id: `tmem-${teamId}-${userId}`, teamId, userId, membershipKey: `${teamId}:${userId}` });
    await admin.insert(schema.teamMember).values([tm(teamA, ids.alice), tm(teamA, ids.bob), tm(teamA, ids.carol), tm(teamB, ids.dave)]);
  }

  return { admin, client, orgId, teamA, teamB, ids, ctxOf, setup, cleanup, close: () => client.end() };
}
