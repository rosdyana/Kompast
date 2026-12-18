import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { DndContext, DragOverlay, useDraggable, useDroppable, type DragEndEvent, type DragStartEvent, type UniqueIdentifier } from "@dnd-kit/core";
import { Plus } from "lucide-react";
import { Button, IconButton } from "@kompast/ui/Button";
import { EmptyState, SkeletonRows } from "@kompast/ui/EmptyState";
import type { DatabaseViewConfig } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { useBoardSensors, useSuppressClickAfterDrag } from "@/lib/dnd-sensors";
import { cn } from "@/lib/cn";
import { OptionLozenge, PersonChip, PropertyCell } from "./cells";
import { useDatabase } from "./context";
import { useDndAccessibility } from "./dnd-a11y";
import { isPendingRow } from "./TableLayout";
import { NO_VALUE_COLUMN, formatMoment, groupRows, moveTarget, type ColumnInfo, type DbProperty, type DbRow } from "./utils";

const colId = (key: string) => `col:${key}`;
/** A row can sit in several columns (several people), so a card's drag/drop id includes its column. */
const cardId = (columnKey: string, rowId: string) => `card:${columnKey}:${rowId}`;
interface CardData {
  rowId: string;
  columnKey: string;
}
const cardData = (data: { current?: unknown } | undefined | null): CardData | null => {
  const d = data?.current as Partial<CardData> | undefined;
  return d && typeof d.rowId === "string" && typeof d.columnKey === "string" ? { rowId: d.rowId, columnKey: d.columnKey } : null;
};

