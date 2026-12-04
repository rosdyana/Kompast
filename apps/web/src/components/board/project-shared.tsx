import { useEffect, useMemo, useRef, useState } from "react";
import { IssueTypeIcon, type IssueTypeLike } from "@kompast/ui/IssueTypeIcon";
import { SelectMenu } from "@kompast/ui/SelectMenu";
import { useTranslation, type SupportedLocale } from "@kompast/i18n";
import type { getProjectBoardFn } from "@/lib/server-fns/projects";
import { listWorkflowStatusesFn } from "@/lib/server-fns/board-columns";
import { getCreateIssueContextFn } from "@/lib/server-fns/issues";
import { KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type KeyboardCodes } from "@dnd-kit/core";
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent, KeyboardEvent as ReactKeyboardEvent } from "react";

export type BoardData = Awaited<ReturnType<typeof getProjectBoardFn>>;
export type BoardIssue = BoardData["columns"][number]["issues"][number];
export type WorkflowStatus = Awaited<ReturnType<typeof listWorkflowStatusesFn>>[number];
export type ProjectMember = Awaited<ReturnType<typeof getCreateIssueContextFn>>["members"][number];

function isEditableTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
}

/** Mouse and pen only: touch goes through TouchSensor's press-and-hold so a swipe still scrolls the board. */
class MousePenPointerSensor extends PointerSensor {
  static override activators: typeof PointerSensor.activators = [
    {
      eventName: "onPointerDown",
      handler: (event: ReactPointerEvent, options) =>
        event.nativeEvent.pointerType !== "touch" && PointerSensor.activators[0]!.handler(event, options),
    },
  ];
}

class GuardedTouchSensor extends TouchSensor {
  static override activators: typeof TouchSensor.activators = [
    {
      eventName: "onTouchStart",
      handler: (event: ReactTouchEvent, options) =>
        !isEditableTarget(event.target) && TouchSensor.activators[0]!.handler(event, options),
    },
  ];
}

class GuardedKeyboardSensor extends KeyboardSensor {
  static override activators: typeof KeyboardSensor.activators = [
    {
      eventName: "onKeyDown",
      handler: (event: ReactKeyboardEvent, options, context) =>
        !isEditableTarget(event.target) && KeyboardSensor.activators[0]!.handler(event, options, context),
    },
  ];
}

const SPACE_ONLY: KeyboardCodes = { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] };

/**
 * Board drag sensors: mouse/pen drag after 4px; touch after a 250ms hold (so swipes scroll);
 * optional keyboard pick-up with Space (Enter stays "open"), arrows to move, Space/Enter to drop, Escape to cancel.
 */
export function useBoardSensors({ keyboard = false }: { keyboard?: boolean } = {}) {
  // All three descriptors are created unconditionally (hooks can't be conditional); useSensors drops nulls.
  const mousePen = useSensor(MousePenPointerSensor, { activationConstraint: { distance: 4 } });
  const touch = useSensor(GuardedTouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } });
  const kbd = useSensor(GuardedKeyboardSensor, { keyboardCodes: SPACE_ONLY });
  return useSensors(mousePen, touch, keyboard ? kbd : null);
}

export const INTL_LOCALE: Record<SupportedLocale, string> = { en: "en-US", id: "id-ID", "zh-Hant": "zh-Hant-TW" };

export function useIntlLocale() {
  const { i18n } = useTranslation();
  return INTL_LOCALE[i18n.language as SupportedLocale] ?? "en-US";
}

export function formatShortDate(value: Date | string | null | undefined, locale: string) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(locale, { day: "numeric", month: "short" });
}

