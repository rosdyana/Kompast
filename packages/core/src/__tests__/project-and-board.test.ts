import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, db, inArray, schema, withTenant, eq } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createProject, createWorkflowStatus, createIssueType, setSprintMinutesTemplate, resolveDefaultCreationTarget } from "../project";
import { createIssue, moveIssue, moveIssues, setIssuesEpic, archiveIssue, recordHistoricalStatusChange } from "../issue";
import { getBoard, updateBoardColumn } from "../board";
import { requireMembership, requireProjectAccess, withAuthorizedTenant, ForbiddenError } from "../permissions";
import { id } from "../ids";

/**
 * Exercises the real service layer against a live Postgres — the same
 * database apps/web talks to — not mocks. Identity fixtures (org/user/
 * member) are inserted directly rather than through Better Auth's HTTP/
 * OAuth layer: packages/core's public surface is `{ userId, organizationId
 * }`, and resolving that from a real session cookie is a separate, thin
 * concern that belongs in apps/web (full OAuth-flow testing against a mock
 * IdP is explicit P9 scope, not this layer).
 *
 * `db` (imported from @kompast/db) connects as the restricted, RLS-subject
 * app role — same as production. Every read/write against project/issue/
 * issue_history therefore goes through withAuthorizedTenant()/getBoard(tx,
 * ...) with a real tx, exactly like a real request would; a bare `db.select`
 * against those tables with no workspace GUC set returns nothing, by
 * design (see packages/db/rls.sql), not because of a bug here. Fixture
 * setup/teardown on unprotected identity tables (organization/user/member)
 * uses a second, admin-connected client since those aren't RLS-scoped by
 * organization_id in the same sense.
 */
