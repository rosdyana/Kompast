import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLoaderData } from "@tanstack/react-router";
import { DndContext, DragOverlay, useDroppable, type CollisionDetection, type DragEndEvent, type DragMoveEvent, type DragStartEvent, type Modifier } from "@dnd-kit/core";
import { useTranslation } from "@kompast/i18n";
import { useBoardSensors, useSuppressClickAfterDrag } from "@/lib/dnd-sensors";
import { ConfirmDialog } from "@/components/settings/ConfirmDialog";
import { PageIcon, type DocsTreePage } from "./DocsTree";
import { usePageActions, type MoveUndoTarget } from "./usePageActions";
import { resolveTreeDrop, sameTreeSpace, zoneAt, type DropTarget, type DropZone, type SpaceDest, type TreeDrop } from "./tree-drop";

const EXPAND_HOVER_MS = 600;

// Only right at the sidebar's top/bottom edge: dnd-kit's default (the outer
// 20%) slides rows under a still pointer, so a doc lands on the wrong one.
const AUTO_SCROLL = { threshold: { x: 0, y: 0.05 }, acceleration: 6 };

// dnd-kit would read raw droppable ids aloud. There is no keyboard drag here
// ("Move to…" is the keyboard route), and the result toast is a live region.
const silent = () => undefined;
const SILENT_ANNOUNCEMENTS = { announcements: { onDragStart: silent, onDragOver: silent, onDragEnd: silent, onDragCancel: silent } };

/** Hangs the drag chip below-right of the pointer, so it never covers the row or line being targeted. */
const besidePointer: Modifier = ({ transform, activatorEvent, activeNodeRect }) => {
  if (!activatorEvent || !activeNodeRect) return transform;
  const point = "touches" in activatorEvent ? (activatorEvent as TouchEvent).touches[0] : (activatorEvent as PointerEvent);
  if (!point) return transform;
  return { ...transform, x: transform.x + point.clientX - activeNodeRect.left + 14, y: transform.y + point.clientY - activeNodeRect.top + 16 };
};
const OVERLAY_MODIFIERS = [besidePointer];

interface DocsDndValue {
  draggedId: string | null;
  /** Pages of the dragged row's subtree (dimmed while dragging). */
  dragSubtree: Set<string>;
  /** What the pointer is over right now, and the resolved drop (null = invalid or no-op: show nothing). */
  hover: DropTarget | null;
  resolved: TreeDrop | null;
  /** Rows subscribe so the provider can open a collapsed row (hover-expand, or after a nest). */
  subscribeExpand: (fn: (pageId: string) => void) => () => void;
}

const DocsDndContext = createContext<DocsDndValue | null>(null);

/** null when no provider is mounted: DocsTree then renders as a plain, non-draggable tree. */
export function useDocsDnd() {
  return useContext(DocsDndContext);
}

type RowData = { kind: "row"; pageId: string; expandedWithChildren: boolean; hasChildren: boolean; isOpen: boolean };
type SpaceData = { kind: "space"; space: SpaceDest };

export const rowDropId = (pageId: string) => `doc:${pageId}`;

/**
 * Picks the docs droppable under the pointer using live DOM rects (a scrolled
 * sidebar leaves dnd-kit's cached rects stale) and reports the row zone.
 */
const collisionDetection: CollisionDetection = ({ droppableContainers, pointerCoordinates }) => {
  if (!pointerCoordinates) return [];
  for (const container of droppableContainers) {
    if (container.disabled) continue;
    const el = container.node.current;
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (pointerCoordinates.x < r.left || pointerCoordinates.x > r.right || pointerCoordinates.y < r.top || pointerCoordinates.y > r.bottom) continue;
    const data = container.data.current as RowData | SpaceData | undefined;
    const zone: DropZone = data?.kind === "row" ? zoneAt(pointerCoordinates.y, r) : "inside";
    return [{ id: container.id, data: { droppableContainer: container, value: 0, zone } }];
  }
  return [];
};

function targetFrom(collision: { data?: Record<string, unknown> } | undefined): DropTarget | null {
  const container = collision?.data?.droppableContainer as { data: { current?: RowData | SpaceData } } | undefined;
  const data = container?.data.current;
  if (!data) return null;
  if (data.kind === "space") return { kind: "space", space: data.space };
  return { kind: "row", pageId: data.pageId, zone: collision!.data!.zone as DropZone, expandedWithChildren: data.expandedWithChildren };
}

