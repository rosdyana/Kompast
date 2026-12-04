import { type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, forwardRef, useRef } from "react";
import clsx from "clsx";
import { Check } from "lucide-react";

/** Scrollable list container for use inside <Popover>. Arrow/Home/End keys move focus between enabled menu items. */
export function MenuList({ children, className }: { children: ReactNode; className?: string }) {
  const listRef = useRef<HTMLDivElement>(null);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // Text inputs inside the menu (search fields) keep their own arrow-key behaviour, and a handler that already
    // consumed the event (e.g. a picker moving a virtual highlight) wins.
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement;
    if (target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;

    const items = Array.from(listRef.current?.querySelectorAll<HTMLElement>(':scope [role="menuitem"]:not(:disabled)') ?? []);
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    const last = items.length - 1;

    let next: number;
    if (e.key === "ArrowDown") next = idx === -1 ? 0 : (idx + 1) % items.length;
    else if (e.key === "ArrowUp") next = idx === -1 ? last : (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else next = last;

    e.preventDefault();
    items[next]?.focus();
  }

  return (
    <div ref={listRef} role="menu" onKeyDown={onKeyDown} className={clsx("flex min-h-0 flex-col overflow-y-auto p-1", className)}>
      {children}
    </div>
  );
}

export interface MenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: ReactNode;
  /** Right-aligned hint (a shortcut, a count). */
  hint?: ReactNode;
  selected?: boolean;
  danger?: boolean;
  active?: boolean;
}

export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(
  ({ icon, hint, selected, danger, active, className, children, type = "button", ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      role="menuitem"
      data-active={active || undefined}
      className={clsx(
        "flex min-h-8 w-full items-center gap-2 rounded-[5px] px-2 py-1 text-left text-[13.5px] outline-none",
        "hover:bg-surface-3 focus-visible:bg-surface-3 data-[active]:bg-surface-3 disabled:pointer-events-none disabled:opacity-50",
        danger ? "text-danger" : "text-text",
        className,
      )}
      {...props}
    >
      {icon !== undefined && <span className="grid w-4 flex-none place-items-center text-text-2">{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint !== undefined && <span className="flex-none text-[12px] text-text-3">{hint}</span>}
      {selected && <Check size={15} strokeWidth={2} className="flex-none text-accent" />}
    </button>
  ),
);
MenuItem.displayName = "MenuItem";

export function MenuSeparator() {
  return <div role="separator" className="-mx-1 my-1 h-px flex-none bg-border" />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pb-1 pt-2 type-label-overline text-text-3">{children}</div>;
}
