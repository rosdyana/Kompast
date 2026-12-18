import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { Avatar } from "@kompast/ui/Avatar";
import { Lozenge } from "@kompast/ui/Lozenge";
import { Switch } from "@kompast/ui/Switch";
import { Popover } from "@kompast/ui/Popover";
import { SELECT_OPTION_COLOR_CSS } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";
import { useDatabase } from "./context";
import { OptionPicker, type PickerItem } from "./OptionPicker";
import {
  dateToInput,
  formatDateValue,
  formatNumber,
  inputToDate,
  isDateRowValue,
  parseNumberInput,
  safeHref,
  type DbProperty,
  type RowValue,
} from "./utils";

/** Pill for one select option. */
export function OptionLozenge({ name, color }: { name: string; color: keyof typeof SELECT_OPTION_COLOR_CSS }) {
  return (
    <Lozenge color={SELECT_OPTION_COLOR_CSS[color] ?? SELECT_OPTION_COLOR_CSS.gray} appearance="subtle">
      {name}
    </Lozenge>
  );
}

export function PersonChip({ name, image }: { name: string; image?: string | null }) {
  void image;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Avatar name={name} size={18} />
      <span className="truncate text-[13.5px]">{name}</span>
    </span>
  );
}

export type CellLayout = "cell" | "panel";

interface CellProps {
  property: DbProperty;
  value: RowValue | undefined;
  /** `null` clears the value. */
  onChange: (value: RowValue | null) => void;
  canEdit: boolean;
  layout: CellLayout;
}

/**
 * One property value with its editor: text, number and url edit in place; select, multi-select, person and date open
 * a popover; checkbox toggles. Without edit access it only displays. The table and the row page both render this.
 */
export function PropertyCell(props: CellProps) {
  switch (props.property.type) {
    case "text":
    case "url":
    case "number":
      return <TextishCell {...props} />;
    case "checkbox":
      return <CheckboxCell {...props} />;
    case "select":
    case "multi_select":
      return <OptionCell {...props} />;
    case "person":
      return <PersonCell {...props} />;
    case "date":
      return <DateCell {...props} />;
  }
}

const cellButton = (layout: CellLayout, canEdit: boolean) =>
  cn(
    "flex w-full min-w-0 items-center rounded-[4px] text-left text-[13.5px] outline-none",
    canEdit && "focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
    layout === "cell" ? "h-full min-h-[34px] px-2" : "min-h-8 px-2 hover:bg-surface-3",
    canEdit && layout === "panel" && "cursor-pointer",
  );

function Empty({ layout }: { layout: CellLayout }) {
  const { t } = useTranslation("database");
  return layout === "panel" ? <span className="text-text-3">{t("cell.empty")}</span> : null;
}

// ---------------------------------------------------------------------------------------------------
// text, url, number
// ---------------------------------------------------------------------------------------------------

function TextishCell({ property, value, onChange, canEdit, layout }: CellProps) {
  const { t } = useTranslation("database");
  const { locale } = useDatabase();
  const [editing, setEditing] = useState(false);
  const isNumber = property.type === "number";
  const current = value === undefined ? "" : String(value);
  const [draft, setDraft] = useState(current);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    if (editing) {
      cancelled.current = false;
      setDraft(current);
      requestAnimationFrame(() => inputRef.current?.select());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  function commit() {
    setEditing(false);
    if (cancelled.current) return;
    if (isNumber) {
      const n = parseNumberInput(draft);
      if (n === undefined) return;
      if (n !== (typeof value === "number" ? value : null)) onChange(n);
    } else {
      const text = draft.trim();
      if (text !== current) onChange(text === "" ? null : text);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelled.current = true;
      setEditing(false);
    }
  }

  if (editing && canEdit) {
    return (
      <input
        ref={inputRef}
        autoFocus
        value={draft}
        inputMode={isNumber ? "decimal" : property.type === "url" ? "url" : undefined}
        aria-label={property.name}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
        className={cn("w-full bg-surface text-[13.5px] outline outline-2 -outline-offset-2 outline-accent", layout === "cell" ? "h-full min-h-[34px] px-2" : "h-8 rounded-[4px] px-2")}
      />
    );
  }

  let display: ReactNode = <Empty layout={layout} />;
  if (value !== undefined && value !== "") {
    if (isNumber && typeof value === "number") display = <span className="truncate tabular-nums">{formatNumber(value, property.options, locale)}</span>;
    else if (property.type === "url" && typeof value === "string") {
      const href = safeHref(value);
      display = href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex min-w-0 items-center gap-1 text-accent-text underline-offset-2 hover:underline"
        >
          <span className="truncate">{value}</span>
          <ExternalLink size={12} strokeWidth={2} className="flex-none" aria-hidden />
        </a>
      ) : (
        <span className="truncate">{value}</span>
      );
    } else display = <span className={cn(layout === "cell" ? "truncate" : "whitespace-pre-wrap break-words")}>{String(value)}</span>;
  }

  if (!canEdit) return <div className={cn(cellButton(layout, false), "hover:bg-transparent")}>{display}</div>;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={t("cell.edit", { name: property.name })}
      onClick={() => setEditing(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setEditing(true);
        }
      }}
      className={cellButton(layout, true)}
    >
      {display}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// checkbox
