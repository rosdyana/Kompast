import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Check, Plus, Search } from "lucide-react";
import { Popover } from "@kompast/ui/Popover";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";

export interface PickerItem {
  value: string;
  label: string;
  icon?: ReactNode;
  /** What the search box matches besides the label. */
  keywords?: string;
  hint?: string;
}

/**
 * Option/person picker behind the select, multi-select and person cells: type to filter, arrows + Enter, and (for
 * select properties) "Create “…”" for a name that doesn't exist yet. Single mode closes on pick.
 */
export function OptionPicker({
  open,
  onClose,
  anchorRef,
  items,
  selected,
  multiple,
  onToggle,
  onClear,
  onCreate,
  width = 260,
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  items: PickerItem[];
  selected: string[];
  multiple: boolean;
  /** Pick (single) or toggle (multiple). */
  onToggle: (value: string) => void;
  /** Single mode: a "Clear" row appears while something is selected. */
  onClear?: () => void;
  onCreate?: (name: string) => void;
  width?: number;
}) {
  const { t } = useTranslation("database");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => (q ? items.filter((i) => `${i.label} ${i.keywords ?? ""}`.toLowerCase().includes(q)) : items), [items, q]);
  const canCreate = !!onCreate && q !== "" && !items.some((i) => i.label.toLowerCase() === q);
  const rowCount = filtered.length + (canCreate ? 1 : 0);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function choose(index: number) {
    if (index < filtered.length) {
      const item = filtered[index];
      if (!item) return;
      onToggle(item.value);
      if (!multiple) onClose();
    } else if (canCreate) {
      onCreate!(query.trim());
      setQuery("");
      if (!multiple) onClose();
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(Math.max(rowCount - 1, 0), a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (rowCount > 0) choose(active);
    } else if (e.key === "Tab") {
      onClose();
    }
  }

  return (
    <Popover open={open} onClose={onClose} anchorRef={anchorRef} width={width} role="listbox">
      <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col">
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
          <Search size={14} strokeWidth={2} className="flex-none text-text-3" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            placeholder={onCreate ? t("picker.searchOrCreate") : t("picker.search")}
            aria-label={t("picker.search")}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
          />
        </div>
        <div ref={listRef} className="max-h-[300px] overflow-y-auto p-1">
          {!multiple && onClear && selected.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onClear();
                onClose();
              }}
              className="flex min-h-8 w-full items-center rounded-[5px] px-2 text-left text-[13.5px] text-text-2 outline-none hover:bg-surface-3 focus-visible:bg-surface-3"
            >
              {t("picker.clear")}
            </button>
          )}
          {rowCount === 0 && <p className="px-2 py-2 text-[13px] text-text-3">{t("picker.noMatches")}</p>}
          {filtered.map((item, i) => {
            const isSelected = selected.includes(item.value);
            return (
              <button
                key={item.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-index={i}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(i)}
                className={cn("flex min-h-8 w-full items-center gap-2 rounded-[5px] px-2 py-1 text-left text-[13.5px] outline-none", i === active && "bg-surface-3")}
              >
                {multiple && (
                  <span
                    className={cn(
                      "grid h-4 w-4 flex-none place-items-center rounded-[4px] border",
                      isSelected ? "border-accent bg-accent text-on-fill" : "border-border-2",
                    )}
                  >
                    {isSelected && <Check size={12} strokeWidth={3} />}
                  </span>
                )}
                {item.icon !== undefined && <span className="grid min-w-0 flex-1 place-items-start">{item.icon}</span>}
                {item.icon === undefined && <span className="min-w-0 flex-1 truncate">{item.label}</span>}
                {item.hint && <span className="max-w-[40%] flex-none truncate text-[12px] text-text-3">{item.hint}</span>}
                {!multiple && isSelected && <Check size={15} strokeWidth={2} className="flex-none text-accent" />}
              </button>
            );
          })}
          {canCreate && (
            <button
              type="button"
              data-index={filtered.length}
              onMouseEnter={() => setActive(filtered.length)}
              onClick={() => choose(filtered.length)}
              className={cn(
                "flex min-h-8 w-full items-center gap-2 rounded-[5px] px-2 py-1 text-left text-[13.5px] outline-none",
                active === filtered.length && "bg-surface-3",
              )}
            >
              <Plus size={14} strokeWidth={2} className="flex-none text-text-2" />
              <span className="min-w-0 flex-1 truncate">{t("picker.create", { name: query.trim() })}</span>
            </button>
          )}
        </div>
      </div>
    </Popover>
  );
}
