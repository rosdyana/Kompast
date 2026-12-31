import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link, useLoaderData } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical, Layers, Link2, ListOrdered, Maximize2, Minimize2, Pencil, Plus, X } from "lucide-react";
import { useCopyIssueLink } from "@/components/shared/use-copy-issue-link";
import { DndContext, useDraggable, useDroppable, type DragEndEvent } from "@dnd-kit/core";
import { Avatar, UnassignedAvatar } from "@kompast/ui/Avatar";
import { CountPill } from "@kompast/ui/Badge";
import { Button } from "@kompast/ui/Button";
import { Lozenge, StatusDot } from "@kompast/ui/Lozenge";
import { IssueTypeIcon } from "@kompast/ui/IssueTypeIcon";
import { PriorityIcon } from "@kompast/ui/PriorityIcon";
import { SelectMenu, type SelectOption } from "@kompast/ui/SelectMenu";
import { Popover } from "@kompast/ui/Popover";
import { useToast } from "@kompast/ui/Toast";
import { normalizeTableViewConfig, resolveStatusOrder, type SortField, type SortRule } from "@kompast/core/table-view-config";
import { useTranslation, type SupportedLocale } from "@kompast/i18n";
import { getProjectBoardFn, updateTableViewFn } from "@/lib/server-fns/projects";
import { reorderSprintIssueFn } from "@/lib/server-fns/sprints";
import { moveIssueFn, setIssuesEpicFn } from "@/lib/server-fns/issues";
import {
  updateIssueAssigneeFn,
  updateIssueDatesFn,
  updateIssueEpicFn,
  updateIssuePriorityFn,
  updateIssueStoryPointsFn,
  updateIssueTitleFn,
  updateIssueTypeFn,
} from "@/lib/server-fns/issue-detail";
import { priorityOrderByKey, sortIssues, applyFilters, computeReorderTargets } from "@/lib/table-view-utils";
import { compareAssigneeGroups, useBoardSensors } from "./project-shared";
import { useWorkbench } from "@/components/shell/WorkbenchContext";
import { cn } from "@/lib/cn";
import { FilterBuilder } from "./FilterBuilder";
import { useIssueSaves, type IssueChange, type IssuePatch } from "./optimistic-issues";

type BoardData = Awaited<ReturnType<typeof getProjectBoardFn>>;
type BaseIssue = BoardData["columns"][number]["issues"][number];
type FlatIssue = BaseIssue & { columnId: string; columnName: string; columnColor: string; sprintRank?: string | null };

const INTL_LOCALE: Record<SupportedLocale, string> = { en: "en-US", id: "id-ID", "zh-Hant": "zh-Hant-TW" };
const SORT_FIELDS: SortField[] = ["manual", "priority", "dueDate", "points", "key", "epic", "label", "status", "title", "assignee"];
const SORT_FIELD_LABEL_KEY: Record<SortField, string> = {
  manual: "tableView.sortByManual",
  priority: "tableView.sortByPriority",
  dueDate: "tableView.sortByDueDate",
  points: "tableView.sortByPoints",
  key: "tableView.sortByKey",
  epic: "tableView.sortByEpic",
  label: "tableView.sortByLabel",
  status: "tableView.sortByStatus",
  title: "tableView.sortByTitle",
  assignee: "tableView.sortByAssignee",
};

/** Date-only value as YYYY-MM-DD in local time (what <input type="date"> reads/writes). */
function toDateInput(value: string | Date | null | undefined) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const cellButton =
  "flex h-8 min-w-0 items-center gap-2 rounded-[5px] px-2 text-left outline-none transition-colors hover:bg-surface-3 focus-visible:bg-surface-3 focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:hover:bg-transparent";

/** A cell whose value is picked from a list (status, assignee, priority, type). */
function PickerCell({
  display,
  options,
  value,
  onSelect,
  label,
  width = 240,
  className,
}: {
  display: ReactNode;
  options: SelectOption[];
  value: string;
  onSelect: (v: string) => void;
  label: string;
  width?: number;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(cellButton, className ?? "w-full")}
      >
        {display}
      </button>
      <SelectMenu open={open} onClose={() => setOpen(false)} anchorRef={ref} width={width} options={options} value={value} onSelect={onSelect} />
    </>
  );
}

/** Click-to-edit text/number/date cell. Enter or blur saves, Escape cancels. */
function InlineInputCell({
  display,
  initial,
  type,
  label,
  onSave,
  align = "left",
}: {
  display: ReactNode;
  initial: string;
  type: "text" | "number" | "date";
  label: string;
  onSave: (value: string) => void;
  align?: "left" | "right";
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(initial);
  const cancelled = useRef(false);

  function commit() {
    setEditing(false);
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    if (draft !== initial) onSave(draft);
  }

  if (editing) {
    return (
      <input
        autoFocus
        type={type}
        aria-label={label}
        value={draft}
        min={type === "number" ? 0 : undefined}
        step={type === "number" ? "0.5" : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            cancelled.current = true;
            e.currentTarget.blur();
          }
        }}
        className={cn("kp-field h-8 w-full tabular-nums", align === "right" && "text-right")}
      />
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => {
        setDraft(initial);
        setEditing(true);
      }}
      className={cn(cellButton, "w-full tabular-nums", align === "right" && "justify-end")}
    >
      {display}
    </button>
  );
}

