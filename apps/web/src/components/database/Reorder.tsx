import { useCallback, type HTMLAttributes, type ReactNode } from "react";
import { DndContext, useDraggable, useDroppable, type DragEndEvent } from "@dnd-kit/core";
import { GripVertical } from "lucide-react";
import { useTranslation } from "@kompast/i18n";
import { useBoardSensors } from "@/lib/dnd-sensors";
import { cn } from "@/lib/cn";
import { useDndAccessibility } from "./dnd-a11y";

export interface ReorderApi {
  /** Spread on the grip button. */
  handleProps: HTMLAttributes<HTMLButtonElement>;
  isDragging: boolean;
  isOver: boolean;
}

/**
 * A short sortable list (sort rules, columns, options, view tabs): drag by the grip with the mouse, or focus the grip
 * and use Space + arrow keys. Dropping on another item puts the dragged one where that item is.
 */
export function ReorderList<T>({
  items,
  getId,
  getLabel,
  onMove,
  disabled = false,
  className,
  render,
}: {
  items: T[];
  getId: (item: T) => string;
  /** What a screen reader says for an item (its name, never its id). */
  getLabel: (item: T) => string;
  onMove: (activeId: string, overId: string) => void;
  disabled?: boolean;
  className?: string;
  render: (item: T, api: ReorderApi, index: number) => ReactNode;
}) {
  const sensors = useBoardSensors({ keyboard: true });
  const labelOf = useCallback((id: string | number) => {
    const item = items.find((i) => getId(i) === String(id));
    return item ? getLabel(item) : "";
  }, [items, getId, getLabel]);
  const accessibility = useDndAccessibility(labelOf);
  function onDragEnd(e: DragEndEvent) {
    if (e.over && e.active.id !== e.over.id) onMove(String(e.active.id), String(e.over.id));
  }
  return (
    <DndContext sensors={sensors} onDragEnd={onDragEnd} accessibility={accessibility}>
      <div className={className}>
        {items.map((item, index) => (
          <ReorderRow key={getId(item)} id={getId(item)} disabled={disabled}>
            {(api) => render(item, api, index)}
          </ReorderRow>
        ))}
      </div>
    </DndContext>
  );
}

function ReorderRow({ id, disabled, children }: { id: string; disabled: boolean; children: (api: ReorderApi) => ReactNode }) {
  const { attributes, listeners, setNodeRef: setDragRef, transform, isDragging } = useDraggable({ id, disabled });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id });
  return (
    <div
      ref={(el) => {
        setDragRef(el);
        setDropRef(el);
      }}
      style={transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`, position: "relative", zIndex: 5 } : undefined}
      className={cn(isDragging && "opacity-60", isOver && !isDragging && "bg-accent-soft")}
    >
      {children({ handleProps: { ...attributes, ...listeners } as HTMLAttributes<HTMLButtonElement>, isDragging, isOver })}
    </div>
  );
}

export function DragHandle({ handleProps, disabled, className }: { handleProps: HTMLAttributes<HTMLButtonElement>; disabled?: boolean; className?: string }) {
  const { t } = useTranslation("database");
  if (disabled) return <span className={cn("h-7 w-5 flex-none", className)} aria-hidden />;
  return (
    <button
      type="button"
      {...handleProps}
      aria-label={t("reorder.handle")}
      className={cn("grid h-7 w-5 flex-none cursor-grab touch-none place-items-center rounded text-text-3 hover:text-text active:cursor-grabbing", className)}
    >
      <GripVertical size={14} strokeWidth={2} />
    </button>
  );
}