/** Board layout: one column per option (or person) of the group-by property, plus "No value". */
export function BoardLayout({
  rows,
  total,
  hasMore,
  loading,
  loadingMore,
  config,
  byId,
  groupBy,
  filtered,
  manualOrder,
  renameRowId,
  onNew,
  onLoadMore,
  onMoveWithin,
  onMoveAcross,
  onClearFilters,
}: {
  rows: DbRow[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  config: DatabaseViewConfig;
  byId: Map<string, ColumnInfo>;
  groupBy: DbProperty | null;
  filtered: boolean;
  manualOrder: boolean;
  renameRowId: string | null;
  onNew: (columnKey: string) => void;
  onLoadMore: () => void;
  onMoveWithin: (rowId: string, target: { beforeId?: string; afterId?: string }) => void;
  onMoveAcross: (rowId: string, fromKey: string, toKey: string, overRowId: string | null) => void;
  onClearFilters: () => void;
}) {
  const { t } = useTranslation("database");
  const { canEdit, people } = useDatabase();
  const sensors = useBoardSensors({ keyboard: true });
  const suppress = useSuppressClickAfterDrag();
  const [dragging, setDragging] = useState<DbRow | null>(null);
  const type = groupBy?.type === "person" ? "person" : "select";
  // Option ids (select) or everyone who can see the database (person), in column order.
  const columnValues = useMemo(
    () => (!groupBy ? [] : type === "select" ? (groupBy.options.options ?? []).map((o) => o.id) : people.map((p) => p.id)),
    [groupBy, type, people],
  );
  const columns = useMemo(
    () => (groupBy ? groupRows(rows, groupBy.id, type, columnValues, config.hideEmptyGroups === true) : []),
    [rows, groupBy, type, columnValues, config.hideEmptyGroups],
  );
  const { personName } = useDatabase();
  const columnName = useCallback(
    (key: string) => (key === NO_VALUE_COLUMN ? t("board.noValue", { name: groupBy?.name ?? "" }) : type === "select" ? (groupBy?.options.options?.find((o) => o.id === key)?.name ?? "") : personName(key)),
    [groupBy, type, personName, t],
  );
  const labelOf = useCallback(
    (id: UniqueIdentifier) => {
      const s = String(id);
      if (s.startsWith("col:")) return columnName(s.slice(4));
      const m = /^card:(.*?):(.+)$/.exec(s);
      return m ? rows.find((r) => r.pageId === m[2])?.title || t("untitled") : "";
    },
    [columnName, rows, t],
  );
  const accessibility = useDndAccessibility(labelOf);
  const cardColumns = useMemo(() => config.visibleProperties.filter((id) => id !== "title" && id !== groupBy?.id).map((id) => byId.get(id)).filter((c): c is ColumnInfo => !!c), [config.visibleProperties, byId, groupBy]);

  if (!groupBy) {
    return <EmptyState title={t("board.noGroupBy")} description={t("board.noGroupByHint")} />;
  }
  const group = groupBy;

  function onDragStart(e: DragStartEvent) {
    suppress.arm();
    const d = cardData(e.active.data);
    setDragging(rows.find((r) => r.pageId === d?.rowId) ?? null);
  }

  function onDragEnd(e: DragEndEvent) {
    setDragging(null);
    if (!e.over) return;
    const active = cardData(e.active.data);
    if (!active) return;
    const overId = String(e.over.id);
    const overCard = cardData(e.over.data);
    const toKey = overCard ? overCard.columnKey : overId.startsWith("col:") ? overId.slice(4) : null;
    if (toKey === null || !columns.some((c) => c.key === toKey)) return;
    const overRowId = overCard ? overCard.rowId : null;
    if (active.columnKey === toKey) {
      const column = columns.find((c) => c.key === toKey)!;
      if (!manualOrder || !overRowId || overRowId === active.rowId) return;
      const target = moveTarget(
        column.rows.map((r) => r.pageId),
        active.rowId,
        overRowId,
      );
      if (target) onMoveWithin(active.rowId, target);
      return;
    }
    onMoveAcross(active.rowId, active.columnKey, toKey, overRowId);
  }

  function label(key: string) {
    if (key === NO_VALUE_COLUMN) return <span className="text-[13px] font-medium text-text-2">{t("board.noValue", { name: group.name })}</span>;
    if (type === "select") {
      const option = group.options.options?.find((o) => o.id === key);
      return option ? <OptionLozenge name={option.name} color={option.color} /> : null;
    }
    return <PersonLabel id={key} />;
  }

  if (!loading && rows.length === 0 && columns.length === 0) {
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
      <EmptyState title={t("table.empty")} description={canEdit ? t("table.emptyHint") : undefined} />
    );
  }

  return (
    <div className="flex flex-col">
      {loading && rows.length === 0 ? (
        <SkeletonRows rows={5} className="p-2" />
      ) : (
        <DndContext sensors={sensors} accessibility={accessibility} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
          <div className="flex items-start gap-3 overflow-x-auto pb-2">
            {columns.map((column) => (
              <BoardColumnView
                key={column.key}
                columnKey={column.key}
                rows={column.rows}
                header={label(column.key)}
                cardColumns={cardColumns}
                manualOrder={manualOrder}
                renameRowId={renameRowId}
                onNew={() => onNew(column.key)}
              />
            ))}
          </div>
          <DragOverlay dropAnimation={null}>{dragging ? <CardBody row={dragging} cardColumns={cardColumns} overlay /> : null}</DragOverlay>
        </DndContext>
      )}
      <div className="flex items-center justify-between gap-2 px-1 pt-1 text-[12.5px] text-text-3">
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

function PersonLabel({ id }: { id: string }) {
  const { personName } = useDatabase();
  return <PersonChip name={personName(id)} />;
}

function BoardColumnView({
  columnKey,
  rows,
  header,
  cardColumns,
  manualOrder,
  renameRowId,
  onNew,
}: {
  columnKey: string;
  rows: DbRow[];
  header: React.ReactNode;
  cardColumns: ColumnInfo[];
  manualOrder: boolean;
  renameRowId: string | null;
  onNew: () => void;
}) {
  const { t } = useTranslation("database");
  const { canEdit } = useDatabase();
  const { setNodeRef, isOver } = useDroppable({ id: colId(columnKey) });
  return (
    <section
      ref={setNodeRef}
      aria-label={t("board.columnLabel", { count: rows.length })}
      className={cn("flex w-[280px] flex-none flex-col rounded-[8px] bg-surface-2 p-2", isOver && "outline outline-2 -outline-offset-2 outline-accent")}
    >
      <header className="flex items-center gap-2 px-1 pb-2">
        <div className="flex min-w-0 flex-1 items-center">{header}</div>
        <span className="text-[12px] tabular-nums text-text-3">{rows.length}</span>
        {canEdit && (
          <IconButton size="xs" aria-label={t("board.newInColumn")} title={t("board.newInColumn")} onClick={onNew}>
            <Plus size={14} strokeWidth={2} />
          </IconButton>
        )}
      </header>
      <div className="flex min-h-[8px] flex-col gap-2">
        {rows.map((row) => (
          <BoardCard key={row.pageId} columnKey={columnKey} row={row} cardColumns={cardColumns} draggable={canEdit && !isPendingRow(row.pageId)} manualOrder={manualOrder} rename={renameRowId === row.pageId} />
        ))}
      </div>
      {canEdit && (
        <button type="button" onClick={onNew} className="mt-2 flex h-8 items-center gap-1.5 rounded-[6px] px-2 text-left text-[13px] text-text-3 hover:bg-surface-3 hover:text-text">
          <Plus size={14} strokeWidth={2} />
          {t("toolbar.new")}
        </button>
      )}
    </section>
  );
}

function BoardCard({ columnKey, row, cardColumns, draggable, manualOrder, rename }: { columnKey: string; row: DbRow; cardColumns: ColumnInfo[]; draggable: boolean; manualOrder: boolean; rename: boolean }) {
  const data: CardData = { rowId: row.pageId, columnKey };
  const { attributes, listeners, setNodeRef: setDragRef, isDragging } = useDraggable({ id: cardId(columnKey, row.pageId), data, disabled: !draggable });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id: cardId(columnKey, row.pageId), data });
  void manualOrder;
  return (
    <div
      ref={(el) => {
        setDragRef(el);
        setDropRef(el);
      }}
      {...attributes}
      {...listeners}
      role="group"
      className={cn("touch-manipulation rounded-[8px]", isDragging && "opacity-40", isOver && !isDragging && "ring-2 ring-accent")}
    >
      <CardBody row={row} cardColumns={cardColumns} rename={rename} />
    </div>
  );
}

