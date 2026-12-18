import { useRef, useState, type KeyboardEvent } from "react";
import { Columns3, Copy, MoreHorizontal, Pencil, Plus, Table2, Trash2 } from "lucide-react";
import { Button, IconButton } from "@kompast/ui/Button";
import { Dialog } from "@kompast/ui/Dialog";
import { MenuItem, MenuList, MenuSeparator } from "@kompast/ui/Menu";
import { Popover } from "@kompast/ui/Popover";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";
import { ReorderList } from "./Reorder";
import type { DbView } from "./utils";

const LayoutIcon = ({ layout }: { layout: "table" | "board" }) => (layout === "table" ? <Table2 size={14} strokeWidth={1.75} /> : <Columns3 size={14} strokeWidth={1.75} />);

/**
 * The view tabs of a database. With `canManage` the active tab has a menu (rename, duplicate, switch layout, delete),
 * "+" adds a view, and tabs can be dragged to reorder.
 */
export function ViewTabs({
  views,
  activeId,
  canManage,
  onSelect,
  onCreate,
  onRename,
  onDuplicate,
  onLayout,
  onDelete,
  onMove,
}: {
  views: DbView[];
  activeId: string;
  canManage: boolean;
  onSelect: (id: string) => void;
  onCreate: (layout: "table" | "board") => void;
  onRename: (id: string, name: string) => void;
  onDuplicate: (id: string) => void;
  onLayout: (id: string, layout: "table" | "board") => void;
  onDelete: (id: string) => void;
  onMove: (activeId: string, overId: string) => void;
}) {
  const { t } = useTranslation("database");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<DbView | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const active = views.find((v) => v.id === activeId);
  const listRef = useRef<HTMLDivElement>(null);

  /** ARIA tabs keyboard model (automatic activation): arrows move and wrap, Home/End jump; only the active tab is in the tab order. */
  function onTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key) || views.length === 0) return;
    const tabs = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
    const from = tabs.indexOf(e.target as HTMLElement);
    if (from < 0) return;
    const last = views.length - 1;
    const next = e.key === "ArrowRight" ? (from + 1) % views.length : e.key === "ArrowLeft" ? (from - 1 + views.length) % views.length : e.key === "Home" ? 0 : last;
    const target = views[next];
    if (!target) return;
    e.preventDefault();
    onSelect(target.id);
    requestAnimationFrame(() => listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus());
  }

  return (
    <div className="flex min-w-0 items-center gap-1">
      <div ref={listRef} role="tablist" aria-label={t("views.label")} onKeyDown={onTabKeyDown} className="min-w-0 overflow-x-auto">
        <ReorderList
          items={views}
          getId={(v) => v.id}
          getLabel={(v) => v.name}
          disabled={!canManage || views.length < 2}
          className="flex items-center gap-0.5"
          onMove={onMove}
          render={(view, api) => {
            const isActive = view.id === activeId;
            if (renamingId === view.id) {
              return <RenameField initial={view.name} onDone={(name) => { setRenamingId(null); if (name && name !== view.name) onRename(view.id, name); }} />;
            }
            return (
              <div className="flex items-center">
                <button
                  {...(canManage ? api.handleProps : {})}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => onSelect(view.id)}
                  onDoubleClick={() => canManage && isActive && setRenamingId(view.id)}
                  className={cn(
                    "flex h-8 flex-none items-center gap-1.5 whitespace-nowrap rounded-[6px] px-2.5 text-[13.5px] outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
                    isActive ? "bg-surface-3 font-medium text-text" : "text-text-2 hover:bg-surface-3 hover:text-text",
                  )}
                >
                  <LayoutIcon layout={view.layout} />
                  {view.name}
                </button>
                {canManage && isActive && (
                  <IconButton
                    ref={menuRef}
                    size="xs"
                    aria-label={t("views.menu", { name: view.name })}
                    aria-haspopup="menu"
                    aria-expanded={menuFor === view.id}
                    onClick={() => setMenuFor(menuFor === view.id ? null : view.id)}
                  >
                    <MoreHorizontal size={14} strokeWidth={2} />
                  </IconButton>
                )}
              </div>
            );
          }}
        />
      </div>
      {canManage && (
        <>
          <IconButton ref={addRef} aria-label={t("views.add")} title={t("views.add")} aria-haspopup="menu" aria-expanded={addOpen} onClick={() => setAddOpen((v) => !v)}>
            <Plus size={15} strokeWidth={2} />
          </IconButton>
          <Popover open={addOpen} onClose={() => setAddOpen(false)} anchorRef={addRef} width={200} role="menu" ariaLabel={t("views.add")}>
            <MenuList>
              <MenuItem icon={<Table2 size={14} strokeWidth={1.75} />} onClick={() => { setAddOpen(false); onCreate("table"); }}>
                {t("views.addTable")}
              </MenuItem>
              <MenuItem icon={<Columns3 size={14} strokeWidth={1.75} />} onClick={() => { setAddOpen(false); onCreate("board"); }}>
                {t("views.addBoard")}
              </MenuItem>
            </MenuList>
          </Popover>
          <Popover open={menuFor !== null && !!active} onClose={() => setMenuFor(null)} anchorRef={menuRef} width={220} role="menu" ariaLabel={active?.name}>
            {active && (
              <MenuList>
                <MenuItem icon={<Pencil size={14} strokeWidth={1.75} />} onClick={() => { setMenuFor(null); setRenamingId(active.id); }}>
                  {t("views.rename")}
                </MenuItem>
                <MenuItem icon={<Copy size={14} strokeWidth={1.75} />} onClick={() => { setMenuFor(null); onDuplicate(active.id); }}>
                  {t("views.duplicate")}
                </MenuItem>
                <MenuSeparator />
                <MenuItem icon={<Table2 size={14} strokeWidth={1.75} />} selected={active.layout === "table"} onClick={() => { setMenuFor(null); if (active.layout !== "table") onLayout(active.id, "table"); }}>
                  {t("views.layoutTable")}
                </MenuItem>
                <MenuItem icon={<Columns3 size={14} strokeWidth={1.75} />} selected={active.layout === "board"} onClick={() => { setMenuFor(null); if (active.layout !== "board") onLayout(active.id, "board"); }}>
                  {t("views.layoutBoard")}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  danger
                  icon={<Trash2 size={14} strokeWidth={1.75} />}
                  disabled={views.length < 2}
                  title={views.length < 2 ? t("views.lastView") : undefined}
                  onClick={() => { setMenuFor(null); setConfirmDelete(active); }}
                >
                  {t("views.delete")}
                </MenuItem>
              </MenuList>
            )}
          </Popover>
        </>
      )}
      <Dialog
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        size="sm"
        title={t("views.deleteTitle")}
        description={confirmDelete ? t("views.deleteBody", { name: confirmDelete.name }) : undefined}
        closeLabel={t("common.close")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (confirmDelete) onDelete(confirmDelete.id);
                setConfirmDelete(null);
              }}
            >
              {t("views.delete")}
            </Button>
          </>
        }
      >
        <span />
      </Dialog>
    </div>
  );
}

function RenameField({ initial, onDone }: { initial: string; onDone: (name: string) => void }) {
  const { t } = useTranslation("database");
  const [draft, setDraft] = useState(initial);
  const finished = useRef(false);
  function finish(save: boolean) {
    if (finished.current) return;
    finished.current = true;
    onDone(save ? draft.trim() : "");
  }
  return (
    <input
      autoFocus
      value={draft}
      maxLength={100}
      aria-label={t("views.rename")}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") {
          e.stopPropagation();
          finish(false);
        }
      }}
      className="kp-input h-8 w-[140px] text-[13.5px]"
    />
  );
}
