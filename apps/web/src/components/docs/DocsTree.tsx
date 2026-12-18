import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLoaderData, useParams } from "@tanstack/react-router";
import { ChevronRight, CopyPlus, FileText, FolderInput, Link2, MoreHorizontal, PenLine, Plus, Star, Table2, Trash2 } from "lucide-react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { Popover } from "@kompast/ui/Popover";
import { MenuItem, MenuList, MenuSeparator } from "@kompast/ui/Menu";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";
import { getPageMenuAccessFn } from "@/lib/server-fns/pages";
import { rowDropId, useDocsDnd } from "./DocsDnd";
import { MovePageDialog } from "./MovePageDialog";
import { usePageActions } from "./usePageActions";

export interface DocsTreePage {
  id: string;
  title: string;
  icon: string | null;
  parentPageId: string | null;
  /** Team space, or null for the shared Workspace space (sidebar groups by it). */
  teamId?: string | null;
  /** Project space (set for project docs); needed to mark the page's current location in "Move to…". */
  projectId?: string | null;
  /** Set for pages in the viewer's Private space — RLS only ever returns their own. */
  privateOwnerId?: string | null;
  /** Non-empty = a Private page its owner shared with these people (sidebar "Shared"). */
  sharedWith?: string[];
  /** "doc" | "template" | "database". A database shows as a leaf and takes no dropped pages. */
  type?: string;
  /** A copy the server hasn't confirmed yet (optimistic-pages.ts). */
  pending?: boolean;
}

type MenuAccess = Awaited<ReturnType<typeof getPageMenuAccessFn>>;
/** How long an answer fetched when the pointer reached the menu button may still be used when it's clicked. */
const ACCESS_FRESH_MS = 10_000;

interface TreeProps {
  byParent: Map<string | null, DocsTreePage[]>;
  expanded: Set<string>;
  toggle: (id: string) => void;
  activeId: string | undefined;
  onAddChild?: (parentId: string) => void;
  dense?: boolean;
  parentOf: Map<string, string | null>;
  favoriteIds: string[];
  actions: ReturnType<typeof usePageActions>;
  onChanged?: () => Promise<unknown> | void;
}

export function PageIcon({ icon, size = 16, className, type }: { icon: string | null | undefined; size?: number; className?: string; type?: string }) {
  if (icon) {
    return (
      <span aria-hidden className={cn("inline-grid flex-none place-items-center leading-none", className)} style={{ width: size, height: size, fontSize: size - 1 }}>
        {icon}
      </span>
    );
  }
  if (type === "database") return <Table2 aria-hidden size={size - 1} strokeWidth={1.75} className={cn("flex-none text-text-3", className)} />;
  return <FileText aria-hidden size={size - 1} strokeWidth={1.75} className={cn("flex-none text-text-3", className)} />;
}

/** Whether `activeId` is `pageId` itself or sits somewhere inside its subtree. */
function isWithin(activeId: string | undefined, pageId: string, parentOf: Map<string, string | null>) {
  let cursor: string | null | undefined = activeId;
  for (let i = 0; cursor && i < 64; i++) {
    if (cursor === pageId) return true;
    cursor = parentOf.get(cursor);
  }
  return false;
}

/** Inline title editor that replaces the row's link. Enter/blur save, Escape cancels, IME composition never submits. */
function RenameInput({ page, onDone, onSave }: { page: DocsTreePage; onDone: () => void; onSave: (title: string) => void }) {
  const { t } = useTranslation("docs");
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  function finish(save: boolean) {
    if (finished.current) return;
    finished.current = true;
    const next = ref.current?.value.trim() ?? page.title;
    onDone();
    if (save && next !== page.title) onSave(next);
  }
  return (
    <input
      ref={ref}
      defaultValue={page.title}
      aria-label={t("docsTree.renameLabel")}
      placeholder={t("untitled")}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (e.nativeEvent.isComposing) return;
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
      className="mx-1 h-6 min-w-0 flex-1 rounded-[4px] border border-accent bg-surface px-1.5 text-[14px] text-text outline-none"
    />
  );
}

