import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Link } from "@tanstack/react-router";
import { DndContext, useDraggable, useDroppable, type DragEndEvent } from "@dnd-kit/core";
import { ArrowDown, ArrowUp, EyeOff, GripVertical, Pencil, Plus } from "lucide-react";
import { Button } from "@kompast/ui/Button";
import { EmptyState, SkeletonRows } from "@kompast/ui/EmptyState";
import { MenuItem, MenuList, MenuSeparator } from "@kompast/ui/Menu";
import { Popover } from "@kompast/ui/Popover";
import type { DatabaseViewConfig } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { useBoardSensors } from "@/lib/dnd-sensors";
import { cn } from "@/lib/cn";
import { PersonChip, PropertyCell } from "./cells";
import { useDatabase } from "./context";
import { TypeIcon } from "./icons";
import { useDndAccessibility } from "./dnd-a11y";
import { formatMoment, moveTarget, setColumnWidth, toggleVisible, type ColumnInfo, type DbRow } from "./utils";

const GUTTER = 28;
const DEFAULT_WIDTH = 180;
const TITLE_WIDTH = 280;
export const isPendingRow = (id: string) => id.startsWith("pending-");

export function widthOf(config: DatabaseViewConfig, id: string) {
  return config.columnWidths?.[id] ?? (id === "title" ? TITLE_WIDTH : DEFAULT_WIDTH);
}

