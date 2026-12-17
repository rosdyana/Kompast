import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { eq, inArray, schema } from "@kompast/db";
import {
  createWorkflowStatus,
  deleteBoardColumn,
  filterAccessiblePages,
  getSprintDocsParent,
  listPageTree,
  reorderBoardColumns,
  requirePageAccess,
  setSprintDocsParent,
  requireProjectAccess,
  requireProjectAdmin,
  updateBoardColumn,
  updateBoardSettings,
  withAuthorizedTenant,
} from "@kompast/core";
import { requireAuthContext } from "../session";

/** The board's status sequence, for the "Kolom kanban" tab's flow banner — reads don't need admin, just project access. */
export const listWorkflowStatusesFn = createServerFn({ method: "GET" })
  .validator((projectId: string) => projectId)
  .handler(async ({ data: projectId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAccess(tx, { ...ctx, projectId });
      return tx.select().from(schema.workflowStatus).where(eq(schema.workflowStatus.projectId, projectId)).orderBy(schema.workflowStatus.order);
    });
  });

const createBoardColumnSchema = z.object({ projectId: z.string(), boardId: z.string(), name: z.string().min(1) });

/**
 * "+ Add column" reuses createWorkflowStatus (packages/core/src/project.ts)
 * — it already does exactly "one status + one 1:1-mapped column". No
 * category selector in the mockup's Kolom-kanban tab, so this defaults to
 * "in_progress" server-side (Backlog/Done stay reserved for the project
 * seed; ad hoc mid-flow columns are conventionally in-progress for
 * burndown correctness) — a deliberate simplification, not hidden.
 */
export const createBoardColumnFn = createServerFn({ method: "POST" })
  .validator(createBoardColumnSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId: data.projectId });
      return createWorkflowStatus(tx, { projectId: data.projectId, boardId: data.boardId, name: data.name, category: "in_progress" });
    });
  });

const updateBoardColumnSchema = z.object({
  projectId: z.string(),
  columnId: z.string(),
  name: z.string().min(1).optional(),
  color: z.string().optional(),
  wipLimit: z.number().int().positive().nullable().optional(),
  // Same 1–365 range core's updateBoardColumn enforces (STUCK_AFTER_DAYS_RANGE); literals keep core out of the client bundle.
  stuckAfterDays: z.number().int().min(1).max(365).nullable().optional(),
});

export const updateBoardColumnFn = createServerFn({ method: "POST" })
  .validator(updateBoardColumnSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId: data.projectId });
      await updateBoardColumn(tx, data);
    });
    return { ok: true } as const;
  });

const deleteBoardColumnSchema = z.object({ projectId: z.string(), columnId: z.string() });

export const deleteBoardColumnFn = createServerFn({ method: "POST" })
  .validator(deleteBoardColumnSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId: data.projectId });
      await deleteBoardColumn(tx, data);
    });
    return { ok: true } as const;
  });

const reorderBoardColumnsSchema = z.object({ projectId: z.string(), boardId: z.string(), orderedColumnIds: z.array(z.string()) });

export const reorderBoardColumnsFn = createServerFn({ method: "POST" })
  .validator(reorderBoardColumnsSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId: data.projectId });
      await reorderBoardColumns(tx, data);
    });
    return { ok: true } as const;
  });

const updateBoardSettingsSchema = z.object({
  projectId: z.string(),
  boardId: z.string(),
  newIssuePosition: z.enum(["top", "bottom"]).optional(),
  // Same 1–50 range core's updateBoardSettings enforces (SWIMLANE_MAX_CARDS_RANGE); literals keep core out of the client bundle.
  swimlaneMaxCards: z.number().int().min(1).max(50).optional(),
  standupDidColumnIds: z.array(z.string().min(1)).max(50).optional(),
  standupTodayColumnIds: z.array(z.string().min(1)).max(50).optional(),
});

export const updateBoardSettingsFn = createServerFn({ method: "POST" })
  .validator(updateBoardSettingsSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId: data.projectId });
      await updateBoardSettings(tx, data);
    });
    return { ok: true } as const;
  });

/** Where a project's new Sprint Hub docs are filed (Project settings > Sprint docs). */
export const getSprintDocsLocationFn = createServerFn({ method: "GET" })
  .validator((projectId: string) => projectId)
  .handler(async ({ data: projectId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId });
      const current = await getSprintDocsParent(tx, projectId);
      if (current.status === "default") return { status: "default" } as const;
      if (current.status === "unavailable") return { status: "unavailable", reason: current.reason } as const;
      const page = current.page;
      const ancestors: string[] = [];
      const seen = new Set<string>([page.id]);
      let parentId = page.parentPageId;
      while (parentId && !seen.has(parentId) && ancestors.length < 12) {
        seen.add(parentId);
        const [parent] = await tx
          .select({ title: schema.page.title, parentPageId: schema.page.parentPageId })
          .from(schema.page)
          .where(eq(schema.page.id, parentId));
        if (!parent) break;
        ancestors.unshift(parent.title);
        parentId = parent.parentPageId;
      }
      const scope = page.projectId ? "project" : page.teamId ? "team" : "workspace";
      return { status: "ok", page: { id: page.id, title: page.title, icon: page.icon }, ancestors, scope } as const;
    });
  });

/**
 * Docs that may hold a project's sprint docs (same row shape as
 * listMoveTargetsFn): Workspace + this project + the project's team, not
 * archived, not personal, not restricted, no sprint docs themselves, no
 * templates, and only ones the caller can edit.
 */
export const listSprintDocsParentTargetsFn = createServerFn({ method: "GET" })
  .validator((projectId: string) => projectId)
  .handler(async ({ data: projectId }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId });
      const [project] = await tx.select({ teamId: schema.project.teamId }).from(schema.project).where(eq(schema.project.id, projectId));
      if (!project) return [];
      const all = await listPageTree(tx, ctx.organizationId);
      const candidates = all.filter(
        (p) =>
          !p.privateOwnerId &&
          p.type !== "template" &&
          !p.sprintDocProjectId &&
          (!p.projectId || p.projectId === projectId) &&
          (!p.teamId || p.teamId === project.teamId),
      );
      const restricted = candidates.length
        ? await tx.selectDistinct({ pageId: schema.pagePermission.pageId }).from(schema.pagePermission).where(inArray(schema.pagePermission.pageId, candidates.map((p) => p.id)))
        : [];
      const restrictedIds = new Set(restricted.map((r) => r.pageId));
      const editable = await filterAccessiblePages(tx, candidates.filter((p) => !restrictedIds.has(p.id)), ctx, "edit");
      return editable.map((p) => ({
        id: p.id,
        title: p.title,
        icon: p.icon,
        parentPageId: p.parentPageId,
        projectId: p.projectId,
        teamId: p.teamId,
        privateOwnerId: p.privateOwnerId,
        isShared: p.sharedWith.length > 0,
      }));
    });
  });

export const setSprintDocsParentFn = createServerFn({ method: "POST" })
  .validator(z.object({ projectId: z.string().min(1), pageId: z.string().min(1).nullable() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    await withAuthorizedTenant(ctx, async (tx) => {
      await requireProjectAdmin(tx, { ...ctx, projectId: data.projectId });
      if (data.pageId) await requirePageAccess(tx, data.pageId, ctx, "edit");
      await setSprintDocsParent(tx, data);
    });
    return { ok: true } as const;
  });