function RowMenu({
  page,
  loadAccess,
  anchorRef,
  onClose,
  onRename,
  onMove,
  onAddChild,
  tree,
}: {
  page: DocsTreePage;
  loadAccess: () => Promise<MenuAccess>;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onRename: () => void;
  onMove: () => void;
  onAddChild?: (parentId: string) => void;
  tree: TreeProps;
}) {
  const { t } = useTranslation(["docs", "common"]);
  const [access, setAccess] = useState<MenuAccess | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadAccess()
      .then((a) => !cancelled && setAccess(a))
      .catch(() => !cancelled && setAccess({ canEdit: false, canTrash: false, canCopy: false }));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadAccess changes every render; the page is what matters
  }, [page.id]);

  // While access is loading the permission-gated items show disabled, so the
  // menu doesn't jump when the answer arrives; afterwards the denied ones go.
  const loading = access === null;
  const allow = (flag: boolean | undefined) => loading || !!flag;
  const isFavorite = tree.favoriteIds.includes(page.id);
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };

  return (
    <Popover open onClose={onClose} anchorRef={anchorRef} placement="bottom-start" width={232} role="menu">
      <MenuList>
        {allow(access?.canEdit) && (
          <MenuItem icon={<PenLine size={15} />} disabled={loading} onClick={run(onRename)}>
            {t("docsTree.rename")}
          </MenuItem>
        )}
        {onAddChild && page.type !== "database" && allow(access?.canEdit) && (
          <MenuItem icon={<Plus size={15} />} disabled={loading} onClick={run(() => onAddChild(page.id))}>
            {t("docsTree.addChild")}
          </MenuItem>
        )}
        {allow(access?.canEdit) && (
          <MenuItem icon={<FolderInput size={15} />} disabled={loading} onClick={run(onMove)}>
            {t("pageDetail.moveTo")}
          </MenuItem>
        )}
        {allow(access?.canCopy) && (
          <MenuItem icon={<CopyPlus size={15} />} disabled={loading} onClick={run(() => void tree.actions.duplicate(page))}>
            {t("pageDetail.duplicate")}
          </MenuItem>
        )}
        <MenuItem icon={<Link2 size={15} />} onClick={run(() => void tree.actions.copyLink(page.id))}>
          {t("pageDetail.copyLink")}
        </MenuItem>
        <MenuItem icon={<Star size={15} />} onClick={run(() => void tree.actions.toggleFavorite(page.id))}>
          {isFavorite ? t("pageDetail.favoriteOn") : t("pageDetail.favoriteOff")}
        </MenuItem>
        {allow(access?.canTrash) && (
          <>
            <MenuSeparator />
            <MenuItem
              icon={<Trash2 size={15} />}
              danger
              disabled={loading}
              onClick={run(() => void tree.actions.trash(page, { leave: isWithin(tree.activeId, page.id, tree.parentOf) }))}
            >
              {t("pageDetail.archive")}
            </MenuItem>
          </>
        )}
      </MenuList>
    </Popover>
  );
}