/** Space header (or empty-state button) that accepts a dropped doc as "top level of this space". Pass null for a header that isn't a target. */
export function useSpaceDrop(space: SpaceDest | null, variant = "header") {
  const ctx = useDocsDnd();
  const fallbackId = useId();
  const key = space ? `space:${variant}:${space.projectId ?? ""}:${space.teamId ?? ""}:${space.private ? "private" : space.shared ? "shared" : "open"}` : `space:none:${fallbackId}`;
  const { setNodeRef } = useDroppable({ id: key, data: { kind: "space", space: space ?? { projectId: null, teamId: null } } satisfies SpaceData, disabled: !ctx || !space });
  const hover = ctx?.hover;
  const active =
    !!space &&
    !!ctx?.resolved &&
    hover?.kind === "space" &&
    hover.space.projectId === space.projectId &&
    hover.space.teamId === space.teamId &&
    !!hover.space.private === !!space.private &&
    !!hover.space.shared === !!space.shared;
  return { setNodeRef, active, className: active ? "rounded-[6px] bg-accent-soft ring-1 ring-inset ring-accent" : undefined };
}

export function DocsDndProvider({ pages, onChanged, children }: { pages: DocsTreePage[]; onChanged?: () => Promise<unknown> | void; children: ReactNode }) {
  const { t } = useTranslation(["docs", "nav", "common"]);
  const shell = useLoaderData({ from: "/_app" });
  const actions = usePageActions({ onChanged });
  const sensors = useBoardSensors();
  const suppressClick = useSuppressClickAfterDrag();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [hover, setHover] = useState<DropTarget | null>(null);
  const [pending, setPending] = useState<{ pageId: string; drop: TreeDrop; label: string; toPrivate: boolean } | null>(null);
  const listeners = useRef(new Set<(pageId: string) => void>());

  const subscribeExpand = useCallback((fn: (pageId: string) => void) => {
    listeners.current.add(fn);
    return () => void listeners.current.delete(fn);
  }, []);
  const requestExpand = useCallback((pageId: string) => listeners.current.forEach((fn) => fn(pageId)), []);

  const byId = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  const dragSubtree = useMemo(() => {
    const set = new Set<string>();
    if (!draggedId) return set;
    set.add(draggedId);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of pages) {
        if (p.parentPageId && set.has(p.parentPageId) && !set.has(p.id)) {
          set.add(p.id);
          grew = true;
        }
      }
    }
    return set;
  }, [draggedId, pages]);

  const resolved = useMemo(() => (draggedId && hover ? resolveTreeDrop(pages, draggedId, hover) : null), [pages, draggedId, hover]);

  // Hovering the middle of a collapsed row with children opens it after a beat.
  const hoverKey = hover?.kind === "row" && hover.zone === "inside" ? hover.pageId : null;
  useEffect(() => {
    if (!hoverKey || hoverKey === draggedId) return;
    if (!pages.some((p) => p.parentPageId === hoverKey)) return;
    const timer = setTimeout(() => requestExpand(hoverKey), EXPAND_HOVER_MS);
    return () => clearTimeout(timer);
  }, [hoverKey, draggedId, pages, requestExpand]);

  const spaceLabel = (s: { projectId?: string | null; teamId?: string | null; privateOwnerId?: string | null; sharedWith?: string[]; private?: boolean }) => {
    if (s.private || s.privateOwnerId) return (s.sharedWith?.length ?? 0) > 0 ? t("nav:sharedDocs") : t("nav:privateDocs");
    if (s.projectId) return shell.projects.find((p) => p.id === s.projectId)?.name ?? t("nav:workspaceDocs");
    if (s.teamId) return shell.teams.find((tm) => tm.id === s.teamId)?.name ?? t("nav:workspaceDocs");
    return t("nav:workspaceDocs");
  };

  function onDragStart(e: DragStartEvent) {
    suppressClick.arm();
    setDraggedId(String(e.active.id).replace(/^drag:/, ""));
  }
  function onDragMove(e: DragMoveEvent) {
    const next = targetFrom(e.collisions?.[0]);
    setHover((prev) => {
      if (!next && !prev) return prev;
      if (next && prev && JSON.stringify(next) === JSON.stringify(prev)) return prev;
      return next;
    });
  }
  function reset() {
    setDraggedId(null);
    setHover(null);
  }

  function onDragEnd(e: DragEndEvent) {
    const id = String(e.active.id).replace(/^drag:/, "");
    const target = targetFrom(e.collisions?.[0]);
    reset();
    const page = byId.get(id);
    const drop = target ? resolveTreeDrop(pages, id, target) : null;
    if (!page || !target || !drop) return;

    const label = drop.parentPageId
      ? byId.get(drop.parentPageId)?.title || t("untitled")
      : target.kind === "space"
        ? target.space.shared
          ? t("nav:sharedDocs")
          : spaceLabel(target.space)
        : spaceLabel(byId.get(target.pageId)!);
    const reorder = target.kind === "row" && target.zone !== "inside" && !(target.zone === "after" && target.expandedWithChildren);

    if (drop.crossesSpace) {
      const parent = drop.parentPageId ? byId.get(drop.parentPageId) : null;
      const toPrivate = parent ? !!parent.privateOwnerId && (parent.sharedWith?.length ?? 0) === 0 : !!drop.space?.private;
      setPending({ pageId: id, drop, label, toPrivate });
      return;
    }
    void run(id, drop, label, reorder);
  }

  function run(pageId: string, drop: TreeDrop, label: string, reorder: boolean) {
    const page = byId.get(pageId)!;
    // Undo target: the old parent, next to the sibling it followed (or preceded).
    const sibs = pages.filter((p) => p.parentPageId === page.parentPageId && sameTreeSpace(p, page));
    const at = sibs.findIndex((p) => p.id === pageId);
    const undoTo: MoveUndoTarget = { parentPageId: page.parentPageId };
    if (at > 0) undoTo.afterId = sibs[at - 1]!.id;
    else if (sibs[at + 1]) undoTo.beforeId = sibs[at + 1]!.id;
    return actions.moveByDrop(pageId, drop, { label, reorder, undoTo, onNested: requestExpand });
  }

  const value = useMemo<DocsDndValue>(
    () => ({ draggedId, dragSubtree, hover, resolved, subscribeExpand }),
    [draggedId, dragSubtree, hover, resolved, subscribeExpand],
  );
  const dragged = draggedId ? byId.get(draggedId) : null;

  return (
    <DocsDndContext.Provider value={value}>
      <DndContext
        id="docs-tree-dnd"
        sensors={sensors}
        collisionDetection={collisionDetection}
        autoScroll={AUTO_SCROLL}
        accessibility={SILENT_ANNOUNCEMENTS}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragEnd={onDragEnd}
        onDragCancel={reset}
      >
        {children}
        {/* Portaled: the sidebar clips its overflow. Only while dragging, so nothing touches document during SSR. */}
        {dragged &&
          createPortal(
            <DragOverlay dropAnimation={null} modifiers={OVERLAY_MODIFIERS}>
              <div className="pointer-events-none flex h-7 w-fit max-w-[220px] cursor-grabbing items-center gap-1.5 rounded-[6px] border border-border bg-surface px-2 text-[13px] text-text shadow-md">
                <PageIcon icon={dragged.icon} size={15} type={dragged.type} />
                <span className="truncate">{dragged.title || t("untitled")}</span>
              </div>
            </DragOverlay>,
            document.body,
          )}
      </DndContext>
      <ConfirmDialog
        open={!!pending}
        onClose={() => setPending(null)}
        destructive={false}
        title={t("docsTree.dropConfirmTitle", { space: pending?.label ?? "" })}
        body={
          pending
            ? [
                t("docsTree.dropConfirmBody", { title: byId.get(pending.pageId)?.title || t("untitled"), space: pending.label }),
                pending.toPrivate ? t("docsTree.dropConfirmPrivate") : "",
              ]
                .filter(Boolean)
                .join(" ")
            : undefined
        }
        confirmLabel={t("docsTree.dropConfirmAction")}
        cancelLabel={t("common:cancel")}
        onConfirm={async () => {
          if (!pending) return;
          // moveByDrop reports server errors through its own toast, so the dialog just closes.
          await actions.moveByDrop(pending.pageId, pending.drop, { label: pending.label, reorder: false, onNested: requestExpand });
        }}
      />
    </DocsDndContext.Provider>
  );
}

