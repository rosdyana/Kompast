import { eq, schema } from "@kompast/db";
import type { Tx } from "./types";
import { UserFacingError } from "./errors";

/**
 * "Sprint docs location": a project admin can pick a parent doc under which
 * new Sprint Action + Retrospective docs are created instead of the project
 * root. See docs/ENGINEERING-NOTES.md, "Sprint docs location".
 */

export type SprintDocsParentProblem = "missing" | "archived" | "private" | "restricted" | "otherSpace";

export interface SprintDocsProject {
  id: string;
  teamId: string | null;
  organizationId: string;
}

/**
 * Null when `pageId` may hold a project's new sprint docs, otherwise why not.
 * Eligible: a Workspace page, a page of this project's space, or a page in
 * the project's own team space. A restricted page is refused because its
 * children don't inherit the restriction, so docs there would be more open
 * than their folder looks.
 */
export async function sprintDocsParentProblem(tx: Tx, project: SprintDocsProject, pageId: string): Promise<SprintDocsParentProblem | null> {
  const [page] = await tx
    .select({
      organizationId: schema.page.organizationId,
      archivedAt: schema.page.archivedAt,
      privateOwnerId: schema.page.privateOwnerId,
      projectId: schema.page.projectId,
      teamId: schema.page.teamId,
    })
    .from(schema.page)
    .where(eq(schema.page.id, pageId));
  if (!page || page.organizationId !== project.organizationId) return "missing";
  if (page.archivedAt) return "archived";
  if (page.privateOwnerId) return "private";
  const [grant] = await tx.select({ id: schema.pagePermission.id }).from(schema.pagePermission).where(eq(schema.pagePermission.pageId, pageId)).limit(1);
  if (grant) return "restricted";
  if (page.projectId && page.projectId !== project.id) return "otherSpace";
  if (page.teamId && page.teamId !== project.teamId) return "otherSpace";
  return null;
}

const PROBLEM_MESSAGE: Record<SprintDocsParentProblem, string> = {
  missing: "That doc doesn't exist or isn't visible to you.",
  archived: "That doc is in the trash. Choose another doc.",
  private: "A doc in a Private space can't hold sprint docs, because the project's team couldn't see them.",
  restricted: "A restricted doc can't hold sprint docs: its sub-docs would be open to more people than the folder looks. Remove its restriction or choose another doc.",
  otherSpace: "That doc belongs to another project or team. Choose a Workspace doc, or a doc of this project or its team.",
};

async function loadProject(tx: Tx, projectId: string): Promise<(SprintDocsProject & { key: string; sprintDocsParentPageId: string | null }) | null> {
  const [project] = await tx
    .select({
      id: schema.project.id,
      teamId: schema.project.teamId,
      organizationId: schema.project.organizationId,
      key: schema.project.key,
      sprintDocsParentPageId: schema.project.sprintDocsParentPageId,
    })
    .from(schema.project)
    .where(eq(schema.project.id, projectId));
  return project ?? null;
}

/** Sets (or, with null, clears) the project's sprint docs parent. Applies to docs created afterwards only. */
export async function setSprintDocsParent(tx: Tx, input: { projectId: string; pageId: string | null }): Promise<void> {
  const project = await loadProject(tx, input.projectId);
  if (!project) throw new UserFacingError("Project not found.");
  if (input.pageId) {
    const problem = await sprintDocsParentProblem(tx, project, input.pageId);
    if (problem) throw new UserFacingError(PROBLEM_MESSAGE[problem]);
  }
  await tx.update(schema.project).set({ sprintDocsParentPageId: input.pageId }).where(eq(schema.project.id, input.projectId));
}

export type SprintDocsParentStatus =
  | { status: "default" }
  | { status: "ok"; page: typeof schema.page.$inferSelect }
  | { status: "unavailable"; reason: SprintDocsParentProblem };

export async function getSprintDocsParent(tx: Tx, projectId: string): Promise<SprintDocsParentStatus> {
  const project = await loadProject(tx, projectId);
  if (!project?.sprintDocsParentPageId) return { status: "default" };
  const problem = await sprintDocsParentProblem(tx, project, project.sprintDocsParentPageId);
  if (problem) return { status: "unavailable", reason: problem };
  const [page] = await tx.select().from(schema.page).where(eq(schema.page.id, project.sprintDocsParentPageId));
  return page ? { status: "ok", page } : { status: "unavailable", reason: "missing" };
}

/**
 * Where new sprint docs of a project go. Never throws for an ineligible
 * parent: creating a sprint and opening Sprint Hub must not fail because of
 * this setting, so a stale parent silently falls back to the project root.
 * `prefix` is the project key to put in front of titles when the parent is
 * outside the project's own space (docs there would otherwise be anonymous).
 */
export async function resolveSprintDocsTarget(tx: Tx, projectId: string): Promise<{ parentPageId: string; titlePrefix: string } | null> {
  const project = await loadProject(tx, projectId);
  if (!project?.sprintDocsParentPageId) return null;
  const parentId = project.sprintDocsParentPageId;
  if (await sprintDocsParentProblem(tx, project, parentId)) return null;
  const [parent] = await tx.select({ projectId: schema.page.projectId }).from(schema.page).where(eq(schema.page.id, parentId));
  if (!parent) return null;
  return { parentPageId: parentId, titlePrefix: parent.projectId === project.id ? "" : `${project.key} · ` };
}

export async function resolveSprintDocsParentId(tx: Tx, projectId: string): Promise<string | null> {
  return (await resolveSprintDocsTarget(tx, projectId))?.parentPageId ?? null;
}