function CardBody({ row, cardColumns, overlay, rename }: { row: DbRow; cardColumns: ColumnInfo[]; overlay?: boolean; rename?: boolean }) {
  const { t } = useTranslation("database");
  const { properties, locale, personName, setValues, canEdit } = useDatabase();
  void properties;
  const pending = isPendingRow(row.pageId);
  const [renaming, setRenaming] = useState(rename === true);
  useEffect(() => {
    if (rename) setRenaming(true);
  }, [rename]);
  const shown = cardColumns.filter((c) => (c.property ? row.values[c.id] !== undefined : c.id === "created_by" ? !!row.createdBy : true));
  return (
    <div className={cn("rounded-[8px] border border-border bg-surface p-2.5 shadow-card", overlay && "rotate-1 shadow-kp")}>
      {renaming && canEdit ? (
        <RenameInline
          title={row.title}
          onDone={(title) => {
            setRenaming(false);
            if (title !== null) setValues(row.pageId, { title });
          }}
        />
      ) : pending ? (
        <span className="block truncate text-[13.5px] font-medium">{row.title || t("untitled")}</span>
      ) : (
        <Link to="/docs/$pageId" params={{ pageId: row.pageId }} className={cn("block truncate rounded-[4px] text-[13.5px] font-medium outline-none hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", !row.title && "text-text-3")}>
          {row.icon ? <span className="mr-1.5">{row.icon}</span> : null}
          {row.title || t("untitled")}
        </Link>
      )}
      {shown.length > 0 && (
        <dl className="mt-1.5 flex flex-col gap-0.5">
          {shown.map((c) => (
            <div key={c.id} className="flex min-w-0 items-center">
              <dt className="sr-only">{c.name}</dt>
              <dd className="min-w-0 flex-1 text-[12.5px] text-text-2">
                {c.property ? (
                  <PropertyCell property={c.property} value={row.values[c.id]} canEdit={false} layout="cell" onChange={() => undefined} />
                ) : c.id === "created_by" ? (
                  row.createdBy && <PersonChip name={personName(row.createdBy)} />
                ) : (
                  <span className="px-2">{formatMoment(c.id === "created_time" ? row.createdAt : row.updatedAt, locale)}</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function RenameInline({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  const { t } = useTranslation("database");
  const [draft, setDraft] = useState(title);
  const finished = useRef(false);
  function finish(save: boolean) {
    if (finished.current) return;
    finished.current = true;
    onDone(save && draft.trim() !== title ? draft.trim() : null);
  }
  return (
    <input
      autoFocus
      value={draft}
      aria-label={t("table.rowTitle")}
      placeholder={t("untitled")}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => finish(true)}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      className="w-full bg-surface text-[13.5px] font-medium outline outline-2 -outline-offset-2 outline-accent"
    />
  );
}
