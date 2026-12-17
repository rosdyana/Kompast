import { useRef, type ReactNode } from "react";
import { Button } from "@kompast/ui/Button";
import { Dialog } from "@kompast/ui/Dialog";
import { SearchField } from "@kompast/ui/Input";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";

export interface PickerRow {
  key: string;
  /** Leading icon cell. */
  icon: ReactNode;
  title: string;
  /** Title is a placeholder ("Untitled"): rendered muted. */
  titleMuted?: boolean;
  /** Muted second line (a path). */
  subtitle?: string;
  /** Trailing badge, e.g. "Current location". */
  badge?: ReactNode;
  disabled?: boolean;
  /** Icon cell is a fixed 16px column (spaces) rather than the row's own icon element (docs). */
  compactIcon?: boolean;
}

export interface PickerSection {
  key: string;
  label: string;
  rows: PickerRow[];
  /** Shown instead of rows (loading, error, empty). */
  message?: { text: string; tone: "muted" | "danger" };
}

/**
 * Presentational shell of the doc/space pickers: search field, keyboard-
 * navigable sectioned list, footer with an optional note and cancel/confirm.
 * Holds no data logic; MovePageDialog and the Sprint docs location picker
 * feed it rows and handle the selection.
 */
export function PagePickerDialog({
  open,
  onClose,
  title,
  query,
  onQueryChange,
  searchPlaceholder,
  sections,
  selectedKey,
  onSelect,
  footerNote,
  confirmLabel,
  confirmDisabled,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  query: string;
  onQueryChange: (q: string) => void;
  searchPlaceholder: string;
  sections: PickerSection[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
  footerNote?: string | null;
  confirmLabel: string;
  confirmDisabled?: boolean;
  onConfirm: () => void;
}) {
  const { t } = useTranslation("common");
  const listRef = useRef<HTMLDivElement>(null);

  const rowClass = (isSelected: boolean, disabled: boolean) =>
    cn(
      "flex min-h-9 w-full items-center gap-2 rounded-[6px] px-2 py-1 text-left text-[13.5px] outline-none",
      "hover:bg-surface-3 focus-visible:bg-surface-3 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent",
      isSelected && "bg-surface-4",
      disabled ? "text-text-3" : "text-text",
    );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="md"
      closeLabel={t("close")}
      footer={
        <>
          {footerNote && <p className="mr-auto text-[12.5px] leading-snug text-text-2">{footerNote}</p>}
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" onClick={onConfirm} disabled={confirmDisabled}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <SearchField
        data-autofocus
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onClear={() => onQueryChange("")}
        placeholder={searchPlaceholder}
        aria-label={searchPlaceholder}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            listRef.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
          }
        }}
        wrapperClassName="mb-3"
      />
      <div
        ref={listRef}
        className="max-h-[340px] overflow-y-auto"
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          const items = [...(listRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
          const idx = items.indexOf(document.activeElement as HTMLElement);
          if (idx === -1) return;
          e.preventDefault();
          items[(idx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
        }}
      >
        {sections.map((section, i) => (
          <section key={section.key} aria-label={section.label} className={i > 0 ? "mt-2" : undefined}>
            <h3 className="px-2 pb-1 pt-1 type-label-overline text-text-3">{section.label}</h3>
            {section.message ? (
              <p className={cn("px-2 py-2 text-[13px]", section.message.tone === "danger" ? "text-danger" : "text-text-3")}>{section.message.text}</p>
            ) : (
              section.rows.map((row) => {
                const isSelected = selectedKey === row.key;
                return (
                  <button
                    key={row.key}
                    type="button"
                    disabled={row.disabled}
                    aria-pressed={isSelected}
                    onClick={() => onSelect(row.key)}
                    className={rowClass(isSelected, !!row.disabled)}
                  >
                    {row.compactIcon ? <span className="grid w-4 flex-none place-items-center text-text-2">{row.icon}</span> : row.icon}
                    {row.subtitle !== undefined ? (
                      <span className="min-w-0 flex-1">
                        <span className={cn("block truncate", row.titleMuted && "text-text-3")}>{row.title}</span>
                        <span className="block truncate text-[12px] text-text-3">{row.subtitle}</span>
                      </span>
                    ) : (
                      <span className="min-w-0 flex-1 truncate">{row.title}</span>
                    )}
                    {row.badge}
                  </button>
                );
              })
            )}
          </section>
        ))}
      </div>
    </Dialog>
  );
}