function TreeNode({ page, depth, ...tree }: TreeProps & { page: DocsTreePage; depth: number }) {
  const { t } = useTranslation(["docs", "common"]);
  const isDatabase = page.type === "database";
  // A database is a leaf in the tree: its rows are listed in its own view, never here.
  const children = isDatabase ? [] : (tree.byParent.get(page.id) ?? []);
  const isOpen = !isDatabase && tree.expanded.has(page.id);
  const isActive = tree.activeId === page.id;
  const [menuOpen, setMenuOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const dnd = useDocsDnd();
  const draggable = useDraggable({ id: `drag:${page.id}`, disabled: !dnd || renaming || page.pending });
  const droppable = useDroppable({
    id: rowDropId(page.id),
    // The row stays a target for the before/after zones; its middle ("inside") is refused by resolveTreeDrop.
    disabled: !dnd || page.pending,
    data: { kind: "row", pageId: page.id, expandedWithChildren: isOpen && children.length > 0, hasChildren: children.length > 0, isOpen },
  });
  const setRowRef = (node: HTMLDivElement | null) => {
    draggable.setNodeRef(node);
    droppable.setNodeRef(node);
  };
  const overThis = dnd?.hover?.kind === "row" && dnd.hover.pageId === page.id ? dnd.hover : null;
  const zone = overThis && dnd?.resolved ? overThis.zone : null;
  // After an expanded row, the page becomes its first child, so the line sits at the child indent.
  const lineDepth = zone === "after" && isOpen && children.length > 0 ? depth + 1 : depth;
  const hoverButton =
    "grid h-6 w-6 flex-none place-items-center rounded-[4px] text-text-3 opacity-0 hover:bg-surface-4 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100";

  // Asked for when the pointer reaches the menu button, so the items are usually ready by the click.
  const accessRef = useRef<{ at: number; promise: Promise<MenuAccess> } | null>(null);
  function loadAccess() {
    if (!accessRef.current || Date.now() - accessRef.current.at > ACCESS_FRESH_MS) {
      const promise = getPageMenuAccessFn({ data: page.id });
      promise.catch(() => (accessRef.current = null));
      accessRef.current = { at: Date.now(), promise };
    }
    return accessRef.current.promise;
  }

  if (page.pending) {
    return (
      <div aria-busy className="flex h-[30px] items-center rounded-[6px] pr-1 text-[14px] text-text-3 opacity-60" style={{ paddingLeft: 4 + depth * 14 }}>
        <span className="grid h-6 w-6 flex-none place-items-center">
          <PageIcon icon={page.icon} size={16} type={page.type} />
        </span>
        <span className="truncate pl-1.5">{page.title || t("untitled")}</span>
      </div>
    );
  }

  return (
    <div>
      <div
        ref={setRowRef}
        // Only the pointer listeners: the inner link and buttons are the keyboard focus targets, so no role/tabIndex on the row.
        {...draggable.listeners}
        className={cn(
          "group/row relative flex h-[30px] select-none items-center rounded-[6px] pr-1 text-[14px] text-text-2 [-webkit-touch-callout:none] hover:bg-surface-3",
          isActive && "bg-surface-4 font-medium text-text hover:bg-surface-4",
          menuOpen && "bg-surface-3",
          dnd?.dragSubtree.has(page.id) && "opacity-40",
          zone === "inside" && "bg-accent-soft ring-1 ring-inset ring-accent hover:bg-accent-soft",
          overThis && !dnd?.resolved && "cursor-not-allowed",
        )}
        style={{ paddingLeft: 4 + depth * 14 }}
      >
        {(zone === "before" || zone === "after") && (
          <span
            aria-hidden
            className={cn("pointer-events-none absolute right-1 z-10 h-[2px] rounded-full bg-accent", zone === "before" ? "-top-px" : "-bottom-px")}
            style={{ left: 4 + lineDepth * 14 }}
          />
        )}
        <button
          type="button"
          onClick={() => (isDatabase ? undefined : tree.toggle(page.id))}
          tabIndex={isDatabase ? -1 : undefined}
          aria-label={isOpen ? t("docsTree.collapse") : t("docsTree.expand")}
          aria-expanded={isOpen}
          className="relative grid h-6 w-6 flex-none place-items-center rounded-[4px] text-text-3 hover:bg-surface-4 hover:text-text"
        >
          <span className={cn("transition-opacity", !isDatabase && "group-hover/row:opacity-0")}>
            <PageIcon icon={page.icon} size={16} type={page.type} />
          </span>
          {!isDatabase && (
            <ChevronRight
              size={14}
              strokeWidth={2}
              className={cn("absolute opacity-0 transition group-hover/row:opacity-100", isOpen && "rotate-90")}
            />
          )}
        </button>
        {renaming ? (
          <RenameInput page={page} onDone={() => setRenaming(false)} onSave={(title) => void tree.actions.rename(page.id, title)} />
        ) : (
          <Link
            to="/docs/$pageId"
            params={{ pageId: page.id }}
            draggable={false}
            className="flex h-full min-w-0 flex-1 items-center pl-1.5 outline-none"
          >
            <span className={cn("truncate", !page.title && "text-text-3")}>{page.title || t("untitled")}</span>
          </Link>
        )}
        <button
          ref={menuRef}
          type="button"
          onPointerEnter={() => void loadAccess().catch(() => undefined)}
          onFocus={() => void loadAccess().catch(() => undefined)}
          onClick={() => setMenuOpen((v) => !v)}
          aria-label={t("pageDetail.moreActions")}
          title={t("pageDetail.moreActions")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          className={cn(hoverButton, menuOpen && "bg-surface-4 text-text opacity-100")}
        >
          <MoreHorizontal size={14} strokeWidth={2} />
        </button>
        {tree.onAddChild && !isDatabase && (
          <button
            type="button"
            onClick={() => tree.onAddChild!(page.id)}
            aria-label={t("docsTree.addChild")}
            title={t("docsTree.addChild")}
            className={hoverButton}
          >
            <Plus size={14} strokeWidth={2} />
          </button>
        )}
      </div>
      {menuOpen && (
        <RowMenu
          page={page}
          loadAccess={loadAccess}
          anchorRef={menuRef}
          onClose={() => setMenuOpen(false)}
          onRename={() => setRenaming(true)}
          onMove={() => setMoveOpen(true)}
          onAddChild={tree.onAddChild}
          tree={tree}
        />
      )}
      {moveOpen && (
        <MovePageDialog
          open
          onClose={() => setMoveOpen(false)}
          onChanged={tree.onChanged}
          page={{
            id: page.id,
            parentPageId: page.parentPageId,
            projectId: page.projectId,
            teamId: page.teamId,
            privateOwnerId: page.privateOwnerId,
            sharedWith: page.sharedWith,
          }}
        />
      )}
      {isOpen &&
        (children.length > 0 ? (
          children.map((child) => <TreeNode key={child.id} page={child} depth={depth + 1} {...tree} />)
        ) : (
          <p className="flex h-[28px] items-center text-[13px] text-text-3" style={{ paddingLeft: 4 + (depth + 1) * 14 + 28 }}>
            {t("docsTree.noPagesInside", { defaultValue: "No pages inside" })}
          </p>
        ))}
    </div>
  );
}

/**
 * Notion-style page tree. Every row's icon turns into a disclosure chevron
 * on hover; ancestors of the page being viewed open automatically so the
 * current page is always visible in the tree.
 */
export function DocsTree({
  pages,
  onAddChild,
  onChanged,
  emptyText,
}: {
  pages: DocsTreePage[];
  onAddChild?: (parentId: string) => void;
  /** Called after a row action changed the tree, for lists that hold pages in local state. Shell trees refresh via router.invalidate(). */
  onChanged?: () => Promise<unknown> | void;
  emptyText?: string;
}) {
  const { t } = useTranslation("docs");
  const { favoriteIds } = useLoaderData({ from: "/_app" });
  const actions = usePageActions({ onChanged });
  const parentOf = useMemo(() => new Map(pages.map((p) => [p.id, p.parentPageId])), [pages]);
  const params = useParams({ strict: false }) as { pageId?: string };
  const activeId = params.pageId;

  const byParent = useMemo(() => {
    const map = new Map<string | null, DocsTreePage[]>();
    const ids = new Set(pages.map((p) => p.id));
    for (const page of pages) {
      // A child whose parent isn't visible to this viewer surfaces at the root instead of vanishing.
      const key = page.parentPageId && ids.has(page.parentPageId) ? page.parentPageId : null;
      const list = map.get(key) ?? [];
      list.push(page);
      map.set(key, list);
    }
    return map;
  }, [pages]);

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const dnd = useDocsDnd();
  const subscribeExpand = dnd?.subscribeExpand;
  useEffect(
    () => subscribeExpand?.((id) => setExpanded((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))),
    [subscribeExpand],
  );

  useEffect(() => {
    if (!activeId) return;
    const parentOf = new Map(pages.map((p) => [p.id, p.parentPageId]));
    const ancestors: string[] = [];
    let cursor = parentOf.get(activeId) ?? null;
    while (cursor && !ancestors.includes(cursor)) {
      ancestors.push(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    if (ancestors.length === 0) return;
    setExpanded((prev) => {
      if (ancestors.every((a) => prev.has(a))) return prev;
      const next = new Set(prev);
      ancestors.forEach((a) => next.add(a));
      return next;
    });
  }, [activeId, pages]);

  function toggle(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const roots = byParent.get(null) ?? [];
  if (roots.length === 0) return <p className="px-2 py-1.5 text-[13px] text-text-3">{emptyText ?? t("docsTree.noPagesYet")}</p>;

  return (
    <div className="flex flex-col gap-px">
      {roots.map((page) => (
        <TreeNode
          key={page.id}
          page={page}
          depth={0}
          byParent={byParent}
          expanded={expanded}
          toggle={toggle}
          activeId={activeId}
          onAddChild={onAddChild}
          parentOf={parentOf}
          favoriteIds={favoriteIds}
          actions={actions}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}