describe("project + board service layer", () => {
  const env = loadEnv();
  const admin = drizzle(postgres(env.DATABASE_ADMIN_URL!, { max: 1 }));

  const orgId = "test-core-org";
  const otherOrgId = "test-core-other-org";
  const userId = "test-core-user";
  const outsiderId = "test-core-outsider";
  const teamId = "test-core-team";

  async function resetFixtures() {
    await admin.delete(schema.member).where(eq(schema.member.userId, userId));
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.user).where(eq(schema.user.id, outsiderId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, otherOrgId));

    await admin.insert(schema.organization).values([
      { id: orgId, name: "Test Core Org", slug: orgId },
      { id: otherOrgId, name: "Test Core Other Org", slug: otherOrgId },
    ]);
    await admin.insert(schema.user).values([
      { id: userId, name: "Test User", email: `${userId}@example.com` },
      { id: outsiderId, name: "Outsider", email: `${outsiderId}@example.com` },
    ]);
    await admin
      .insert(schema.member)
      .values([
        { id: id("mem"), organizationId: orgId, userId, role: "member" },
        { id: id("mem"), organizationId: otherOrgId, userId, role: "member" },
      ]);
    await admin.insert(schema.team).values([{ id: teamId, organizationId: orgId, name: "Test Team" }]);
    // The fixture user must belong to the team that owns the project, or team-scoped RLS hides it.
    await admin.insert(schema.teamMember).values({ id: `tmem-${teamId}`, teamId, userId, membershipKey: `${teamId}:${userId}` });
  }

  beforeEach(resetFixtures);

  afterAll(async () => {
    await admin.delete(schema.member).where(eq(schema.member.userId, userId));
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.user).where(eq(schema.user.id, outsiderId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, otherOrgId));
  });

  it("rejects a non-member before touching any data", async () => {
    await expect(requireMembership(db, { organizationId: orgId, userId: outsiderId })).rejects.toThrow(
      ForbiddenError,
    );
  });

  it("seeds a project with default issue types, statuses, and a board whose columns map onto them", async () => {
    const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "kpt", name: "Kompast", actorUserId: userId }),
    );

    expect(result.issueTypes).toHaveLength(5);
    expect(result.statuses).toHaveLength(5);

    expect(result.propertyDefinitions).toHaveLength(10);
    expect(result.propertyDefinitions.every((p) => p.isCore)).toBe(true);
    expect(result.propertyDefinitions.map((p) => p.key)).toEqual([
      "assignee",
      "reporter",
      "priority",
      "startDate",
      "dueDate",
      "epic",
      "sprint",
      "storyPoints",
      "type",
      "labels",
    ]);

    // key/board reads are through withTenant() here too, matching how a
    // real request would re-read what it just wrote.
    const project = await withTenant(db, { organizationId: orgId, userId }, (tx) =>
      tx.select().from(schema.project).where(eq(schema.project.id, result.projectId)).then((r) => r[0]),
    );
    expect(project?.key).toBe("KPT");

    const columns = await admin
      .select()
      .from(schema.boardColumn)
      .where(eq(schema.boardColumn.boardId, result.boardId));
    expect(columns).toHaveLength(5);
    expect(columns.filter((c) => c.isBacklog)).toHaveLength(1);

    const board = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => getBoard(tx, result.boardId));
    expect(board.columns.map((c) => c.name)).toEqual(["Backlog", "To Do", "In Progress", "In Review", "Done"]);
  });

  it("setSprintMinutesTemplate points a project at a template page", async () => {
    const { projectId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "smt1", name: "Minutes Template Test", actorUserId: userId }),
    );
    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => setSprintMinutesTemplate(tx, projectId, "test-template-page-1"));

    const [project] = await admin.select().from(schema.project).where(eq(schema.project.id, projectId));
    expect(project?.sprintMinutesTemplatePageId).toBe("test-template-page-1");
  });

  it("resolveDefaultCreationTarget returns the project's first non-subtask type and its Backlog column's status", async () => {
    const { projectId, boardId, issueTypes, statuses } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "smt2", name: "Default Target Test", actorUserId: userId }),
    );
    const { typeId, statusId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => resolveDefaultCreationTarget(tx, projectId));

    expect(typeId).toBe(issueTypes.find((t) => !t.isSubtask && t.hierarchyLevel !== 0)!.id);
    const [backlogColumn] = await admin.select().from(schema.boardColumn).where(and(eq(schema.boardColumn.boardId, boardId), eq(schema.boardColumn.isBacklog, true)));
    const [backlogStatus] = await admin.select().from(schema.boardColumnStatus).where(eq(schema.boardColumnStatus.boardColumnId, backlogColumn!.id));
    expect(statusId).toBe(backlogStatus!.workflowStatusId);
    expect(statuses.find((s) => s.id === statusId)?.category).toBe("todo");
  });

  it("rejects project access for a project outside the caller's operating organization", async () => {
    const { projectId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "kpt2", name: "K2", actorUserId: userId }),
    );

    // `userId` IS a real member of otherOrgId — this must fail because the
    // project lives in orgId, not because of a membership gap.
    await expect(
      withAuthorizedTenant({ userId, organizationId: otherOrgId }, (tx) =>
        requireProjectAccess(tx, { organizationId: otherOrgId, userId, projectId }),
      ),
    ).rejects.toThrow(ForbiddenError);
  });

  it("creates issues with sequential per-project keys and ranks new cards after existing ones", async () => {
    const { projectId, boardId, issueTypes, statuses } = await withAuthorizedTenant(
      { userId, organizationId: orgId },
      (tx) => createProject(tx, { organizationId: orgId, teamId, key: "kpt3", name: "K3", actorUserId: userId }),
    );
    const taskType = issueTypes.find((t) => t.name === "Task")!;
    const todoStatus = statuses.find((s) => s.name === "To Do")!;

    const first = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, {
        organizationId: orgId,
        projectId,
        typeId: taskType.id,
        statusId: todoStatus.id,
        title: "First issue",
        reporterId: userId,
      }),
    );
    const second = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, {
        organizationId: orgId,
        projectId,
        typeId: taskType.id,
        statusId: todoStatus.id,
        title: "Second issue",
        reporterId: userId,
      }),
    );

    expect(second.keySeq).toBe(first.keySeq + 1);

    const [firstRow, secondRow] = await withAuthorizedTenant({ userId, organizationId: orgId }, async (tx) => [
      (await tx.select().from(schema.issue).where(eq(schema.issue.id, first.issueId)))[0],
      (await tx.select().from(schema.issue).where(eq(schema.issue.id, second.issueId)))[0],
    ]);
    expect(secondRow!.rank > firstRow!.rank).toBe(true);

    const board = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => getBoard(tx, boardId));
    const todoColumn = board.columns.find((c) => c.name === "To Do")!;
    expect(todoColumn.issues.map((i) => i.id)).toEqual([first.issueId, second.issueId]);
  });

  it("moveIssue changes status and writes issue_history, but only on an actual status change", async () => {
    const { projectId, issueTypes, statuses } = await withAuthorizedTenant(
      { userId, organizationId: orgId },
      (tx) => createProject(tx, { organizationId: orgId, teamId, key: "kpt4", name: "K4", actorUserId: userId }),
    );
    const taskType = issueTypes.find((t) => t.name === "Task")!;
    const todoStatus = statuses.find((s) => s.name === "To Do")!;
    const inProgressStatus = statuses.find((s) => s.name === "In Progress")!;

    const { issueId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, {
        organizationId: orgId,
        projectId,
        typeId: taskType.id,
        statusId: todoStatus.id,
        title: "Move me",
        reporterId: userId,
      }),
    );

    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      moveIssue(tx, { issueId, toStatusId: inProgressStatus.id, actorId: userId }),
    );

    const afterMove = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      tx.select().from(schema.issue).where(eq(schema.issue.id, issueId)).then((r) => r[0]),
    );
    expect(afterMove?.statusId).toBe(inProgressStatus.id);

    const statusChanges = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      tx
        .select()
        .from(schema.issueHistory)
        .where(eq(schema.issueHistory.issueId, issueId))
        .then((rows) => rows.filter((h) => h.field === "status")),
    );
    expect(statusChanges).toHaveLength(1);
    expect(statusChanges[0]?.toValue).toBe(inProgressStatus.id);

    // Moving to the SAME status again must not write a second history row —
    // reordering within a column changes rank, not status.
    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      moveIssue(tx, { issueId, toStatusId: inProgressStatus.id, actorId: userId }),
    );
    const statusChangesAfter = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      tx
        .select()
        .from(schema.issueHistory)
        .where(eq(schema.issueHistory.issueId, issueId))
        .then((rows) => rows.filter((h) => h.field === "status")),
    );
    expect(statusChangesAfter).toHaveLength(1);
  });

  it("moveIssue with only afterIssueId set inserts BEFORE that issue, sorting first under the real DB collation", async () => {
    const { projectId, boardId, issueTypes, statuses } = await withAuthorizedTenant(
      { userId, organizationId: orgId },
      (tx) => createProject(tx, { organizationId: orgId, teamId, key: "kpt5", name: "K5", actorUserId: userId }),
    );
    const taskType = issueTypes.find((t) => t.name === "Task")!;
    const todoStatus = statuses.find((s) => s.name === "To Do")!;

    const first = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, { organizationId: orgId, projectId, typeId: taskType.id, statusId: todoStatus.id, title: "First", reporterId: userId }),
    );
    const second = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, { organizationId: orgId, projectId, typeId: taskType.id, statusId: todoStatus.id, title: "Second", reporterId: userId }),
    );
    // A third issue, created elsewhere, then moved into this column with
    // afterIssueId = the current first issue — i.e. "land at the top" the
    // same way BoardView's handleDragEnd/moveToAdjacentColumn do.
    const inProgressStatus = statuses.find((s) => s.name === "In Progress")!;
    const third = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, { organizationId: orgId, projectId, typeId: taskType.id, statusId: inProgressStatus.id, title: "Third", reporterId: userId }),
    );

    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      moveIssue(tx, { issueId: third.issueId, toStatusId: todoStatus.id, afterIssueId: first.issueId, actorId: userId }),
    );

    const board = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => getBoard(tx, boardId));
    const todoColumn = board.columns.find((c) => c.name === "To Do")!;
    expect(todoColumn.issues.map((i) => i.id)).toEqual([third.issueId, first.issueId, second.issueId]);
  });

  it("getBoard excludes archived issues from column results", async () => {
    const { projectId, boardId, issueTypes, statuses } = await withAuthorizedTenant(
      { userId, organizationId: orgId },
      (tx) => createProject(tx, { organizationId: orgId, teamId, key: "arch1", name: "Archive Test", actorUserId: userId }),
    );
    const taskType = issueTypes.find((t) => t.name === "Task")!;
    const todoStatus = statuses.find((s) => s.name === "To Do")!;

    const kept = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, { organizationId: orgId, projectId, typeId: taskType.id, statusId: todoStatus.id, title: "Kept", reporterId: userId }),
    );
    const archived = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssue(tx, { organizationId: orgId, projectId, typeId: taskType.id, statusId: todoStatus.id, title: "Archived", reporterId: userId }),
    );
    await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => archiveIssue(tx, archived.issueId, { actorId: userId }));

    const board = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => getBoard(tx, boardId));
    const todoColumn = board.columns.find((c) => c.name === "To Do")!;
    expect(todoColumn.issues.map((i) => i.id)).toEqual([kept.issueId]);
  });

  it("createWorkflowStatus adds a status past the default seed, with a matching board column so it's visible", async () => {
    const { projectId, boardId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "extst", name: "Extra Status Test", actorUserId: userId }),
    );

    const { statusId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createWorkflowStatus(tx, { projectId, boardId, name: "In QA", category: "in_progress" }),
    );

    const [status] = await admin.select().from(schema.workflowStatus).where(eq(schema.workflowStatus.id, statusId));
    expect(status).toMatchObject({ name: "In QA", category: "in_progress" });
    // Must land after the 5 default statuses' orders (0-4), not collide with them.
    expect(status!.order).toBeGreaterThanOrEqual(5);

    const board = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => getBoard(tx, boardId));
    const matchingColumn = board.columns.find((c) => c.statusIds.includes(statusId));
    expect(matchingColumn).toBeTruthy();
    expect(matchingColumn?.name).toBe("In QA");
  });

  describe("createWorkflowStatus column placement", () => {
    async function boardColumnsInOrder(boardId: string) {
      const rows = await admin.select().from(schema.boardColumn).where(eq(schema.boardColumn.boardId, boardId));
      return rows.sort((a, b) => a.order - b.order);
    }

    it("afterColumnId inserts the new column right after that one and shifts the later columns by one", async () => {
      const { projectId, boardId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key: "extpl", name: "Placement After", actorUserId: userId }),
      );
      const before = await boardColumnsInOrder(boardId);
      const inProgress = before.find((c) => c.name === "In Progress")!;

      const { statusId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createWorkflowStatus(tx, { projectId, boardId, name: "QA", category: "in_progress", afterColumnId: inProgress.id }),
      );

      const after = await boardColumnsInOrder(boardId);
      expect(after.map((c) => c.name)).toEqual(["Backlog", "To Do", "In Progress", "QA", "In Review", "Done"]);
      expect(after.map((c) => c.order)).toEqual([0, 1, 2, 3, 4, 5]);
      const qa = after.find((c) => c.name === "QA")!;
      const links = await admin.select().from(schema.boardColumnStatus).where(eq(schema.boardColumnStatus.boardColumnId, qa.id));
      expect(links.map((l) => l.workflowStatusId)).toEqual([statusId]);
    });

    it("afterColumnId null puts the new column first", async () => {
      const { projectId, boardId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key: "extpf", name: "Placement First", actorUserId: userId }),
      );

      await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createWorkflowStatus(tx, { projectId, boardId, name: "Triage", category: "todo", afterColumnId: null }),
      );

      const after = await boardColumnsInOrder(boardId);
      expect(after.map((c) => c.name)).toEqual(["Triage", "Backlog", "To Do", "In Progress", "In Review", "Done"]);
      expect(after.map((c) => c.order)).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it("columnId adds the status to an existing column without creating a column", async () => {
      const { projectId, boardId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key: "extcl", name: "Placement Join", actorUserId: userId }),
      );
      const done = (await boardColumnsInOrder(boardId)).find((c) => c.name === "Done")!;

      const { statusId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createWorkflowStatus(tx, { projectId, boardId, name: "Released", category: "done", columnId: done.id }),
      );

      expect(await boardColumnsInOrder(boardId)).toHaveLength(5);
      const links = await admin.select().from(schema.boardColumnStatus).where(eq(schema.boardColumnStatus.boardColumnId, done.id));
      expect(links.map((l) => l.workflowStatusId)).toContain(statusId);
    });

    it("rejects a column from another board, and rejects columnId together with afterColumnId", async () => {
      const first = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key: "extrj", name: "Placement Reject A", actorUserId: userId }),
      );
      const second = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key: "extrk", name: "Placement Reject B", actorUserId: userId }),
      );
      const foreignColumn = (await boardColumnsInOrder(second.boardId))[0]!;

      await expect(
        withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
          createWorkflowStatus(tx, { projectId: first.projectId, boardId: first.boardId, name: "Foreign", category: "todo", afterColumnId: foreignColumn.id }),
        ),
      ).rejects.toThrow(/is not a column of board/);

      const ownColumn = (await boardColumnsInOrder(first.boardId))[0]!;
      await expect(
        withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
          createWorkflowStatus(tx, {
            projectId: first.projectId,
            boardId: first.boardId,
            name: "Both",
            category: "todo",
            columnId: ownColumn.id,
            afterColumnId: ownColumn.id,
          }),
        ),
      ).rejects.toThrow(/not both/);
    });
  });

  it("createIssueType adds an issue type past the default seed", async () => {
    const { projectId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createProject(tx, { organizationId: orgId, teamId, key: "extty", name: "Extra Type Test", actorUserId: userId }),
    );

    const { typeId } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
      createIssueType(tx, { projectId, name: "Improvement", hierarchyLevel: 1 }),
    );

    const [type] = await admin.select().from(schema.issueType).where(eq(schema.issueType.id, typeId));
    expect(type).toMatchObject({ name: "Improvement", hierarchyLevel: 1, isSubtask: false });
  });

  describe("moveIssues", () => {
    async function seedBulkProject(key: string) {
      const { projectId, boardId, issueTypes, statuses } = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key, name: `Bulk ${key}`, actorUserId: userId }),
      );
      return {
        projectId,
        boardId,
        taskTypeId: issueTypes.find((t) => t.name === "Task")!.id,
        todoId: statuses.find((s) => s.name === "To Do")!.id,
        inProgressId: statuses.find((s) => s.name === "In Progress")!.id,
      };
    }

    function createIn(projectId: string, typeId: string, statusId: string, title: string) {
      return withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        createIssue(tx, { organizationId: orgId, projectId, typeId, statusId, title, reporterId: userId }),
      );
    }

    async function todoColumnIds(boardId: string) {
      const board = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) => getBoard(tx, boardId));
      return board.columns.find((c) => c.name === "To Do")!.issues.map((i) => i.id);
    }

    it("moves several cards to the bottom of a column in selection order, after the existing card", async () => {
      const s = await seedBulkProject("blk1");
      const edge = await createIn(s.projectId, s.taskTypeId, s.todoId, "Edge");
      const a = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "A");
      const b = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "B");
      const c = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "C");

      const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        moveIssues(tx, {
          issueIds: [a.issueId, b.issueId, c.issueId],
          toStatusId: s.todoId,
          position: "bottom",
          edgeIssueId: edge.issueId,
          actorId: userId,
        }),
      );
      expect(result).toEqual({ moved: 3 });
      expect(await todoColumnIds(s.boardId)).toEqual([edge.issueId, a.issueId, b.issueId, c.issueId]);

      const moved = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        tx.select().from(schema.issue).where(inArray(schema.issue.id, [a.issueId, b.issueId, c.issueId])),
      );
      expect(moved.every((r) => r.statusId === s.todoId)).toBe(true);

      const statusHistory = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        tx
          .select()
          .from(schema.issueHistory)
          .where(inArray(schema.issueHistory.issueId, [a.issueId, b.issueId, c.issueId]))
          .then((rows) => rows.filter((h) => h.field === "status")),
      );
      expect(statusHistory).toHaveLength(3);
    });

    it("moves several cards to the top of a column in selection order, before the existing card", async () => {
      const s = await seedBulkProject("blk2");
      const edge = await createIn(s.projectId, s.taskTypeId, s.todoId, "Edge");
      const a = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "A");
      const b = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "B");
      const c = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "C");

      await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        moveIssues(tx, {
          issueIds: [a.issueId, b.issueId, c.issueId],
          toStatusId: s.todoId,
          position: "top",
          edgeIssueId: edge.issueId,
          actorId: userId,
        }),
      );
      expect(await todoColumnIds(s.boardId)).toEqual([a.issueId, b.issueId, c.issueId, edge.issueId]);
    });

    it("rejects a batch that includes a card from another project and changes nothing", async () => {
      const target = await seedBulkProject("blk3");
      const other = await seedBulkProject("blk4");
      const mine = await createIn(target.projectId, target.taskTypeId, target.inProgressId, "Mine");
      const foreign = await createIn(other.projectId, other.taskTypeId, other.inProgressId, "Foreign");

      await expect(
        withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
          moveIssues(tx, { issueIds: [mine.issueId, foreign.issueId], toStatusId: target.todoId, position: "bottom", actorId: userId }),
        ),
      ).rejects.toThrow(/target board's project/);

      const [mineRow] = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        tx.select().from(schema.issue).where(eq(schema.issue.id, mine.issueId)),
      );
      const [foreignRow] = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        tx.select().from(schema.issue).where(eq(schema.issue.id, foreign.issueId)),
      );
      expect(mineRow?.statusId).toBe(target.inProgressId);
      expect(foreignRow?.statusId).toBe(other.inProgressId);
    });

    it("dedupes repeated ids so each card moves once", async () => {
      const s = await seedBulkProject("blk5");
      const a = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "A");
      const b = await createIn(s.projectId, s.taskTypeId, s.inProgressId, "B");

      const result = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        moveIssues(tx, { issueIds: [a.issueId, a.issueId, b.issueId], toStatusId: s.todoId, position: "bottom", actorId: userId }),
      );
      expect(result).toEqual({ moved: 2 });
      expect(await todoColumnIds(s.boardId)).toEqual([a.issueId, b.issueId]);

      const statusHistory = await withAuthorizedTenant({ userId, organizationId: orgId }, (tx) =>
        tx
          .select()
          .from(schema.issueHistory)
          .where(inArray(schema.issueHistory.issueId, [a.issueId, b.issueId]))
          .then((rows) => rows.filter((h) => h.field === "status")),
      );
      expect(statusHistory).toHaveLength(2);
    });
  });

  describe("setIssuesEpic", () => {
    const ctx = () => ({ userId, organizationId: orgId });
    async function seed(key: string) {
      const { projectId, issueTypes, statuses } = await withAuthorizedTenant(ctx(), (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key, name: `Epic ${key}`, actorUserId: userId }),
      );
      const typeId = (name: string) => issueTypes.find((t) => t.name === name)!.id;
      const statusId = statuses[0]!.id;
      const create = (type: string, title: string) =>
        withAuthorizedTenant(ctx(), (tx) => createIssue(tx, { organizationId: orgId, projectId, typeId: typeId(type), statusId, title, reporterId: userId })).then(
          (r) => r.issueId,
        );
      return { create };
    }
    const epicOf = (ids: string[]) =>
      withAuthorizedTenant(ctx(), (tx) => tx.select({ id: schema.issue.id, epicId: schema.issue.epicId }).from(schema.issue).where(inArray(schema.issue.id, ids))).then(
        (rows) => Object.fromEntries(rows.map((r) => [r.id, r.epicId])),
      );

    it("files several issues under an epic, skips epics in the selection, writes history per issue, and clears with null", async () => {
      const { create } = await seed("ep1");
      const epic = await create("Epic", "Launch");
      const otherEpic = await create("Epic", "Other");
      const a = await create("Task", "A");
      const b = await create("Story", "B");

      const result = await withAuthorizedTenant(ctx(), (tx) => setIssuesEpic(tx, { issueIds: [a, b, otherEpic, a], epicId: epic, actorId: userId }));
      expect(result).toEqual({ updated: 2, skipped: 1 });
      expect(await epicOf([a, b, otherEpic])).toEqual({ [a]: epic, [b]: epic, [otherEpic]: null });

      const history = await withAuthorizedTenant(ctx(), (tx) =>
        tx.select().from(schema.issueHistory).where(inArray(schema.issueHistory.issueId, [a, b])).then((rows) => rows.filter((h) => h.field === "epicId")),
      );
      expect(history).toHaveLength(2);

      // Already on that epic: nothing to do.
      expect(await withAuthorizedTenant(ctx(), (tx) => setIssuesEpic(tx, { issueIds: [a], epicId: epic, actorId: userId }))).toEqual({ updated: 0, skipped: 0 });

      await withAuthorizedTenant(ctx(), (tx) => setIssuesEpic(tx, { issueIds: [a, b], epicId: null, actorId: userId }));
      expect(await epicOf([a, b])).toEqual({ [a]: null, [b]: null });
    });

    it("rejects a target that isn't an epic, or an epic from another project, and changes nothing", async () => {
      const mine = await seed("ep2");
      const other = await seed("ep3");
      const a = await mine.create("Task", "A");
      const notEpic = await mine.create("Task", "Not an epic");
      const foreignEpic = await other.create("Epic", "Foreign");

      await expect(withAuthorizedTenant(ctx(), (tx) => setIssuesEpic(tx, { issueIds: [a], epicId: notEpic, actorId: userId }))).rejects.toThrow(/not an epic/);
      await expect(withAuthorizedTenant(ctx(), (tx) => setIssuesEpic(tx, { issueIds: [a], epicId: foreignEpic, actorId: userId }))).rejects.toThrow(/same project/);
      expect(await epicOf([a])).toEqual({ [a]: null });
    });
  });

  describe("moveIssue with both neighbours", () => {
    it("lands strictly between the predecessor and the successor", async () => {
      const ctx = { userId, organizationId: orgId };
      const project = await withAuthorizedTenant(ctx, (tx) => createProject(tx, { organizationId: orgId, teamId, key: "MVB", name: "MVB", actorUserId: userId }));
      const type = project.issueTypes.find((t) => t.name === "Task")!;
      const status = project.statuses.find((s) => s.name === "To Do")!;
      const make = (title: string) =>
        withAuthorizedTenant(ctx, (tx) => createIssue(tx, { organizationId: orgId, projectId: project.projectId, typeId: type.id, statusId: status.id, title, reporterId: userId }));
      const [first, second, third, mover] = [await make("1"), await make("2"), await make("3"), await make("4")];
      await withAuthorizedTenant(ctx, (tx) =>
        moveIssue(tx, { issueId: mover.issueId, toStatusId: status.id, beforeIssueId: first.issueId, afterIssueId: second.issueId, actorId: userId }),
      );
      const board = await withAuthorizedTenant(ctx, (tx) => getBoard(tx, project.boardId));
      const order = board.columns.flatMap((c) => c.issues).filter((i) => i.projectId === project.projectId).map((i) => i.id);
      expect(order).toEqual([first.issueId, mover.issueId, second.issueId, third.issueId]);
    });

    it("lands between two cards whose ranks are equal, and keeps the other cards' order", async () => {
      const ctx = { userId, organizationId: orgId };
      const project = await withAuthorizedTenant(ctx, (tx) => createProject(tx, { organizationId: orgId, teamId, key: "MVT", name: "MVT", actorUserId: userId }));
      const type = project.issueTypes.find((t) => t.name === "Task")!;
      const todo = project.statuses.find((s) => s.name === "To Do")!;
      const doing = project.statuses.find((s) => s.name === "In Progress")!;
      const make = (title: string) =>
        withAuthorizedTenant(ctx, (tx) => createIssue(tx, { organizationId: orgId, projectId: project.projectId, typeId: type.id, statusId: todo.id, title, reporterId: userId }));
      const [a, b, c, mover] = [await make("1"), await make("2"), await make("3"), await make("4")];
      // A status change without a drop spot (issue page, table) gives every card the same rank.
      for (const i of [c, a, b]) await withAuthorizedTenant(ctx, (tx) => moveIssue(tx, { issueId: i.issueId, toStatusId: doing.id, actorId: userId }));
      const column = async () => {
        const board = await withAuthorizedTenant(ctx, (tx) => getBoard(tx, project.boardId));
        return board.columns.find((col) => col.statusIds.includes(doing.id))!.issues;
      };
      const before = await column();
      expect(new Set(before.map((i) => i.rank)).size).toBe(1);
      expect(before.map((i) => i.id)).toEqual([a.issueId, b.issueId, c.issueId]);

      await withAuthorizedTenant(ctx, (tx) =>
        moveIssue(tx, { issueId: mover.issueId, toStatusId: doing.id, beforeIssueId: b.issueId, afterIssueId: c.issueId, actorId: userId }),
      );
      const after = await column();
      expect(after.map((i) => i.id)).toEqual([a.issueId, b.issueId, mover.issueId, c.issueId]);
      expect(new Set(after.map((i) => i.rank)).size).toBe(4);
    });
  });

  describe("statusEnteredAt on board cards", () => {
    const ctx = { userId, organizationId: orgId };

    async function setupBoard(key: string) {
      const project = await withAuthorizedTenant(ctx, (tx) =>
        createProject(tx, { organizationId: orgId, teamId, key, name: key, actorUserId: userId }),
      );
      const taskType = project.issueTypes.find((t) => t.name === "Task")!;
      const todoStatus = project.statuses.find((s) => s.name === "To Do")!;
      const inProgressStatus = project.statuses.find((s) => s.name === "In Progress")!;
      return { projectId: project.projectId, boardId: project.boardId, taskType, todoStatus, inProgressStatus };
    }

    async function createInTodo(s: Awaited<ReturnType<typeof setupBoard>>, title: string) {
      return withAuthorizedTenant(ctx, (tx) =>
        createIssue(tx, {
          organizationId: orgId,
          projectId: s.projectId,
          typeId: s.taskType.id,
          statusId: s.todoStatus.id,
          title,
          reporterId: userId,
        }),
      );
    }

    async function cardFor(boardId: string, issueId: string) {
      const board = await withAuthorizedTenant(ctx, (tx) => getBoard(tx, boardId));
      return board.columns.flatMap((c) => c.issues).find((i) => i.id === issueId);
    }

    it("a never-moved issue reports its createdAt as statusEnteredAt", async () => {
      const s = await setupBoard("STA");
      const { issueId } = await createInTodo(s, "Never moved");
      const [row] = await admin.select().from(schema.issue).where(eq(schema.issue.id, issueId));

      const card = await cardFor(s.boardId, issueId);
      expect(card?.statusEnteredAt).toEqual(row!.createdAt);
    });

    it("after a status move, statusEnteredAt equals that status history row's createdAt", async () => {
      const s = await setupBoard("STB");
      const { issueId } = await createInTodo(s, "Move me");
      const beforeMove = Date.now();

      await withAuthorizedTenant(ctx, (tx) => moveIssue(tx, { issueId, toStatusId: s.inProgressStatus.id, actorId: userId }));

      const statusRows = await admin
        .select()
        .from(schema.issueHistory)
        .where(and(eq(schema.issueHistory.issueId, issueId), eq(schema.issueHistory.field, "status")));
      expect(statusRows).toHaveLength(1);

      const card = await cardFor(s.boardId, issueId);
      expect(card?.statusId).toBe(s.inProgressStatus.id);
      expect(card?.statusEnteredAt).toEqual(statusRows[0]!.createdAt);
      // Five-minute slack: the history timestamp comes from the database clock, not this process's.
      expect(card!.statusEnteredAt.getTime()).toBeGreaterThanOrEqual(beforeMove - 5 * 60_000);

      // A second move: the newest status row must win, not the first one.
      await withAuthorizedTenant(ctx, (tx) => moveIssue(tx, { issueId, toStatusId: s.todoStatus.id, actorId: userId }));
      const allStatusRows = await admin
        .select()
        .from(schema.issueHistory)
        .where(and(eq(schema.issueHistory.issueId, issueId), eq(schema.issueHistory.field, "status")));
      expect(allStatusRows).toHaveLength(2);
      const newest = allStatusRows.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
      const afterSecondMove = await cardFor(s.boardId, issueId);
      expect(afterSecondMove?.statusId).toBe(s.todoStatus.id);
      expect(afterSecondMove?.statusEnteredAt).toEqual(newest.createdAt);
    });

    it("a reorder within the same column does not change statusEnteredAt", async () => {
      const s = await setupBoard("STC");
      const first = await createInTodo(s, "First");
      const second = await createInTodo(s, "Second");

      const before = await cardFor(s.boardId, first.issueId);
      await withAuthorizedTenant(ctx, (tx) =>
        moveIssue(tx, { issueId: first.issueId, toStatusId: s.todoStatus.id, afterIssueId: second.issueId, actorId: userId }),
      );

      const statusRows = await admin
        .select()
        .from(schema.issueHistory)
        .where(and(eq(schema.issueHistory.issueId, first.issueId), eq(schema.issueHistory.field, "status")));
      expect(statusRows).toHaveLength(0);

      const after = await cardFor(s.boardId, first.issueId);
      expect(after?.statusEnteredAt).toEqual(before?.statusEnteredAt);
    });

    it("a done issue in a column without a stuck threshold falls back to createdAt; with one it reads the history time", async () => {
      const s = await setupBoard("STE");
      const project = await withAuthorizedTenant(ctx, (tx) => getBoard(tx, s.boardId));
      const doneStatus = (await admin.select().from(schema.workflowStatus).where(eq(schema.workflowStatus.projectId, s.projectId))).find(
        (st) => st.category === "done",
      )!;
      const doneColumn = project.columns.find((c) => c.statusIds.includes(doneStatus.id))!;
      const { issueId } = await createInTodo(s, "Finish me");
      await withAuthorizedTenant(ctx, (tx) => moveIssue(tx, { issueId, toStatusId: doneStatus.id, actorId: userId }));
      const [row] = await admin.select().from(schema.issue).where(eq(schema.issue.id, issueId));
      const [hist] = await admin
        .select()
        .from(schema.issueHistory)
        .where(and(eq(schema.issueHistory.issueId, issueId), eq(schema.issueHistory.field, "status")));

      expect(doneColumn.stuckAfterDays).toBeNull();
      expect((await cardFor(s.boardId, issueId))?.statusEnteredAt).toEqual(row!.createdAt);

      await withAuthorizedTenant(ctx, (tx) => updateBoardColumn(tx, { projectId: s.projectId, columnId: doneColumn.id, stuckAfterDays: 3 }));
      expect((await cardFor(s.boardId, issueId))?.statusEnteredAt).toEqual(hist!.createdAt);
    });

    it("a backdated status row from recordHistoricalStatusChange is honoured when it is the latest", async () => {
      const s = await setupBoard("STD");
      const { issueId } = await createInTodo(s, "Imported");
      const backdated = new Date("2017-11-20T00:00:00.000Z");

      await withAuthorizedTenant(ctx, (tx) =>
        recordHistoricalStatusChange(tx, {
          issueId,
          actorId: userId,
          fromStatusId: s.inProgressStatus.id,
          toStatusId: s.todoStatus.id,
          createdAt: backdated,
        }),
      );

      const card = await cardFor(s.boardId, issueId);
      expect(card?.statusEnteredAt).toEqual(backdated);
    });
  });
});