/** The table layout: sticky header, resizable columns, inline editing, manual row order (only without a sort), paging. */
export function TableLayout({
  rows,
  total,
  hasMore,
  loading,
  loadingMore,
  config,
  byId,
  filtered,
  manualOrder,
  embedded,
  renameRowId,
  onConfig,
  onNew,
  onLoadMore,
  onMoveRow,
  onEditProperty,
  onClearFilters,
}: {
  rows: DbRow[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  config: DatabaseViewConfig;
  byId: Map<string, ColumnInfo>;
  /** A filter or search is narrowing the rows. */
  filtered: boolean;
  /** Rows can be dragged: edit access and no sort. */
  manualOrder: boolean;
  embedded: boolean;
  renameRowId: string | null;
  onConfig: (next: DatabaseViewConfig) => void;
  onNew: () => void;
  onLoadMore: () => void;
  onMoveRow: (rowId: string, target: { beforeId?: string; afterId?: string }) => void;
  onEditProperty: (column: ColumnInfo) => void;
  onClearFilters: () => void;
}) {
  const { t } = useTranslation("database");
  const { canEdit } = useDatabase();
  const sensors = useBoardSensors({ keyboard: true });
  const columns = useMemo(() => config.visibleProperties.map((id) => byId.get(id)).filter((c): c is ColumnInfo => !!c), [config.visibleProperties, byId]);
  // Live width while a column is being dragged; committed to the config on release.
  const [live, setLive] = useState<{ id: string; width: number } | null>(null);
  const width = (id: string) => (live?.id === id ? live.width : widthOf(config, id));
  const totalWidth = GUTTER + columns.reduce((sum, c) => sum + width(c.id), 0);
  const ids = useMemo(() => rows.map((r) => r.pageId), [rows]);
  const rowLabel = useCallback((id: string | number) => rows.find((r) => r.pageId === id)?.title || t("untitled"), [rows, t]);
  const accessibility = useDndAccessibility(rowLabel);

  function onDragEnd(e: DragEndEvent) {
    if (!e.over || e.active.id === e.over.id) return;
    const target = moveTarget(ids, String(e.active.id), String(e.over.id));
    if (target) onMoveRow(String(e.active.id), target);
  }

  if (!loading && rows.length === 0) {
    return filtered ? (
      <EmptyState
        title={t("table.noMatches")}
        description={t("table.noMatchesHint")}
        action={
          <Button variant="outline" onClick={onClearFilters}>
            {t("table.clearFilters")}
          </Button>
        }
      />
    ) : (
      <EmptyState
        title={t("table.empty")}
        description={canEdit ? t("table.emptyHint") : undefined}
        action={
          canEdit ? (
            <Button variant="primary" onClick={onNew}>
              <Plus size={15} strokeWidth={2} />
              {t("toolbar.new")}
            </Button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="flex flex-col">
      <div className={cn("overflow-auto rounded-[8px] border border-border bg-surface", embedded ? "max-h-[520px]" : "max-h-[calc(100vh-300px)] min-h-[200px]")}>
        <div role="grid" aria-rowcount={total} style={{ minWidth: `max(100%, ${totalWidth}px)` }}>
          <div role="row" className="sticky top-0 z-10 flex border-b border-border bg-surface-2">
            {columns.map((column, i) => (
              <HeaderCell
                key={column.id}
                column={column}
                width={width(column.id)}
                first={i === 0}
                sortDirection={config.sorts.find((s) => s.propertyId === column.id)?.direction ?? null}
                config={config}
                onConfig={onConfig}
                onEdit={onEditProperty}
                onResize={(w) => setLive({ id: column.id, width: w })}
                onResizeEnd={(w) => {
                  setLive(null);
                  onConfig(setColumnWidth(config, column.id, w));
                }}
              />
            ))}
            <div aria-hidden className="min-w-0 flex-1 border-l border-border" />
          </div>
          {loading && rows.length === 0 ? (
            <SkeletonRows rows={5} className="p-2" />
          ) : (
            <DndContext sensors={sensors} onDragEnd={onDragEnd} accessibility={accessibility}>
              {rows.map((row) => (
                <TableRow key={row.pageId} row={row} columns={columns} width={width} draggable={manualOrder && !isPendingRow(row.pageId)} rename={renameRowId === row.pageId} />
              ))}
            </DndContext>
          )}
          {canEdit && (
            <button
              type="button"
              onClick={onNew}
              className="flex h-9 w-full items-center gap-1.5 px-3 text-left text-[13.5px] text-text-3 hover:bg-surface-2 hover:text-text"
              style={{ position: "sticky", left: 0 }}
            >
              <Plus size={14} strokeWidth={2} />
              {t("toolbar.new")}
            </button>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 px-1 pt-2 text-[12.5px] text-text-3">
        <span aria-live="polite">{t("table.count", { count: total })}</span>
        {hasMore && (
          <Button variant="outline" size="sm" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? t("table.loading") : t("table.loadMore")}
          </Button>
        )}
      </div>
    </div>
  );
}

function HeaderCell({
  column,
  width,
  first,
  sortDirection,
  config,
  onConfig,
  onEdit,
  onResize,
  onResizeEnd,
}: {
  column: ColumnInfo;
  width: number;
  first: boolean;
  sortDirection: "asc" | "desc" | null;
  config: DatabaseViewConfig;
  onConfig: (next: DatabaseViewConfig) => void;
  onEdit: (column: ColumnInfo) => void;
  onResize: (width: number) => void;
  onResizeEnd: (width: number) => void;
}) {
  const { t } = useTranslation("database");
  const { canEdit } = useDatabase();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ startX: number; startWidth: number; width: number } | null>(null);

  function startResize(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startWidth: width, width };
  }
  function moveResize(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d) return;
    d.width = Math.min(800, Math.max(60, d.startWidth + e.clientX - d.startX));
    onResize(d.width);
  }
  function endResize() {
    const d = drag.current;
    drag.current = null;
    if (d && d.width !== d.startWidth) onResizeEnd(d.width);
    else if (d) onResizeEnd(d.startWidth);
  }
  function keyResize(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    onResizeEnd(width + (e.key === "ArrowRight" ? 16 : -16));
  }

  const style: CSSProperties = { width, minWidth: width };
  const body = (
    <div className="relative flex h-9 items-center" style={first ? { width: width + GUTTER, minWidth: width + GUTTER } : style}>
      {first && <span style={{ width: GUTTER }} className="flex-none" />}
      <button
        ref={ref}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left text-[13px] font-medium text-text-2 outline-none hover:bg-surface-3 focus-visible:bg-surface-3"
      >
        <TypeIcon type={column.type} />
        <span className="truncate">{column.name}</span>
        {sortDirection === "asc" && <ArrowUp size={12} strokeWidth={2} className="flex-none text-accent" aria-label={t("sort.ascending")} />}
        {sortDirection === "desc" && <ArrowDown size={12} strokeWidth={2} className="flex-none text-accent" aria-label={t("sort.descending")} />}
      </button>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("table.resize", { name: column.name })}
        tabIndex={0}
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
        onKeyDown={keyResize}
        className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize touch-none hover:bg-accent focus-visible:bg-accent"
      />
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={ref} width={220} role="menu" ariaLabel={column.name}>
        <MenuList>
          <MenuItem
            icon={<ArrowUp size={14} strokeWidth={2} />}
            selected={sortDirection === "asc"}
            onClick={() => {
              setOpen(false);
              onConfig({ ...config, sorts: [{ propertyId: column.id, direction: "asc" }] });
            }}
          >
            {t("sort.ascending")}
          </MenuItem>
          <MenuItem
            icon={<ArrowDown size={14} strokeWidth={2} />}
            selected={sortDirection === "desc"}
            onClick={() => {
              setOpen(false);
              onConfig({ ...config, sorts: [{ propertyId: column.id, direction: "desc" }] });
            }}
          >
            {t("sort.descending")}
          </MenuItem>
          {sortDirection && (
            <MenuItem
              onClick={() => {
                setOpen(false);
                onConfig({ ...config, sorts: config.sorts.filter((s) => s.propertyId !== column.id) });
              }}
            >
              {t("sort.remove")}
            </MenuItem>
          )}
          {column.id !== "title" && (
            <>
              <MenuSeparator />
              <MenuItem
                icon={<EyeOff size={14} strokeWidth={2} />}
                onClick={() => {
                  setOpen(false);
                  onConfig(toggleVisible(config, column.id));
                }}
              >
                {t("properties.hideShort")}
              </MenuItem>
            </>
          )}
          {canEdit && column.property && (
            <MenuItem
              icon={<Pencil size={14} strokeWidth={2} />}
              onClick={() => {
                setOpen(false);
                onEdit(column);
              }}
            >
              {t("properties.editShort")}
            </MenuItem>
          )}
        </MenuList>
      </Popover>
    </div>
  );
  return first ? (
    <div role="columnheader" className="sticky left-0 z-[2] flex-none border-r border-border bg-surface-2">
      {body}
    </div>
  ) : (
    <div role="columnheader" className="flex-none border-l border-border first:border-l-0" style={style}>
      {body}
    </div>
  );
}

function TableRow({
  row,
  columns,
  width,
  draggable,
  rename,
}: {
  row: DbRow;
  columns: ColumnInfo[];
  width: (id: string) => number;
  draggable: boolean;
  rename: boolean;
}) {
  const { t } = useTranslation("database");
  const { setValues, canEdit, locale, personName } = useDatabase();
  const { attributes, listeners, setNodeRef: setDragRef, transform, isDragging } = useDraggable({ id: row.pageId, disabled: !draggable });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id: row.pageId });
  const pending = isPendingRow(row.pageId);

  return (
    <div
      role="row"
      ref={(el) => {
        setDragRef(el);
        setDropRef(el);
      }}
      style={transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`, position: "relative", zIndex: 4 } : undefined}
      className={cn("group/row flex border-b border-border bg-surface", isDragging && "opacity-60", isOver && !isDragging && "bg-accent-soft", pending && "opacity-70")}
    >
      {columns.map((column, i) => {
        const w = width(column.id);
        if (i === 0) {
          return (
            <div key={column.id} role="gridcell" className="sticky left-0 z-[1] flex flex-none items-stretch border-r border-border bg-surface group-hover/row:bg-surface-2" style={{ width: w + GUTTER, minWidth: w + GUTTER }}>
              <span style={{ width: GUTTER }} className="grid flex-none place-items-center">
                {draggable && (
                  <button
                    type="button"
                    {...attributes}
                    {...listeners}
                    aria-label={t("reorder.handle")}
                    className="grid h-6 w-5 cursor-grab touch-none place-items-center rounded text-text-3 opacity-0 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
                  >
                    <GripVertical size={14} strokeWidth={2} />
                  </button>
                )}
              </span>
              <TitleCell row={row} canEdit={canEdit && !pending} startRenaming={rename} onRename={(title) => setValues(row.pageId, { title })} />
            </div>
          );
        }
        return (
          <div key={column.id} role="gridcell" className="flex-none overflow-hidden border-l border-border group-hover/row:bg-surface-2" style={{ width: w, minWidth: w }}>
            {column.property ? (
              <PropertyCell
                property={column.property}
                value={row.values[column.id]}
                canEdit={canEdit && !pending}
                layout="cell"
                onChange={(v) => setValues(row.pageId, { [column.id]: v })}
              />
            ) : (
              <div className="flex h-full min-h-[34px] items-center px-2 text-[13.5px] text-text-2">
                {column.id === "created_time" && formatMoment(row.createdAt, locale)}
                {column.id === "last_edited_time" && formatMoment(row.updatedAt, locale)}
                {column.id === "created_by" && row.createdBy && <PersonChip name={personName(row.createdBy)} />}
              </div>
            )}
          </div>
        );
      })}
      <div aria-hidden className="min-w-0 flex-1 border-l border-border group-hover/row:bg-surface-2" />
    </div>
  );
}

function TitleCell({ row, canEdit, startRenaming, onRename }: { row: DbRow; canEdit: boolean; startRenaming: boolean; onRename: (title: string) => void }) {
  const { t } = useTranslation("database");
  const [editing, setEditing] = useState(startRenaming);
  const [draft, setDraft] = useState(row.title);
  const cancelled = useRef(false);
  const pending = isPendingRow(row.pageId);

  useEffect(() => {
    if (startRenaming) setEditing(true);
  }, [startRenaming]);
  useEffect(() => {
    if (editing) {
      cancelled.current = false;
      setDraft(row.title);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  function commit() {
    setEditing(false);
    if (cancelled.current) return;
    const title = draft.trim();
    if (title !== row.title) onRename(title);
  }

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        aria-label={t("table.rowTitle")}
        placeholder={t("untitled")}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            cancelled.current = true;
            setEditing(false);
          }
        }}
        className="min-w-0 flex-1 bg-surface px-2 text-[13.5px] font-medium outline outline-2 -outline-offset-2 outline-accent"
      />
    );
  }
  return (
    <div className="flex min-h-[34px] min-w-0 flex-1 items-center gap-1 pr-1">
      {pending ? (
        <span className="min-w-0 flex-1 truncate px-2 text-[13.5px] font-medium">{row.title || t("untitled")}</span>
      ) : (
        <Link
          to="/docs/$pageId"
          params={{ pageId: row.pageId }}
          className={cn("min-w-0 flex-1 truncate rounded-[4px] px-2 py-1.5 text-[13.5px] font-medium outline-none hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", !row.title && "text-text-3")}
        >
          {row.icon ? <span className="mr-1.5">{row.icon}</span> : null}
          {row.title || t("untitled")}
        </Link>
      )}
      {canEdit && (
        <button
          type="button"
          onClick={() => setEditing(true)}
          aria-label={t("table.renameRow")}
          title={t("table.renameRow")}
          className="grid h-6 w-6 flex-none place-items-center rounded text-text-3 opacity-0 hover:bg-surface-3 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
        >
          <Pencil size={12} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}
