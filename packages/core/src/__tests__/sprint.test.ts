import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq, and } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject, setSprintMinutesTemplate, setSprintRetroTemplate } from "../project";
import { createIssue, archiveIssue } from "../issue";
import { createPage, getSprintMinutesPage } from "../page";
import { withAuthorizedTenant } from "../permissions";
import { id } from "../ids";
import {
  createSprint,
  listSprints,
  getSprint,
  listBacklogIssues,
  listSprintIssues,
  addIssueToSprint,
  removeIssueFromSprint,
  startSprint,
  completeSprint,
  getSprintReport,
  updateSprint,
  getSprintRetroPage,
  getOrCreateSprintRetroPage,
  reorderSprintIssue,
  deleteSprint,
} from "../sprint";

describe("sprint lifecycle", () => {
  const env = loadEnv();
  const adminClient = postgres(env.DATABASE_ADMIN_URL!, { max: 1 });
  const admin = drizzle(adminClient);

  const orgId = "test-sprint-org";
  const userId = "test-sprint-user";
  const teamId = "test-sprint-team";

  async function cleanup() {
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "Sprint Org", slug: orgId });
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

  const ctx = { userId, organizationId: orgId };

  async function seedProject() {
    return withAuthorizedTenant(ctx, (tx) => createProject(tx, { organizationId: orgId, teamId, key: "spr", name: "Sprint Test", actorUserId: userId }));
  }

  async function seedIssue(tx: Parameters<typeof createIssue>[0], projectId: string, typeId: string, statusId: string, storyPoints?: number) {
    const created = await createIssue(tx, { organizationId: orgId, projectId, typeId, statusId, title: "Issue", reporterId: userId, storyPoints });
    return created.issueId;
  }

  it("creates a sprint in the future state and lists it for its board", async () => {
    const { boardId } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1", cycle: "2w" }));

    const sprints = await withAuthorizedTenant(ctx, (tx) => listSprints(tx, boardId));
    expect(sprints).toHaveLength(1);
    expect(sprints[0]!.id).toBe(sprintId);
    expect(sprints[0]!.state).toBe("future");
  });

  it("auto-numbers sprints sequentially per board, independent of other boards", async () => {
    const { boardId } = await seedProject();
    const { sprintId: s1, number: n1 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint A" }));
    const { sprintId: s2, number: n2 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint B" }));
    expect(n1).toBe(1);
    expect(n2).toBe(2);
    expect(s1).not.toBe(s2);

    const { boardId: otherBoardId } = await withAuthorizedTenant(ctx, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "spr2", name: "Sprint Test 2", actorUserId: userId }),
    );
    const { number: otherN1 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId: otherBoardId, name: "Other Sprint" }));
    expect(otherN1).toBe(1);
  });

  it("an explicit starting number seeds the sequence for later auto-numbered sprints", async () => {
    const { boardId } = await seedProject();
    const { number: first } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, number: 42 }));
    const { number: second } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId }));
    expect(first).toBe(42);
    expect(second).toBe(43);
  });

  it("defaults a sprint's name to 'Sprint {number}' when no name is given", async () => {
    const { boardId } = await seedProject();
    const { sprintId, number } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId }));
    const sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.name).toBe(`Sprint ${number}`);
  });

  it("rejects an explicit number that collides with an existing sprint on the same board", async () => {
    const { boardId } = await seedProject();
    await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, number: 1 }));
    await expect(withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, number: 1 }))).rejects.toThrow();
  });

  it("updateSprint renames a sprint, and rejects an empty name", async () => {
    const { boardId } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Original" }));

    await withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, name: "Renamed" }));
    const sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.name).toBe("Renamed");

    await expect(withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, name: "   " }))).rejects.toThrow(/empty/i);
  });

  it("updateSprint edits dates before and after start, but not once closed", async () => {
    const { boardId } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId }));
    const start = new Date("2026-03-02T00:00:00Z");
    const end = new Date("2026-03-16T00:00:00Z");

    await withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, startAt: start, endAt: end }));
    let sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.startAt).toEqual(start);
    expect(sprint!.endAt).toEqual(end);

    await expect(withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, endAt: new Date("2026-03-01T00:00:00Z") }))).rejects.toThrow(/after the start/i);

    await withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId, actorId: userId }));
    const extended = new Date("2026-03-20T00:00:00Z");
    await withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, endAt: extended }));
    sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.state).toBe("active");
    expect(sprint!.endAt).toEqual(extended);
    expect(sprint!.startAt).toEqual(start);

    await expect(withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, endAt: null }))).rejects.toThrow(/both/i);

    await withAuthorizedTenant(ctx, (tx) => completeSprint(tx, { sprintId, actorId: userId }));
    await expect(withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, endAt: extended }))).rejects.toThrow(/completed/i);
    await withAuthorizedTenant(ctx, (tx) => updateSprint(tx, { sprintId, name: "Still renamable" }));
  });

  it("adds an issue to a sprint (out of the backlog) and back again", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const issueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 3));

    let backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
    expect(backlog.map((i) => i.id)).toContain(issueId);

    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueId));

    backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
    expect(backlog.map((i) => i.id)).not.toContain(issueId);

    const members = await withAuthorizedTenant(ctx, (tx) => listSprintIssues(tx, sprintId));
    expect(members.map((i) => i.id)).toEqual([issueId]);

    await withAuthorizedTenant(ctx, (tx) => removeIssueFromSprint(tx, issueId));
    backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
    expect(backlog.map((i) => i.id)).toContain(issueId);
  });

  it("leaves done-category issues out of the backlog", async () => {
    const { projectId, issueTypes, statuses } = await seedProject();
    const todo = statuses.find((s) => s.category === "todo")!;
    const done = statuses.find((s) => s.category === "done")!;
    const openIssue = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, todo.id));
    const doneIssue = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, done.id));

    const backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
    expect(backlog.map((i) => i.id)).toContain(openIssue);
    expect(backlog.map((i) => i.id)).not.toContain(doneIssue);
  });

  it("hides archived issues from both the backlog and a sprint's issue list (and so from its scope)", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const inBacklog = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 2));
    const inSprint = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 5));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, inSprint));

    await withAuthorizedTenant(ctx, async (tx) => {
      await archiveIssue(tx, inBacklog, { actorId: userId });
      await archiveIssue(tx, inSprint, { actorId: userId });
    });

    const backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
    expect(backlog.map((i) => i.id)).not.toContain(inBacklog);
    const members = await withAuthorizedTenant(ctx, (tx) => listSprintIssues(tx, sprintId));
    expect(members).toHaveLength(0);
    const report = await withAuthorizedTenant(ctx, (tx) => getSprintReport(tx, sprintId));
    expect(report.scopePoints).toBe(0);
  });

  it("logs a 'sprint' issue_history row only when an actor is given, for both add and remove", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const noActorIssueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id));
    const withActorIssueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id));

    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, noActorIssueId));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, withActorIssueId, { actorId: userId }));

    let noActorHistory = await admin.select().from(schema.issueHistory).where(eq(schema.issueHistory.issueId, noActorIssueId));
    expect(noActorHistory.filter((h) => h.field === "sprint")).toHaveLength(0);

    let withActorHistory = await admin.select().from(schema.issueHistory).where(eq(schema.issueHistory.issueId, withActorIssueId));
    expect(withActorHistory.find((h) => h.field === "sprint")).toMatchObject({
      actorId: userId,
      origin: "user",
      fromValue: null,
      toValue: sprintId,
    });

    await withAuthorizedTenant(ctx, (tx) => removeIssueFromSprint(tx, noActorIssueId));
    await withAuthorizedTenant(ctx, (tx) => removeIssueFromSprint(tx, withActorIssueId, { actorId: userId, origin: "automation", originClient: "automation:Test rule" }));

    noActorHistory = await admin.select().from(schema.issueHistory).where(eq(schema.issueHistory.issueId, noActorIssueId));
    expect(noActorHistory.filter((h) => h.field === "sprint")).toHaveLength(0);

    withActorHistory = await admin.select().from(schema.issueHistory).where(eq(schema.issueHistory.issueId, withActorIssueId));
    const removalRow = withActorHistory.filter((h) => h.field === "sprint").find((h) => h.toValue === null);
    expect(removalRow).toMatchObject({ origin: "automation", originClient: "automation:Test rule", fromValue: sprintId, toValue: null });
  });

  it("refuses to start a second sprint while one is already active on the same board", async () => {
    const { boardId } = await seedProject();
    const { sprintId: s1 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const { sprintId: s2 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 2" }));

    await withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId: s1, actorId: userId }));

    await expect(withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId: s2, actorId: userId }))).rejects.toThrow(/already has an active sprint/i);
  });

  it("starting a sprint marks its current issues plannedAtStart and snapshots scope", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1", cycle: "1w" }));
    const issueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 5));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueId));

    await withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId, actorId: userId }));

    const sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.state).toBe("active");
    expect(sprint!.startAt).toBeTruthy();
    expect(sprint!.endAt).toBeTruthy();

    const [membership] = await admin.select().from(schema.sprintIssue).where(eq(schema.sprintIssue.sprintId, sprintId));
    expect(membership!.plannedAtStart).toBe(true);

    const [snapshot] = await admin
      .select()
      .from(schema.sprintSnapshot)
      .where(eq(schema.sprintSnapshot.sprintId, sprintId));
    expect(snapshot!.kind).toBe("start");
    expect(snapshot!.scopePoints).toBe(5);
  });

  it("completing a sprint carries not-done issues to the backlog and reports velocity from done points", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));

    const doneIssueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[4]!.id, 3));
    const notDoneIssueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 2));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, doneIssueId));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, notDoneIssueId));
    await withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId, actorId: userId }));

    const result = await withAuthorizedTenant(ctx, (tx) => completeSprint(tx, { sprintId, actorId: userId }));
    expect(result).toEqual({ completedIssueCount: 1, completedPoints: 3, carriedIssueCount: 1, carriedPoints: 2, velocity: 3 });

    const sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.state).toBe("closed");

    const backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
    expect(backlog.map((i) => i.id)).toContain(notDoneIssueId);
    expect(backlog.map((i) => i.id)).not.toContain(doneIssueId);

    const [completeSnapshot] = await admin
      .select()
      .from(schema.sprintSnapshot)
      .where(and(eq(schema.sprintSnapshot.sprintId, sprintId), eq(schema.sprintSnapshot.kind, "complete")));
    expect(completeSnapshot!.completedPoints).toBe(3);
  });

  it("carries a not-done issue directly into the next sprint when carryToSprintId is given", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId: s1 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const { sprintId: s2 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 2" }));
    const issueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 1));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, s1, issueId));
    await withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId: s1, actorId: userId }));

    await withAuthorizedTenant(ctx, (tx) => completeSprint(tx, { sprintId: s1, actorId: userId, carryToSprintId: s2 }));

    const s2Members = await withAuthorizedTenant(ctx, (tx) => listSprintIssues(tx, s2));
    expect(s2Members.map((i) => i.id)).toEqual([issueId]);
  });

  it("getSprintReport reflects live scope/completion for an active sprint", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const issueA = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[4]!.id, 2));
    const issueB = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[2]!.id, 3));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueA));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueB));

    const report = await withAuthorizedTenant(ctx, (tx) => getSprintReport(tx, sprintId));
    expect(report).toEqual({ scopeIssueCount: 2, scopePoints: 5, completedIssueCount: 1, completedPoints: 2, remainingPoints: 3 });
  });

  it("creates a linked, titled minutes page from the project's template when actorUserId is given", async () => {
    const { projectId, boardId } = await seedProject();
    const template = await withAuthorizedTenant(ctx, (tx) => createPage(tx, { organizationId: orgId, projectId, title: "Sprint Minutes Template", type: "template", actorUserId: userId }));
    await withAuthorizedTenant(ctx, (tx) => setSprintMinutesTemplate(tx, projectId, template.id));

    const { sprintId, number } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, actorUserId: userId }));

    const minutes = await withAuthorizedTenant(ctx, (tx) => getSprintMinutesPage(tx, sprintId));
    expect(minutes).not.toBeNull();
    expect(minutes!.sprintId).toBe(sprintId);
    expect(minutes!.title).toBe(`Sprint ${number} — Sprint Action`);
  });

  it("falls back to a blank minutes page when the project has no template (actorUserId given); creates none at all when actorUserId is omitted", async () => {
    const { boardId: boardWithoutTemplate } = await seedProject();
    const { sprintId: s1, number: n1 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId: boardWithoutTemplate, actorUserId: userId }));
    const minutes1 = await withAuthorizedTenant(ctx, (tx) => getSprintMinutesPage(tx, s1));
    expect(minutes1).not.toBeNull();
    expect(minutes1!.sprintId).toBe(s1);
    expect(minutes1!.title).toBe(`Sprint ${n1} — Sprint Action`);

    const { projectId, boardId } = await withAuthorizedTenant(ctx, (tx) => createProject(tx, { organizationId: orgId, teamId, key: "sprg", name: "Sprint Test G", actorUserId: userId }));
    const template = await withAuthorizedTenant(ctx, (tx) => createPage(tx, { organizationId: orgId, projectId, title: "Sprint Minutes Template", type: "template", actorUserId: userId }));
    await withAuthorizedTenant(ctx, (tx) => setSprintMinutesTemplate(tx, projectId, template.id));
    const { sprintId: s2 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId })); // no actorUserId
    expect(await withAuthorizedTenant(ctx, (tx) => getSprintMinutesPage(tx, s2))).toBeNull();
  });

  it("falls back to a blank minutes page when the configured template page no longer exists", async () => {
    const { projectId, boardId } = await withAuthorizedTenant(ctx, (tx) => createProject(tx, { organizationId: orgId, teamId, key: "sprh", name: "Sprint Test H", actorUserId: userId }));
    await withAuthorizedTenant(ctx, (tx) => setSprintMinutesTemplate(tx, projectId, "nonexistent-template-page-id"));

    const { sprintId, number } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, actorUserId: userId }));

    const minutes = await withAuthorizedTenant(ctx, (tx) => getSprintMinutesPage(tx, sprintId));
    expect(minutes).not.toBeNull();
    expect(minutes!.title).toBe(`Sprint ${number} — Sprint Action`);
  });

  it("creates a linked, titled retrospective page (via sprint.retroPageId, not page.sprintId) from the project's template when actorUserId is given", async () => {
    const { projectId, boardId } = await seedProject();
    const template = await withAuthorizedTenant(ctx, (tx) =>
      createPage(tx, { organizationId: orgId, projectId, title: "Sprint Retrospective Template", type: "template", actorUserId: userId }),
    );
    await withAuthorizedTenant(ctx, (tx) => setSprintRetroTemplate(tx, projectId, template.id));

    const { sprintId, number } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, actorUserId: userId }));

    const retro = await withAuthorizedTenant(ctx, (tx) => getSprintRetroPage(tx, sprintId));
    expect(retro).not.toBeNull();
    expect(retro!.title).toBe(`Sprint ${number} — Retrospective`);
    expect(retro!.sprintId).toBeNull(); // linked via sprint.retroPageId, distinct from the Sprint Action doc's page.sprintId linkage

    const sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
    expect(sprint!.retroPageId).toBe(retro!.id);
  });

  it("falls back to a blank retrospective page when the project has no template; creates none at creation time when actorUserId is omitted", async () => {
    const { boardId: boardWithoutTemplate } = await seedProject();
    const { sprintId: s1, number: n1 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId: boardWithoutTemplate, actorUserId: userId }));
    const retro1 = await withAuthorizedTenant(ctx, (tx) => getSprintRetroPage(tx, s1));
    expect(retro1).not.toBeNull();
    expect(retro1!.title).toBe(`Sprint ${n1} — Retrospective`);

    const { sprintId: s2 } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId: boardWithoutTemplate })); // no actorUserId
    expect(await withAuthorizedTenant(ctx, (tx) => getSprintRetroPage(tx, s2))).toBeNull();
  });

  it("getOrCreateSprintRetroPage lazily backfills a retro page for a sprint that predates this feature (created with no actorUserId)", async () => {
    const { boardId } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId })); // no actorUserId — no retro page yet
    expect(await withAuthorizedTenant(ctx, (tx) => getSprintRetroPage(tx, sprintId))).toBeNull();

    const created = await withAuthorizedTenant(ctx, (tx) => getOrCreateSprintRetroPage(tx, sprintId, userId));
    expect(created.id).not.toBeNull();

    // Idempotent: a second call returns the same page rather than creating another.
    const again = await withAuthorizedTenant(ctx, (tx) => getOrCreateSprintRetroPage(tx, sprintId, userId));
    expect(again.id).toBe(created.id);
  });

  it("reorderSprintIssue moves an issue's manual review rank without touching the global issue.rank used by the backlog/board", async () => {
    const { projectId, boardId, issueTypes, statuses } = await seedProject();
    const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
    const issueA = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id));
    const issueB = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id));
    const issueC = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueA));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueB));
    await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueC));

    const bySprintRank = async () => {
      const rows = await admin
        .select({ issueId: schema.sprintIssue.issueId, rank: schema.sprintIssue.rank })
        .from(schema.sprintIssue)
        .where(eq(schema.sprintIssue.sprintId, sprintId));
      return rows.sort((a, b) => (a.rank! < b.rank! ? -1 : 1)).map((r) => r.issueId);
    };

    expect(await bySprintRank()).toEqual([issueA, issueB, issueC]);

    // Move C to the front.
    await withAuthorizedTenant(ctx, (tx) => reorderSprintIssue(tx, { sprintId, issueId: issueC, beforeIssueId: undefined, afterIssueId: issueA }));
    expect(await bySprintRank()).toEqual([issueC, issueA, issueB]);

    // The global issue.rank (backlog/board order) must be untouched by a sprint-review reorder.
    const globalRanks = await admin.select({ id: schema.issue.id, rank: schema.issue.rank }).from(schema.issue).where(eq(schema.issue.projectId, projectId));
    const originalOrder = [issueA, issueB, issueC];
    const sortedByGlobalRank = [...globalRanks].sort((a, b) => (a.rank < b.rank ? -1 : 1)).map((r) => r.id);
    expect(sortedByGlobalRank).toEqual(originalOrder);
  });

  describe("deleteSprint", () => {
    it("deletes an empty future sprint and archives (not hard-deletes) its linked minutes and retro pages", async () => {
      const { boardId } = await seedProject();
      const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1", actorUserId: userId }));
      const minutes = await withAuthorizedTenant(ctx, (tx) => getSprintMinutesPage(tx, sprintId));
      const sprintBefore = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
      const retroPageId = sprintBefore!.retroPageId!;
      expect(minutes).not.toBeNull();
      expect(retroPageId).toBeTruthy();

      await withAuthorizedTenant(ctx, (tx) => deleteSprint(tx, { sprintId, issues: "backlog", actorId: userId }));

      expect(await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId))).toBeNull();
      const [minutesRow] = await admin.select().from(schema.page).where(eq(schema.page.id, minutes!.id));
      expect(minutesRow).toBeDefined();
      expect(minutesRow!.archivedAt).not.toBeNull();
      expect(minutesRow!.sprintId).toBeNull();
      const [retroRow] = await admin.select().from(schema.page).where(eq(schema.page.id, retroPageId));
      expect(retroRow).toBeDefined();
      expect(retroRow!.archivedAt).not.toBeNull();
    });

    it("moves a future sprint's issues back to the backlog (not archived) and writes a 'sprint' history row", async () => {
      const { projectId, boardId, issueTypes, statuses } = await seedProject();
      const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
      const issueA = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 2));
      const issueB = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 3));
      await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueA));
      await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueB));

      await withAuthorizedTenant(ctx, (tx) => deleteSprint(tx, { sprintId, issues: "backlog", actorId: userId }));

      expect(await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId))).toBeNull();
      const backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
      expect(backlog.map((i) => i.id).sort()).toEqual([issueA, issueB].sort());

      for (const issueId of [issueA, issueB]) {
        const [row] = await admin.select().from(schema.issue).where(eq(schema.issue.id, issueId));
        expect(row!.sprintId).toBeNull();
        expect(row!.archivedAt).toBeNull();
        const history = await admin.select().from(schema.issueHistory).where(eq(schema.issueHistory.issueId, issueId));
        expect(history.find((h) => h.field === "sprint" && h.toValue === null)).toMatchObject({ actorId: userId, fromValue: sprintId });
      }
    });

    it("archives a future sprint's issues when issues is 'archive', clearing their sprint", async () => {
      const { projectId, boardId, issueTypes, statuses } = await seedProject();
      const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
      const issueId = await withAuthorizedTenant(ctx, (tx) => seedIssue(tx, projectId, issueTypes[0]!.id, statuses[0]!.id, 2));
      await withAuthorizedTenant(ctx, (tx) => addIssueToSprint(tx, sprintId, issueId));

      await withAuthorizedTenant(ctx, (tx) => deleteSprint(tx, { sprintId, issues: "archive", actorId: userId }));

      const [row] = await admin.select().from(schema.issue).where(eq(schema.issue.id, issueId));
      expect(row!.sprintId).toBeNull();
      expect(row!.archivedAt).not.toBeNull();
      const backlog = await withAuthorizedTenant(ctx, (tx) => listBacklogIssues(tx, projectId));
      expect(backlog.map((i) => i.id)).not.toContain(issueId);
    });

    it("refuses to delete an active sprint and leaves it in place", async () => {
      const { boardId } = await seedProject();
      const { sprintId } = await withAuthorizedTenant(ctx, (tx) => createSprint(tx, { organizationId: orgId, boardId, name: "Sprint 1" }));
      await withAuthorizedTenant(ctx, (tx) => startSprint(tx, { sprintId, actorId: userId }));

      await expect(withAuthorizedTenant(ctx, (tx) => deleteSprint(tx, { sprintId, issues: "backlog", actorId: userId }))).rejects.toThrow(/haven't started/);

      const sprint = await withAuthorizedTenant(ctx, (tx) => getSprint(tx, sprintId));
      expect(sprint!.state).toBe("active");
    });
  });
});