function TableRow({
  issue,
  data,
  usersById,
  memberOptions,
  showDragHandle,
  dragEnabled,
  intlLocale,
  selected,
  onToggleSelect,
}: {
  issue: FlatIssue;
  data: BoardData;
  usersById: Map<string, { name: string }>;
  memberOptions: SelectOption[];
  showDragHandle: boolean;
  dragEnabled: boolean;
  intlLocale: string;
  selected: boolean;
  /** shiftKey: extend the selection from the last toggled row to this one. */
  onToggleSelect: (shiftKey: boolean) => void;
}) {
  const { t } = useTranslation("board");
  const toast = useToast();
  const { t: tCommon } = useTranslation("common");
  const copyIssueLink = useCopyIssueLink();
  const saveIssue = useIssueSaves();
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(issue.title);
  const { attributes, listeners, setNodeRef: setDragRef, transform, isDragging } = useDraggable({ id: issue.id, disabled: !dragEnabled });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id: issue.id });
  const style = transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`, opacity: isDragging ? 0.5 : 1 } : undefined;

  // The board data given to the table already has unconfirmed edits drawn on it.
  const view = issue;
  const type = data.issueTypes.find((tp) => tp.id === view.typeId);
  const priority = data.priorityLevels.find((p) => p.key === view.priority);
  const assignee = view.assigneeId ? usersById.get(view.assigneeId) : undefined;
  const epic = view.epicId ? data.candidateEpics.find((e) => e.id === view.epicId) : undefined;
  // Epics themselves sit at the top of the hierarchy and can't be filed under another epic.
  const canHaveEpic = type?.hierarchyLevel !== 0;
  const teamId = data.project.teamId ?? "none";
  const issueKey = `${data.project.key}-${issue.keySeq}`;

  async function save(change: IssueChange, run: () => Promise<unknown>) {
    try {
      await saveIssue(change, run);
    } catch (err) {
      toast.show({ tone: "error", title: t("tableEdit.saveFailed", { key: issueKey }), description: err instanceof Error ? err.message : undefined });
    }
  }
  const patchOf = (patch: IssuePatch): IssueChange => ({ kind: "patch", issueId: issue.id, patch });

  const statusOptions: SelectOption[] = data.columns.map((c) => ({ value: c.id, label: c.name, icon: <StatusDot color={c.color} /> }));
  const priorityOptions: SelectOption[] = [...data.priorityLevels]
    .sort((a, b) => b.order - a.order)
    .map((p) => ({ value: p.key, label: p.name, icon: <PriorityIcon priority={p} /> }));
  const epicOptions: SelectOption[] = [
    { value: "", label: t("card.noEpic") },
    ...data.candidateEpics.map((e) => ({ value: e.id, label: `${data.project.key}-${e.keySeq} ${e.title}` })),
  ];
  const typeOptions: SelectOption[] = data.issueTypes
    .filter((tp) => tp.hierarchyLevel === type?.hierarchyLevel)
    .map((tp) => ({ value: tp.id, label: tp.name, icon: <IssueTypeIcon type={tp} size={16} /> }));

  function saveTitle() {
    const next = titleDraft.trim();
    setRenaming(false);
    if (!next || next === issue.title) return;
    save(patchOf({ title: next }), () => updateIssueTitleFn({ data: { issueId: issue.id, title: next } }));
  }

  return (
    <tr
      ref={setDropRef}
      style={style}
      className={cn(
        "group/row kp-table-row border-b border-border bg-surface transition-colors hover:bg-surface-2",
        selected && "bg-accent-soft/60",
        isOver && dragEnabled && "bg-accent-soft",
      )}
    >
      <td className="w-8 pl-2.5">
        <input
          type="checkbox"
          checked={selected}
          aria-label={t("tableEdit.selectRow", { key: issueKey })}
          // No preventDefault on click: a cancelled click makes the browser undo the tick after React drew it, so the box
          // showed the previous state until the next render. onChange fires from the click, which carries shiftKey.
          onChange={(e) => onToggleSelect((e.nativeEvent as MouseEvent).shiftKey === true)}
          className={cn("cursor-pointer align-middle", !selected && "opacity-40 group-hover/row:opacity-100 focus-visible:opacity-100")}
        />
      </td>
      {showDragHandle && (
        <td className="w-7 pl-1.5">
          {dragEnabled ? (
            <span
              ref={setDragRef}
              {...listeners}
              {...attributes}
              aria-label={t("tableEdit.dragHandle")}
              className="grid h-7 w-5 cursor-grab place-items-center rounded text-text-3 opacity-0 hover:bg-surface-3 hover:text-text group-hover/row:opacity-100 focus-visible:opacity-100"
            >
              <GripVertical size={14} strokeWidth={1.75} />
            </span>
          ) : null}
        </td>
      )}
      <td className="w-[92px] whitespace-nowrap px-2">
        <Link
          to="/issues/$teamId/$projectKey/$issueKeySeq"
          params={{ teamId, projectKey: data.project.key, issueKeySeq: String(issue.keySeq) }}
          className="type-key text-text-3 hover:text-accent-text hover:underline"
        >
          {issueKey}
        </Link>
      </td>
      <td className="min-w-[280px] px-1">
        <div className="flex min-w-0 items-center gap-1">
          <PickerCell
            label={t("tableView.colType")}
            className="flex-none px-1.5"
            value={view.typeId}
            options={typeOptions}
            width={200}
            onSelect={(v) => v !== view.typeId && save(patchOf({ typeId: v }), () => updateIssueTypeFn({ data: { issueId: issue.id, typeId: v } }))}
            display={<IssueTypeIcon type={type} size={16} />}
          />
          {renaming ? (
            <input
              autoFocus
              value={titleDraft}
              aria-label={t("tableView.colTitle")}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={saveTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveTitle();
                if (e.key === "Escape") {
                  setTitleDraft(issue.title);
                  setRenaming(false);
                }
              }}
              className="kp-field h-8 min-w-0 flex-1"
            />
          ) : (
            <>
              <Link
                to="/issues/$teamId/$projectKey/$issueKeySeq"
                params={{ teamId, projectKey: data.project.key, issueKeySeq: String(issue.keySeq) }}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  setTitleDraft(view.title);
                  setRenaming(true);
                }}
                title={view.title}
                className="min-w-0 flex-1 truncate py-1.5 text-[14px] text-text hover:text-accent-text hover:underline"
              >
                {view.title}
              </Link>
              <button
                type="button"
                aria-label={t("tableEdit.rename")}
                title={t("tableEdit.rename")}
                onClick={() => {
                  setTitleDraft(view.title);
                  setRenaming(true);
                }}
                className="grid h-7 w-7 flex-none place-items-center rounded-[5px] text-text-3 opacity-0 hover:bg-surface-3 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
              >
                <Pencil size={13} strokeWidth={1.75} />
              </button>
              <button
                type="button"
                aria-label={tCommon("copyLink")}
                title={tCommon("copyLink")}
                onClick={() => void copyIssueLink({ teamId, projectKey: data.project.key, keySeq: issue.keySeq })}
                className="grid h-7 w-7 flex-none place-items-center rounded-[5px] text-text-3 opacity-0 hover:bg-surface-3 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
              >
                <Link2 size={13} strokeWidth={1.75} />
              </button>
            </>
          )}
        </div>
      </td>
      <td className="w-[150px] px-1">
        <PickerCell
          label={t("tableView.colStatus")}
          value={view.columnId}
          options={statusOptions}
          onSelect={(columnId) => {
            const col = data.columns.find((c) => c.id === columnId);
            const toStatusId = col?.statusIds[0];
            if (!col || !toStatusId || columnId === view.columnId) return;
            save({ kind: "move", issueId: issue.id, toStatusId }, () =>
              moveIssueFn({ data: { issueId: issue.id, toStatusId } }),
            );
          }}
          display={<Lozenge color={view.columnColor}>{view.columnName}</Lozenge>}
        />
      </td>
      <td className="w-[180px] px-1">
        <PickerCell
          label={t("tableView.colAssignee")}
          value={view.assigneeId ?? ""}
          options={memberOptions}
          width={260}
          onSelect={(v) => {
            const next = v || null;
            if (next === view.assigneeId) return;
            save(patchOf({ assigneeId: next }), () => updateIssueAssigneeFn({ data: { issueId: issue.id, assigneeId: next } }));
          }}
          display={
            assignee ? (
              <>
                <Avatar name={assignee.name} size={22} />
                <span className="truncate text-[13.5px]">{assignee.name}</span>
              </>
            ) : (
              <>
                <UnassignedAvatar size={22} />
                <span className="truncate text-[13.5px] text-text-3">{t("tableView.unassignedGroupLabel")}</span>
              </>
            )
          }
        />
      </td>
      <td className="w-[180px] px-1">
        {canHaveEpic ? (
          <PickerCell
            label={t("tableView.colEpic")}
            value={view.epicId ?? ""}
            options={epicOptions}
            width={280}
            onSelect={(v) => {
              const next = v || null;
              if (next === view.epicId) return;
              save(patchOf({ epicId: next }), () => updateIssueEpicFn({ data: { issueId: issue.id, epicId: next } }));
            }}
            display={
              epic ? (
                <span className="max-w-full truncate rounded-[4px] bg-violet-soft px-1.5 py-0.5 text-[12px] font-medium text-violet">{epic.title}</span>
              ) : (
                <span className="text-text-3">–</span>
              )
            }
          />
        ) : (
          <span className="px-2 text-text-3">–</span>
        )}
      </td>
      <td className="w-[130px] px-1">
        <PickerCell
          label={t("tableView.colPriority")}
          value={view.priority}
          options={priorityOptions}
          width={200}
          onSelect={(v) => v !== view.priority && save(patchOf({ priority: v }), () => updateIssuePriorityFn({ data: { issueId: issue.id, priority: v } }))}
          display={priority ? <PriorityIcon priority={priority} showLabel className="text-[13.5px] text-text-2" /> : <span className="text-text-3">{view.priority}</span>}
        />
      </td>
      <td className="w-[76px] px-1">
        <InlineInputCell
          label={t("tableView.colPoints")}
          type="number"
          align="right"
          initial={view.storyPoints == null ? "" : String(view.storyPoints)}
          onSave={(raw) => {
            const next = raw === "" ? null : Number(raw);
            if (next !== null && (Number.isNaN(next) || next < 0)) return;
            save(patchOf({ storyPoints: next }), () => updateIssueStoryPointsFn({ data: { issueId: issue.id, storyPoints: next } }));
          }}
          display={
            view.storyPoints != null ? (
              <span className="rounded-full bg-surface-3 px-2 py-0.5 text-[12px] font-semibold text-text-2">{view.storyPoints}</span>
            ) : (
              <span className="text-text-3">–</span>
            )
          }
        />
      </td>
      <td className="w-[128px] px-1 pr-2">
        <InlineInputCell
          label={t("tableView.colDueDate")}
          type="date"
          initial={toDateInput(view.dueDate)}
          onSave={(raw) => {
            // Noon local time, so the stored instant can't roll into the previous/next day across time zones.
            const next = raw ? new Date(`${raw}T12:00:00`) : null;
            save(patchOf({ dueDate: next }), () => updateIssueDatesFn({ data: { issueId: issue.id, dueDate: next ? next.toISOString() : null } }));
          }}
          display={(() => {
            if (!view.dueDate) return <span className="text-text-3">–</span>;
            const d = new Date(view.dueDate);
            const overdue = d.getTime() < Date.now() - 86_400_000 && view.columnId !== data.columns.at(-1)?.id;
            return (
              <span className={cn("text-[13px]", overdue ? "font-medium text-danger" : "text-text-2")}>
                {d.toLocaleDateString(intlLocale, { day: "numeric", month: "short", year: d.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined })}
              </span>
            );
          })()}
        />
      </td>
    </tr>
  );
}

/**
 * Makes everything in the app shell except `el` and its ancestors inert, so
 * Tab can't reach the page hidden behind the full screen table. Portaled
 * menus, dialogs and toasts live outside the shell and stay usable.
 */
function inertAround(el: HTMLElement): () => void {
  const changed: HTMLElement[] = [];
  const shellRoot = document.getElementById("main-content")?.parentElement;
  for (let node = el; shellRoot?.contains(node) && node !== shellRoot && node.parentElement; node = node.parentElement) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || !(sibling instanceof HTMLElement) || sibling.inert) continue;
      sibling.inert = true;
      changed.push(sibling);
    }
  }
  return () => {
    for (const sibling of changed) sibling.inert = false;
  };
}

function isTextField(target: EventTarget | null) {
  return target instanceof HTMLElement && target.matches("input:not([type=checkbox]), textarea, select, [contenteditable=true]");
}

/** Toolbar chip that opens a SelectMenu. */
function ToolbarPicker({
  icon,
  label,
  options,
  value,
  onSelect,
  ariaLabel,
}: {
  icon?: ReactNode;
  label: ReactNode;
  options: SelectOption[];
  value: string;
  onSelect: (v: string) => void;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[13px] text-text-2 hover:bg-surface-3 hover:text-text"
      >
        {icon}
        {label}
      </button>
      <SelectMenu open={open} onClose={() => setOpen(false)} anchorRef={ref} width={200} options={options} value={value} onSelect={onSelect} />
    </>
  );
}

export function TableView({
  data,
  fullscreenTitle,
  sprintContext,
}: {
  data: BoardData;
  /** Heading shown above the table while it fills the window. */
  fullscreenTitle?: ReactNode;
  /** reorderDisabledReason: set when the rows can't be manually reordered (e.g. the next sprint's issues are merged in); shown in place of the usual hint. */
  sprintContext?: { sprintId: string; onReordered?: () => void; reorderDisabledReason?: string };
}) {
  const { t, i18n } = useTranslation("board");
  const intlLocale = INTL_LOCALE[i18n.language as SupportedLocale] ?? "en-US";
  const saveIssue = useIssueSaves();
  const shell = useLoaderData({ from: "/_app" });
  const { openCreateIssue } = useWorkbench();
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const lastToggledRef = useRef<string | null>(null);
  const [epicMenuOpen, setEpicMenuOpen] = useState(false);
  const epicMenuRef = useRef<HTMLButtonElement>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const toast = useToast();
  const config = normalizeTableViewConfig(data.tableView.config);

  const orgMembers = data.orgMembers;
  const usersById = useMemo(() => {
    const map = new Map<string, { name: string }>();
    for (const u of data.users) map.set(u.id, u);
    for (const m of orgMembers) map.set(m.userId, { name: m.name });
    return map;
  }, [data.users, orgMembers]);
  const memberOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: t("tableView.unassignedGroupLabel"), icon: <UnassignedAvatar size={20} /> },
      ...[...usersById.entries()]
        .sort((a, b) => a[1].name.localeCompare(b[1].name))
        .map(([id, u]) => ({ value: id, label: u.name, icon: <Avatar name={u.name} size={20} /> })),
    ],
    [usersById, t],
  );

  const flat: FlatIssue[] = data.columns.flatMap((col) =>
    col.issues.map((issue) => ({ ...issue, columnId: col.id, columnName: col.name, columnColor: col.color })),
  );
  const filtered = applyFilters(flat, config.filters);
  const epicTitleById = useMemo(() => new Map(data.candidateEpics.map((e) => [e.id, e.title])), [data.candidateEpics]);
  // Status order is shared per board (saved on the table view); stale ids drop out and new columns append.
  const statusIds = resolveStatusOrder(data.columns.map((c) => c.id), config.statusOrder);
  const statusRankByColumnId = new Map(statusIds.map((id, i) => [id, i]));
  const columnsById = new Map(data.columns.map((c) => [c.id, c]));
  const orderedColumns = statusIds.flatMap((id) => {
    const col = columnsById.get(id);
    return col ? [col] : [];
  });
  const statusSortDesc = config.sort[0]?.field === "status" && config.sort[0].direction === "desc";
  const columnGroupOrder = statusSortDesc ? [...orderedColumns].reverse() : orderedColumns;

  const assigneeNameById = useMemo(() => new Map([...usersById].map(([id, u]) => [id, u.name])), [usersById]);
  const sorted = sortIssues(filtered, config.sort, priorityOrderByKey(data.priorityLevels), epicTitleById, statusRankByColumnId, assigneeNameById);
  const orderedIssueIds = sorted.map((i) => i.id);

  const groups: { key: string; label: string; lead?: ReactNode; issues: FlatIssue[] }[] =
    config.groupBy === "none"
      ? [{ key: "all", label: "", issues: sorted }]
      : config.groupBy === "column"
        ? columnGroupOrder
            .map((col) => ({ key: col.id, label: col.name, lead: <StatusDot color={col.color} />, issues: sorted.filter((i) => i.columnId === col.id) }))
            .filter((g) => g.issues.length > 0)
        : Object.values(
            sorted.reduce<Record<string, { key: string; label: string; lead?: ReactNode; issues: FlatIssue[] }>>((acc, issue) => {
              const key = issue.assigneeId ?? "__unassigned";
              const name = issue.assigneeId ? (usersById.get(issue.assigneeId)?.name ?? "—") : t("tableView.unassignedGroupLabel");
              acc[key] ??= {
                key,
                label: name,
                lead: issue.assigneeId ? <Avatar name={name} size={20} /> : <UnassignedAvatar size={20} />,
                issues: [],
              };
              acc[key].issues.push(issue);
              return acc;
            }, {}),
          ).sort((a, b) => compareAssigneeGroups(a, b, shell.user.id, "__unassigned"));

  async function updateConfig(patch: Partial<typeof config>) {
    const next = { ...config, ...patch };
    setError(null);
    try {
      await saveIssue({ kind: "tableView", viewId: data.tableView.id, config: next }, () =>
        updateTableViewFn({
          data: { viewId: data.tableView.id, groupBy: next.groupBy, swimlaneBy: next.swimlaneBy, sort: next.sort, filters: next.filters, statusOrder: next.statusOrder },
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t("genericError"));
    }
  }

  function updateSortRule(index: number, patch: Partial<SortRule>) {
    updateConfig({ sort: config.sort.map((r, i) => (i === index ? { ...r, ...patch } : r)) });
  }
  function removeSortRule(index: number) {
    updateConfig({ sort: config.sort.filter((_, i) => i !== index) });
  }

  // Rows in on-screen order (group by group, collapsed groups left out): what select-all and shift-click ranges cover.
  const visibleIds = groups.flatMap((g) => (collapsed.has(g.key) ? [] : g.issues.map((i) => i.id)));
  const visibleKey = visibleIds.join(",");
  // Drop selected rows that are no longer shown (filtered out, collapsed, moved off the sprint).
  useEffect(() => {
    const shown = new Set(visibleKey ? visibleKey.split(",") : []);
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => shown.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleKey]);
  // Escape clears the selection first, then leaves full screen. An Escape that closed a dialog, cancelled a
  // cell edit or cancelled a drag does neither of the latter (open menus stop the event before it gets here).
  useEffect(() => {
    if (selected.size === 0 && !fullscreen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (selected.size > 0) setSelected(new Set());
      else if (!e.defaultPrevented && !draggingRef.current && !isTextField(e.target)) setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected.size, fullscreen]);
  useEffect(() => {
    if (fullscreen && rootRef.current) return inertAround(rootRef.current);
  }, [fullscreen]);

  function toggleSelect(issueId: string, shiftKey: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      const anchor = lastToggledRef.current;
      if (shiftKey && anchor && anchor !== issueId && visibleIds.includes(anchor)) {
        const i = visibleIds.indexOf(anchor);
        const j = visibleIds.indexOf(issueId);
        const [from, to] = i < j ? [i, j] : [j, i];
        const turnOn = !prev.has(issueId);
        for (const id of visibleIds.slice(from, to + 1)) {
          if (turnOn) next.add(id);
          else next.delete(id);
        }
      } else if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
    lastToggledRef.current = issueId;
  }
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
  const someVisibleSelected = !allVisibleSelected && visibleIds.some((id) => selected.has(id));

  async function bulkSetEpic(epicId: string | null) {
    const issueIds = visibleIds.filter((id) => selected.has(id));
    if (issueIds.length === 0) return;
    // Epics can't sit under an epic; the server skips them too.
    const eligible = issueIds.filter((id) => {
      const row = flat.find((i) => i.id === id);
      return row && data.issueTypes.find((tp) => tp.id === row.typeId)?.hierarchyLevel !== 0;
    });
    setBulkBusy(true);
    setError(null);
    setSelected(new Set());
    try {
      const result = await saveIssue(
        eligible.map((issueId) => ({ kind: "patch", issueId, patch: { epicId } }) as const),
        () => setIssuesEpicFn({ data: { issueIds, epicId } }),
        { reload: sprintContext?.onReordered },
      );
      const epic = epicId ? data.candidateEpics.find((e) => e.id === epicId) : undefined;
      toast.show({
        title: epic ? t("tableEdit.epicSetToast", { count: result.updated, epic: epic.title }) : t("tableEdit.epicClearedToast", { count: result.updated }),
        description: result.skipped > 0 ? t("tableEdit.epicSkippedEpics", { count: result.skipped }) : undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("genericError"));
    } finally {
      setBulkBusy(false);
    }
  }

  const manualModeActive = sprintContext != null && !sprintContext.reorderDisabledReason && config.sort.length === 1 && config.sort[0]?.field === "manual";
  const showDragColumn = sprintContext != null;
  const columnCount = 9 + (showDragColumn ? 1 : 0);

  const sensors = useBoardSensors({ keyboard: true });

  async function handleDragEnd(event: DragEndEvent) {
    draggingRef.current = false;
    if (!manualModeActive || !sprintContext) return;
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    if (activeId === overId) return;

    const { beforeIssueId, afterIssueId } = computeReorderTargets(orderedIssueIds, activeId, overId);
    if (!beforeIssueId && !afterIssueId) return;

    setError(null);
    try {
      await saveIssue(
        { kind: "sprintRank", sprintId: sprintContext.sprintId, issueId: activeId, beforeIssueId, afterIssueId },
        () => reorderSprintIssueFn({ data: { sprintId: sprintContext.sprintId, issueId: activeId, beforeIssueId, afterIssueId } }),
        { reload: sprintContext.onReordered },
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t("genericError"));
    }
  }

  const groupOptions: SelectOption[] = [
    { value: "column", label: t("tableView.groupByColumn") },
    { value: "assignee", label: t("tableView.groupByAssignee") },
    { value: "none", label: t("tableView.groupByNone") },
  ];
  const groupLabel = groupOptions.find((o) => o.value === config.groupBy)?.label;
  const unusedSortFields = SORT_FIELDS.filter((f) => !config.sort.some((r) => r.field === f));

  function toggleGroup(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const th = "h-9 px-2 text-left text-[12.5px] font-medium text-text-3 whitespace-nowrap";

  return (
    <DndContext
      sensors={sensors}
      onDragStart={() => {
        draggingRef.current = true;
      }}
      onDragEnd={handleDragEnd}
      // Reset after the Escape that cancelled the drag has reached the window listener above.
      onDragCancel={() => setTimeout(() => (draggingRef.current = false))}
    >
      <div ref={rootRef} className={cn("kp-table flex flex-col gap-2", fullscreen && "fixed inset-0 z-[55] bg-bg px-4 py-3 sm:px-6")}>
        {fullscreen && fullscreenTitle && <div className="flex flex-wrap items-center gap-2">{fullscreenTitle}</div>}
        <div className="flex flex-wrap items-center gap-1">
          <ToolbarPicker
            ariaLabel={t("tableView.groupLabel")}
            icon={<Layers size={14} strokeWidth={1.75} />}
            label={
              <>
                <span className="text-text-3">{t("tableEdit.groupPrefix")}</span>
                <span className="font-medium text-text">{groupLabel}</span>
              </>
            }
            options={groupOptions}
            value={config.groupBy}
            onSelect={(v) => updateConfig({ groupBy: v as typeof config.groupBy })}
          />
          <span className="mx-1 h-4 w-px bg-border" aria-hidden />
          {config.sort.map((rule, index) => (
            <span key={`${rule.field}-${index}`} className="inline-flex h-7 items-center rounded-[6px] bg-accent-soft text-[13px] text-accent-text">
              <button
                type="button"
                onClick={() => updateSortRule(index, { direction: rule.direction === "asc" ? "desc" : "asc" })}
                aria-label={t("tableEdit.toggleDirection")}
                title={t("tableEdit.toggleDirection")}
                className="grid h-7 w-7 place-items-center rounded-l-[6px] hover:bg-accent/15"
              >
                {rule.direction === "asc" ? <ArrowUp size={14} strokeWidth={2} /> : <ArrowDown size={14} strokeWidth={2} />}
              </button>
              <ToolbarSortField
                value={rule.field}
                options={SORT_FIELDS.filter((f) => f === rule.field || !config.sort.some((r) => r.field === f)).map((f) => ({ value: f, label: t(SORT_FIELD_LABEL_KEY[f]) }))}
                onSelect={(f) => updateSortRule(index, { field: f as SortField })}
                label={t(SORT_FIELD_LABEL_KEY[rule.field])}
              />
              {config.sort.length > 1 && (
                <button
                  type="button"
                  onClick={() => removeSortRule(index)}
                  aria-label={t("tableEdit.removeSort")}
                  className="grid h-7 w-6 place-items-center rounded-r-[6px] hover:bg-accent/15"
                >
                  <X size={12} strokeWidth={2} />
                </button>
              )}
            </span>
          ))}
          {unusedSortFields.length > 0 && (
            <ToolbarPicker
              ariaLabel={t("tableView.addSortButton")}
              icon={<Plus size={14} strokeWidth={2} />}
              label={t("tableEdit.sort")}
              options={unusedSortFields.map((f) => ({ value: f, label: t(SORT_FIELD_LABEL_KEY[f]) }))}
              value=""
              onSelect={(f) => updateConfig({ sort: [...config.sort, { field: f as SortField, direction: "asc" }] })}
            />
          )}
          {data.columns.length > 1 && (
            <StatusOrderButton
              columns={orderedColumns}
              onReorder={(order) => updateConfig({ statusOrder: order })}
              onReset={() => updateConfig({ statusOrder: [] })}
            />
          )}
          <span className="mx-1 h-4 w-px bg-border" aria-hidden />
          <FilterBuilder
            filters={config.filters}
            options={{ columns: data.columns.map((c) => ({ name: c.name, color: c.color })), users: [...usersById.entries()].map(([id, u]) => ({ id, name: u.name })), priorityLevels: data.priorityLevels, issueTypes: data.issueTypes }}
            onChange={(filters) => updateConfig({ filters })}
          />
          {sprintContext && !manualModeActive && <span className="ml-2 text-[12.5px] text-text-3">{sprintContext.reorderDisabledReason ?? t("tableView.reorderDisabledHint")}</span>}
          <span className="ml-auto text-[12.5px] tabular-nums text-text-3">{t("tableEdit.issueCount", { count: sorted.length })}</span>
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? t("tableView.exitFullscreenHint") : undefined}
            className="ml-1 inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[13px] text-text-2 hover:bg-surface-3 hover:text-text"
          >
            {fullscreen ? <Minimize2 size={14} strokeWidth={1.75} /> : <Maximize2 size={14} strokeWidth={1.75} />}
            {fullscreen ? t("tableView.exitFullscreen") : t("tableView.fullscreen")}
          </button>
        </div>

        {error && <p className="rounded-[6px] bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}

        {selected.size > 0 && (
          <div role="toolbar" aria-label={t("boardView.bulkActions")} className="flex flex-wrap items-center gap-2 rounded-[8px] bg-accent-soft px-3 py-1.5">
            <span className="text-[13px] font-semibold text-text">{t("boardView.selectedCount", { count: selected.size })}</span>
            <Button ref={epicMenuRef} variant="outline" size="sm" onClick={() => setEpicMenuOpen((v) => !v)} disabled={bulkBusy}>
              {t("tableEdit.setEpic")}
              <ChevronDown size={14} />
            </Button>
            <SelectMenu
              open={epicMenuOpen}
              onClose={() => setEpicMenuOpen(false)}
              anchorRef={epicMenuRef}
              width={280}
              options={[
                { value: "", label: t("card.noEpic") },
                ...data.candidateEpics.map((e) => ({ value: e.id, label: `${data.project.key}-${e.keySeq} ${e.title}` })),
              ]}
              value={null}
              onSelect={(v) => {
                setEpicMenuOpen(false);
                bulkSetEpic(v || null);
              }}
            />
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())} disabled={bulkBusy}>
              {t("boardView.clearSelection")}
            </Button>
            <span className="ml-auto text-[12px] text-text-3">{t("tableEdit.selectHint")}</span>
          </div>
        )}

        <div className={cn("kp-table-scroll min-h-[160px] overflow-auto rounded-[8px] border border-border bg-surface", !fullscreen && "max-h-[calc(100vh-240px)]")}>
          <table className="w-full min-w-[1160px] border-separate border-spacing-0 text-[14px]">
            <thead className="sticky top-0 z-[5] bg-surface-2">
              <tr>
                <th className={cn(th, "w-8 border-b border-border pl-2.5")}>
                  <input
                    type="checkbox"
                    aria-label={t("tableEdit.selectAll")}
                    checked={allVisibleSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someVisibleSelected;
                    }}
                    onChange={() => setSelected(allVisibleSelected ? new Set() : new Set(visibleIds))}
                    disabled={visibleIds.length === 0}
                    className="cursor-pointer align-middle"
                  />
                </th>
                {showDragColumn && <th className={cn(th, "w-7 border-b border-border")} aria-label={t("tableEdit.dragHandle")} />}
                <th className={cn(th, "border-b border-border")}>{t("tableView.colKey")}</th>
                <th className={cn(th, "border-b border-border pl-3")}>{t("tableView.colTitle")}</th>
                <th className={cn(th, "border-b border-border")}>{t("tableView.colStatus")}</th>
                <th className={cn(th, "border-b border-border")}>{t("tableView.colAssignee")}</th>
                <th className={cn(th, "border-b border-border")}>{t("tableView.colEpic")}</th>
                <th className={cn(th, "border-b border-border")}>{t("tableView.colPriority")}</th>
                <th className={cn(th, "border-b border-border text-right")}>{t("tableView.colPoints")}</th>
                <th className={cn(th, "border-b border-border pr-3")}>{t("tableView.colDueDate")}</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => {
                const isCollapsed = collapsed.has(group.key);
                const points = group.issues.reduce((n, i) => n + (i.storyPoints ?? 0), 0);
                return (
                  <Fragment key={group.key}>
                    {group.label && (
                      <tr>
                        <td colSpan={columnCount} className="border-b border-border bg-surface-2/60 p-0">
                          <button
                            type="button"
                            onClick={() => toggleGroup(group.key)}
                            aria-expanded={!isCollapsed}
                            className="flex h-9 w-full items-center gap-2 px-2 text-left text-[13.5px] font-medium text-text hover:bg-surface-3"
                          >
                            <ChevronRight size={14} strokeWidth={2} className={cn("flex-none text-text-3 transition-transform", !isCollapsed && "rotate-90")} />
                            {group.lead}
                            <span className="truncate">{group.label}</span>
                            <CountPill>{group.issues.length}</CountPill>
                            {points > 0 && <span className="text-[12px] font-normal text-text-3">{t("tableEdit.pointsTotal", { count: points })}</span>}
                          </button>
                        </td>
                      </tr>
                    )}
                    {!isCollapsed &&
                      group.issues.map((issue) => (
                        <TableRow
                          key={issue.id}
                          issue={issue}
                          data={data}
                          usersById={usersById}
                          memberOptions={memberOptions}
                          showDragHandle={showDragColumn}
                          dragEnabled={manualModeActive}
                          intlLocale={intlLocale}
                          selected={selected.has(issue.id)}
                          onToggleSelect={(shiftKey) => toggleSelect(issue.id, shiftKey)}
                        />
                      ))}
                  </Fragment>
                );
              })}
              {sorted.length === 0 && (
                <tr>
                  <td colSpan={columnCount} className="border-b border-border px-3 py-10 text-center text-[14px] text-text-3">
                    {config.filters.length > 0 ? t("tableEdit.noMatches") : t("tableView.noIssues")}
                  </td>
                </tr>
              )}
              <tr>
                <td colSpan={columnCount} className="p-0">
                  <button
                    type="button"
                    onClick={() => openCreateIssue({ projectId: data.project.id, sprintId: sprintContext?.sprintId })}
                    className="flex h-9 w-full items-center gap-2 px-3 text-left text-[13.5px] text-text-2 hover:bg-surface-2 hover:text-text"
                  >
                    <Plus size={15} strokeWidth={2} />
                    {t("tableEdit.createIssue")}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </DndContext>
  );
}

/**
 * Popover with a drag-to-reorder list of the board's columns — the table's
 * status order. Uses the same @dnd-kit/core-only pattern as TableRow
 * (useDraggable + useDroppable, no sortable package) in its own DndContext,
 * separate from the row-reorder context.
 */
function StatusOrderButton({
  columns,
  onReorder,
  onReset,
}: {
  columns: { id: string; name: string; color: string }[];
  onReorder: (order: string[]) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation("board");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const sensors = useBoardSensors({ keyboard: true });

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    if (activeId === overId) return;
    const ids = columns.map((c) => c.id);
    const overIndex = ids.indexOf(overId);
    if (ids.indexOf(activeId) === -1 || overIndex === -1) return;
    // Remove the dragged column, then insert it at the drop target's index: dropping onto a row lands it on that row's far side.
    const next = ids.filter((id) => id !== activeId);
    next.splice(overIndex, 0, activeId);
    onReorder(next);
  }

  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[13px] text-text-2 hover:bg-surface-3 hover:text-text"
      >
        <ListOrdered size={14} strokeWidth={1.75} />
        {t("tableView.statusOrder")}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={ref} width={260} ariaLabel={t("tableView.statusOrder")}>
        <div className="flex flex-col gap-1 p-2">
          <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
            {columns.map((col) => (
              <StatusOrderRow key={col.id} column={col} />
            ))}
          </DndContext>
          <button type="button" onClick={onReset} className="mt-1 h-8 rounded-[5px] px-1 text-left text-[13px] text-accent-text hover:bg-surface-3">
            {t("tableView.resetStatusOrder")}
          </button>
        </div>
      </Popover>
    </>
  );
}

function StatusOrderRow({ column }: { column: { id: string; name: string; color: string } }) {
  const { t } = useTranslation("board");
  const { attributes, listeners, setNodeRef: setDragRef, transform, isDragging } = useDraggable({ id: column.id });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id: column.id });
  const style = transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`, opacity: isDragging ? 0.5 : 1 } : undefined;
  return (
    <div ref={setDropRef} style={style} className={cn("flex h-8 items-center gap-2 rounded-[5px] px-1 text-[13.5px] text-text", isOver && "bg-accent-soft")}>
      <span
        ref={setDragRef}
        {...listeners}
        {...attributes}
        aria-label={t("tableEdit.dragHandle")}
        className="grid h-7 w-5 flex-none cursor-grab place-items-center rounded text-text-3 hover:bg-surface-3 hover:text-text"
      >
        <GripVertical size={14} strokeWidth={1.75} />
      </span>
      <StatusDot color={column.color} />
      <span className="truncate">{column.name}</span>
    </div>
  );
}

function ToolbarSortField({ value, options, onSelect, label }: { value: string; options: SelectOption[]; onSelect: (v: string) => void; label: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" onClick={() => setOpen((v) => !v)} className="h-7 px-1 pr-2 font-medium hover:underline">
        {label}
      </button>
      <SelectMenu open={open} onClose={() => setOpen(false)} anchorRef={ref} width={200} options={options} value={value} onSelect={onSelect} />
    </>
  );
}