// ---------------------------------------------------------------------------------------------------

function CheckboxCell({ property, value, onChange, canEdit, layout }: CellProps) {
  return (
    <div className={cn("flex items-center", layout === "cell" ? "h-full min-h-[34px] px-2" : "min-h-8 px-2")}>
      <input
        type="checkbox"
        checked={value === true}
        disabled={!canEdit}
        aria-label={property.name}
        onChange={(e) => onChange(e.target.checked ? true : null)}
        className="h-4 w-4 cursor-pointer accent-[var(--accent)] disabled:cursor-default"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// select, multi-select
// ---------------------------------------------------------------------------------------------------

function OptionCell({ property, value, onChange, canEdit, layout }: CellProps) {
  const { t } = useTranslation("database");
  const { addOption } = useDatabase();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const multiple = property.type === "multi_select";
  const options = property.options.options ?? [];
  const selected: string[] = multiple ? (Array.isArray(value) ? value : []) : typeof value === "string" ? [value] : [];
  const byId = new Map(options.map((o) => [o.id, o]));

  const items: PickerItem[] = useMemo(
    () => options.map((o) => ({ value: o.id, label: o.name, icon: <OptionLozenge name={o.name} color={o.color} /> })),
    [options],
  );

  function toggle(id: string) {
    if (multiple) {
      const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
      onChange(next.length === 0 ? null : next);
    } else onChange(id);
  }

  async function create(name: string) {
    const id = await addOption(property, name);
    if (id) toggle(id);
  }

  const shown = selected.map((id) => byId.get(id)).filter((o): o is NonNullable<typeof o> => !!o);
  const display =
    shown.length === 0 ? (
      <Empty layout={layout} />
    ) : (
      <span className={cn("flex min-w-0 gap-1", layout === "cell" ? "flex-nowrap overflow-hidden" : "flex-wrap")}>
        {shown.map((o) => (
          <OptionLozenge key={o.id} name={o.name} color={o.color} />
        ))}
      </span>
    );

  if (!canEdit) return <div className={cn(cellButton(layout, false), "hover:bg-transparent")}>{display}</div>;
  return (
    <>
      <div
        ref={anchorRef}
        role="button"
        tabIndex={0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("cell.edit", { name: property.name })}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={cellButton(layout, true)}
      >
        {display}
      </div>
      <OptionPicker
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        items={items}
        selected={selected}
        multiple={multiple}
        onToggle={toggle}
        onClear={() => onChange(null)}
        onCreate={(name) => void create(name)}
      />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// person
// ---------------------------------------------------------------------------------------------------

function PersonCell({ property, value, onChange, canEdit, layout }: CellProps) {
  const { t } = useTranslation("database");
  const { people, personName, ensureMembers } = useDatabase();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const selected = Array.isArray(value) ? value : [];

  const items: PickerItem[] = useMemo(
    () => people.map((p) => ({ value: p.id, label: p.name, icon: <PersonChip name={p.name} image={p.image} /> })),
    [people],
  );

  function toggle(id: string) {
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    onChange(next.length === 0 ? null : next);
  }

  const display =
    selected.length === 0 ? (
      <Empty layout={layout} />
    ) : (
      <span className={cn("flex min-w-0 gap-2", layout === "cell" ? "flex-nowrap overflow-hidden" : "flex-wrap")}>
        {selected.map((id) => (
          <PersonChip key={id} name={personName(id)} />
        ))}
      </span>
    );

  if (!canEdit) return <div className={cn(cellButton(layout, false), "hover:bg-transparent")}>{display}</div>;
  return (
    <>
      <div
        ref={anchorRef}
        role="button"
        tabIndex={0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("cell.edit", { name: property.name })}
        onClick={() => {
          ensureMembers();
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
            e.preventDefault();
            ensureMembers();
            setOpen(true);
          }
        }}
        className={cellButton(layout, true)}
      >
        {display}
      </div>
      <OptionPicker open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} items={items} selected={selected} multiple onToggle={toggle} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// date
// ---------------------------------------------------------------------------------------------------

function DateCell({ property, value, onChange, canEdit, layout }: CellProps) {
  const { t } = useTranslation("database");
  const { locale } = useDatabase();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const includeTime = property.options.includeTime === true;
  const date = isDateRowValue(value) ? value : null;

  const display = date ? <span className="truncate">{formatDateValue(date, includeTime, locale)}</span> : <Empty layout={layout} />;

  if (!canEdit) return <div className={cn(cellButton(layout, false), "hover:bg-transparent")}>{display}</div>;
  return (
    <>
      <div
        ref={anchorRef}
        role="button"
        tabIndex={0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("cell.edit", { name: property.name })}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={cellButton(layout, true)}
      >
        {display}
      </div>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} width={280} ariaLabel={property.name}>
        <DateEditor includeTime={includeTime} value={date} onChange={onChange} onDone={() => setOpen(false)} />
      </Popover>
    </>
  );
}

/** Start date (and time) plus an optional end; every complete edit is saved right away. */
export function DateEditor({
  includeTime,
  value,
  onChange,
  onDone,
}: {
  includeTime: boolean;
  value: { start: string; end?: string | null } | null;
  onChange: (value: RowValue | null) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation("database");
  const type = includeTime ? "datetime-local" : "date";
  const start = dateToInput(value?.start, includeTime);
  const end = dateToInput(value?.end ?? null, includeTime);
  const hasEnd = !!value?.end;

  function setStart(text: string) {
    const iso = inputToDate(text, includeTime);
    if (!iso) return;
    onChange({ start: iso, end: value?.end ?? null });
  }
  function setEnd(text: string) {
    const iso = inputToDate(text, includeTime);
    if (!iso || !value) return;
    onChange({ start: value.start, end: iso });
  }
  function toggleEnd(on: boolean) {
    if (!value) return;
    onChange({ start: value.start, end: on ? value.start : null });
  }

  return (
    <div
      className="flex flex-col gap-3 p-3"
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          onDone();
        }
      }}
    >
      <label className="flex flex-col gap-1 text-[12.5px] font-medium text-text-2">
        {t("date.start")}
        <input type={type} autoFocus value={start} onChange={(e) => setStart(e.target.value)} className="kp-input" />
      </label>
      <Switch checked={hasEnd} onChange={toggleEnd} disabled={!value} label={t("date.endDate")} className="text-[13.5px]" />
      {hasEnd && (
        <label className="flex flex-col gap-1 text-[12.5px] font-medium text-text-2">
          {t("date.end")}
          <input type={type} value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} className="kp-input" />
        </label>
      )}
      <div className="flex justify-between">
        <button
          type="button"
          onClick={() => {
            onChange(null);
            onDone();
          }}
          disabled={!value}
          className="rounded-[5px] px-2 py-1 text-[13px] text-text-2 hover:bg-surface-3 disabled:opacity-50"
        >
          {t("date.clear")}
        </button>
        <button type="button" onClick={onDone} className="rounded-[5px] px-2 py-1 text-[13px] font-medium text-accent-text hover:bg-accent-soft">
          {t("date.done")}
        </button>
      </div>
    </div>
  );
}
