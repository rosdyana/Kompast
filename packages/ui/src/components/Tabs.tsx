import { type KeyboardEvent, type ReactNode, useRef } from "react";
import clsx from "clsx";

export interface TabItem {
  key: string;
  label: string;
  icon?: ReactNode;
  count?: number;
}

export interface TabsProps {
  items: TabItem[];
  active: string;
  onChange: (key: string) => void;
  className?: string;
  /** "underline" (default, Jira nav) or "pill" (segmented, for sub-views). */
  variant?: "underline" | "pill";
}

/**
 * ARIA tabs keyboard model (automatic activation): ←/→ move (wrapping), Home/End jump; the target tab is selected and focused.
 * Only the active tab is in the tab order (roving tabindex).
 */
function useTabKeyboard(items: TabItem[], active: string, onChange: (key: string) => void) {
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key) || items.length === 0) return;
    const current = tabRefs.current.indexOf(e.target as HTMLButtonElement);
    const from = current === -1 ? Math.max(0, items.findIndex((item) => item.key === active)) : current;
    const last = items.length - 1;

    let next: number;
    if (e.key === "ArrowRight") next = (from + 1) % items.length;
    else if (e.key === "ArrowLeft") next = (from - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else next = last;

    const nextItem = items[next];
    if (!nextItem) return;
    e.preventDefault();
    onChange(nextItem.key);
    tabRefs.current[next]?.focus();
  }

  const tabRef = (index: number) => (el: HTMLButtonElement | null) => {
    tabRefs.current[index] = el;
  };
  return { onKeyDown, tabRef };
}

export function Tabs({ items, active, onChange, className, variant = "underline" }: TabsProps) {
  const { onKeyDown, tabRef } = useTabKeyboard(items, active, onChange);
  if (variant === "pill") {
    return (
      <div
        role="tablist"
        onKeyDown={onKeyDown}
        className={clsx("inline-flex flex-none items-center gap-0.5 rounded-[7px] bg-surface-3 p-0.5", className)}
      >
        {items.map((item, index) => {
          const isActive = item.key === active;
          return (
            <button
              key={item.key}
              ref={tabRef(index)}
              type="button"
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              onClick={() => onChange(item.key)}
              className={clsx(
                "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 text-[13px] font-medium transition-colors",
                isActive ? "bg-surface text-text shadow-card" : "text-text-2 hover:text-text",
              )}
            >
              {item.icon}
              {item.label}
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <div role="tablist" onKeyDown={onKeyDown} className={clsx("flex gap-1 overflow-x-auto overflow-y-hidden", className)}>
      {items.map((item, index) => {
        const isActive = item.key === active;
        return (
          <button
            key={item.key}
            ref={tabRef(index)}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChange(item.key)}
            className={clsx(
              "relative flex h-9 flex-none items-center gap-1.5 whitespace-nowrap rounded-t-[4px] px-2.5 text-[14px] transition-colors",
              "after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-full",
              isActive
                ? "font-medium text-accent-text after:bg-accent"
                : "text-text-2 after:bg-transparent hover:bg-surface-3 hover:text-text",
            )}
          >
            {item.icon}
            {item.label}
            {item.count !== undefined && (
              <span className="rounded-full bg-surface-3 px-1.5 text-[11px] font-semibold tabular-nums text-text-2">{item.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
