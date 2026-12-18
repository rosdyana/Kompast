/**
 * Pure drop rules for dragging docs in the page tree (no React, no DOM), so the
 * placement semantics can be unit-tested. `pages` must be in sibling order
 * (rank order), as the sidebar and project Docs tab already receive them.
 */

export interface TreePage {
  id: string;
  parentPageId: string | null;
  projectId?: string | null;
  teamId?: string | null;
  privateOwnerId?: string | null;
  sharedWith?: string[];
  /** "database" pages only accept rows through their own New button, never a page dropped inside (core refuses it too). */
  type?: string;
}

export type DropZone = "before" | "inside" | "after";

/** A section header's space. `private` = the viewer's own Private space; `shared` = the Shared section. */
export interface SpaceDest {
  projectId: string | null;
  teamId: string | null;
  private?: boolean;
  shared?: boolean;
}

export type DropTarget =
  | { kind: "row"; pageId: string; zone: DropZone; /** The row is expanded and shows at least one child. */ expandedWithChildren: boolean }
  | { kind: "space"; space: SpaceDest };

export interface TreeDrop {
  parentPageId: string | null;
  beforeId?: string;
  afterId?: string;
  /** Only set when the page lands at the top level of a different space (movePageToSpaceFn). */
  space?: { projectId: string | null; teamId: string | null; private?: boolean };
  crossesSpace: boolean;
}

/** Top 25% = before, bottom 25% = after, the middle half = inside. */
export function zoneAt(pointerY: number, rect: { top: number; height: number }): DropZone {
  if (rect.height <= 0) return "inside";
  const ratio = (pointerY - rect.top) / rect.height;
  if (ratio < 0.25) return "before";
  if (ratio > 0.75) return "after";
  return "inside";
}

const members = (p: TreePage) => p.sharedWith ?? [];
const isShared = (p: TreePage) => members(p).length > 0;
const sameMembers = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\0") === [...b].sort().join("\0");

export function sameTreeSpace(a: TreePage, b: TreePage) {
  return (
    (a.projectId ?? null) === (b.projectId ?? null) &&
    (a.teamId ?? null) === (b.teamId ?? null) &&
    (a.privateOwnerId ?? null) === (b.privateOwnerId ?? null) &&
    sameMembers(members(a), members(b))
  );
}

function inSpaceDest(p: TreePage, d: SpaceDest) {
  if ((p.projectId ?? null) !== d.projectId || (p.teamId ?? null) !== d.teamId) return false;
  if (d.shared) return !!p.privateOwnerId && isShared(p);
  if (d.private) return !!p.privateOwnerId && !isShared(p);
  return !p.privateOwnerId;
}

function spaceOf(p: TreePage): NonNullable<TreeDrop["space"]> {
  return { projectId: p.projectId ?? null, teamId: p.teamId ?? null, private: !!p.privateOwnerId && !isShared(p) };
}

export function resolveTreeDrop(pages: TreePage[], draggedId: string, target: DropTarget): TreeDrop | null {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const dragged = byId.get(draggedId);
  if (!dragged) return null;

  if (target.kind === "space") {
    const d = target.space;
    if (d.shared && !isShared(dragged)) return null;
    const alreadyThere = inSpaceDest(dragged, d);
    if (alreadyThere && dragged.parentPageId === null) return null;
    if (alreadyThere) return { parentPageId: null, crossesSpace: false };
    if (d.shared) return null;
    return { parentPageId: null, space: { projectId: d.projectId, teamId: d.teamId, private: !!d.private }, crossesSpace: true };
  }

  const row = byId.get(target.pageId);
  if (!row || row.id === dragged.id) return null;
  // Dropping on a descendant would nest the page under itself.
  let cursor: string | null = row.parentPageId;
  for (let i = 0; cursor && i < 64; i++) {
    if (cursor === dragged.id) return null;
    cursor = byId.get(cursor)?.parentPageId ?? null;
  }
  const crossesSpace = !sameTreeSpace(dragged, row);

  if (target.zone === "inside") {
    if (row.type === "database") return null;
    if (dragged.parentPageId === row.id) return null;
    return { parentPageId: row.id, crossesSpace };
  }

  const childrenOf = (parentId: string) => pages.filter((p) => p.parentPageId === parentId);

  if (target.zone === "after" && target.expandedWithChildren) {
    const kids = childrenOf(row.id);
    if (kids.length === 0) return dragged.parentPageId === row.id ? null : { parentPageId: row.id, crossesSpace };
    if (kids[0]!.id === dragged.id) return null;
    const first = kids.find((k) => k.id !== dragged.id);
    return { parentPageId: row.id, ...(first ? { beforeId: first.id } : {}), crossesSpace };
  }

  // Edge of a row: a sibling of it. An orphan row (its real parent isn't in the list) has no known siblings.
  if (row.parentPageId !== null && !byId.has(row.parentPageId)) return null;
  const destParent = row.parentPageId;
  if (destParent === null && crossesSpace && isShared(row)) return null;

  const siblings = pages.filter((p) => p.parentPageId === destParent && sameTreeSpace(p, row));
  const at = siblings.findIndex((s) => s.id === row.id);
  const neighbour = siblings[target.zone === "after" ? at + 1 : at - 1];
  if (neighbour?.id === dragged.id) return null;

  return {
    parentPageId: destParent,
    ...(target.zone === "after" ? { afterId: row.id } : { beforeId: row.id }),
    ...(destParent === null && crossesSpace ? { space: spaceOf(row) } : {}),
    crossesSpace,
  };
}