/** Compact type chip for quick-add forms: shows the current type, opens a SelectMenu of standard types. */
export function IssueTypePicker({
  types,
  value,
  onChange,
  onOpenChange,
  ariaLabel,
}: {
  types: Array<IssueTypeLike & { id: string }>;
  value: string;
  onChange: (id: string) => void;
  onOpenChange?: (open: boolean) => void;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const current = types.find((tp) => tp.id === value);
  const options = types.map((tp) => ({ value: tp.id, label: tp.name, icon: <IssueTypeIcon type={tp} size={16} /> }));
  function setMenuOpen(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
  }
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={ariaLabel}
        title={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        // Keeps focus where it is: a host input (the backlog create row) must not blur and close when the chip is clicked.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setMenuOpen(!open)}
        className="inline-flex h-6 min-w-0 max-w-[170px] items-center gap-1.5 rounded-[6px] px-1.5 text-[12.5px] text-text-2 hover:bg-surface-3 hover:text-text"
      >
        <IssueTypeIcon type={current} size={14} />
        <span className="truncate">{current?.name}</span>
      </button>
      <SelectMenu open={open} onClose={() => setMenuOpen(false)} anchorRef={ref} width={200} options={options} value={value} onSelect={onChange} />
    </>
  );
}

/** Issue types a person can create directly: not sub-tasks and not the epic-level (hierarchy 0) type. */
export function standardIssueTypes<T extends { isSubtask: boolean; hierarchyLevel: number }>(types: T[]): T[] {
  return types.filter((tp) => !tp.isSubtask && tp.hierarchyLevel !== 0);
}

/** Default for quick-add: "Task" when the workspace has one, otherwise the first standard type. */
export function pickDefaultIssueType<T extends { name: string; isSubtask: boolean; hierarchyLevel: number }>(types: T[]): T | undefined {
  const standard = standardIssueTypes(types);
  return standard.find((tp) => tp.name.toLowerCase() === "task") ?? standard[0];
}

/** Whole days from now until `end` (negative once past). */
export function daysUntil(end: Date | string) {
  const ms = new Date(end).getTime() - Date.now();
  return Math.ceil(ms / 86_400_000);
}

/** Assignee groups: the signed-in user first, then by name, Unassigned last. */
export function compareAssigneeGroups(
  a: { key: string; label: string },
  b: { key: string; label: string },
  meId: string | null,
  unassignedKey: string,
): number {
  const aUnassigned = a.key === unassignedKey;
  const bUnassigned = b.key === unassignedKey;
  if (aUnassigned !== bUnassigned) return aUnassigned ? 1 : -1;
  if (meId !== null && a.key !== b.key) {
    if (a.key === meId) return -1;
    if (b.key === meId) return 1;
  }
  return a.label.localeCompare(b.label);
}

/**
 * Lookups every tracking view needs beyond getProjectBoardFn: the
 * project's workflow statuses (name/color/category — the board data only
 * carries column names) and the workspace member list (the board's own
 * `users` only covers assignees of issues currently on the board).
 */
export function useProjectLookups(projectId: string) {
  const [statuses, setStatuses] = useState<WorkflowStatus[]>([]);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listWorkflowStatusesFn({ data: projectId }).then((s) => !cancelled && setStatuses(s)).catch(() => {});
    getCreateIssueContextFn({ data: projectId })
      .then((c) => {
        if (cancelled) return;
        setMembers(c.members);
        setCurrentUserId(c.currentUserId);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  return useMemo(
    () => ({
      statuses,
      statusesById: new Map(statuses.map((s) => [s.id, s])),
      members,
      membersById: new Map(members.map((m) => [m.userId, m])),
      currentUserId,
    }),
    [statuses, members, currentUserId],
  );
}

/**
 * Releasing a pointer drag leaves a trailing native click on the dragged
 * element. dnd-kit swallows it with a document-capture stopPropagation, but a
 * cancelled-propagation click still runs its default action — so a dragged
 * <a href> would navigate. Capturing on `window` runs ahead of dnd-kit's
 * document listener and can still cancel the default. Call `arm()` from
 * onDragStart (the sensor's activation distance means that only fires for
 * a real drag); every fresh pointerdown disarms it.
 */
export function useSuppressClickAfterDrag() {
  const armed = useRef(false);
  useEffect(() => {
    function disarm() {
      armed.current = false;
    }
    function cancel(e: Event) {
      if (!armed.current) return;
      armed.current = false;
      e.preventDefault();
      e.stopPropagation();
    }
    window.addEventListener("pointerdown", disarm, true);
    window.addEventListener("click", cancel, true);
    return () => {
      window.removeEventListener("pointerdown", disarm, true);
      window.removeEventListener("click", cancel, true);
    };
  }, []);
  return { arm: () => (armed.current = true) };
}
