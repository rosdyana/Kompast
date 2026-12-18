import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { Button, IconButton } from "@kompast/ui/Button";
import { SelectMenu, type SelectOption } from "@kompast/ui/SelectMenu";
import {
  RELATIVE_DATES,
  operatorTakesValue,
  operatorsFor,
  type DateFilterValue,
  type FilterCondition,
  type FilterGroup,
  type FilterOperator,
  type RelativeDate,
} from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";
import { useDatabase } from "./context";
import { OptionLozenge, PersonChip } from "./cells";
import { TypeIcon } from "./icons";
import {
  addChild,
  canAddGroupAt,
  isGroup,
  localToday,
  newCondition,
  newGroup,
  parseNumberInput,
  removeNode,
  retargetCondition,
  setGroupOp,
  updateNode,
  withOperator,
  withValue,
  type ColumnInfo,
  type NodePath,
} from "./utils";

// ---------------------------------------------------------------------------------------------------
// Small pickers
// ---------------------------------------------------------------------------------------------------

function PickerButton({
  buttonRef,
  onClick,
  open,
  children,
  ariaLabel,
  className,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>;
  onClick: () => void;
  open: boolean;
  children: ReactNode;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      aria-haspopup="listbox"
      aria-expanded={open}
      className={cn(
        "inline-flex h-8 min-w-0 items-center gap-1.5 rounded-[6px] border border-border-2 bg-surface px-2 text-[13px] hover:bg-surface-2",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">{children}</span>
      <ChevronDown size={12} strokeWidth={2} className="flex-none text-text-3" />
    </button>
  );
}

export function SinglePick({
  options,
  value,
  onSelect,
  ariaLabel,
  width = 220,
  className,
  children,
}: {
  options: SelectOption[];
  value: string | null;
  onSelect: (value: string) => void;
  ariaLabel: string;
  width?: number;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("database");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <PickerButton buttonRef={ref} open={open} onClick={() => setOpen((v) => !v)} ariaLabel={ariaLabel} className={className}>
        {children}
      </PickerButton>
      <SelectMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={ref}
        options={options}
        value={value}
        onSelect={onSelect}
        width={width}
        searchPlaceholder={t("picker.search")}
        emptyText={t("picker.noMatches")}
      />
    </>
  );
}

function MultiPick({
  options,
  values,
  onToggle,
  ariaLabel,
  summary,
}: {
  options: SelectOption[];
  values: string[];
  onToggle: (value: string) => void;
  ariaLabel: string;
  summary: ReactNode;
}) {
  const { t } = useTranslation("database");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <PickerButton buttonRef={ref} open={open} onClick={() => setOpen((v) => !v)} ariaLabel={ariaLabel} className="min-w-[140px] max-w-[260px]">
        {summary}
      </PickerButton>
      <SelectMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={ref}
        multiple
        options={options}
        values={values}
        onToggle={onToggle}
        width={240}
        searchPlaceholder={t("picker.search")}
        emptyText={t("picker.noMatches")}
      />
    </>
  );
}

/** Text/number input that applies a short moment after typing stops (so typing doesn't save a view per keystroke), and on blur. */
function DebouncedField({
  value,
  onCommit,
  ariaLabel,
  inputMode,
  type = "text",
}: {
  value: string;
  onCommit: (text: string) => void;
  ariaLabel: string;
  inputMode?: "decimal";
  type?: "text" | "date";
}) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  const latest = useRef({ draft, value, onCommit });
  latest.current = { draft, value, onCommit };
  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);
  useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => latest.current.onCommit(draft), 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);
  return (
    <input
      type={type}
      value={draft}
      inputMode={inputMode}
      aria-label={ariaLabel}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        if (latest.current.draft !== latest.current.value) latest.current.onCommit(latest.current.draft);
      }}
      onChange={(e) => setDraft(e.target.value)}
      className="kp-input h-8 min-w-[120px] flex-1 text-[13px]"
    />
  );
}

// ---------------------------------------------------------------------------------------------------
// Value editors
// ---------------------------------------------------------------------------------------------------

function DateValueEditor({ condition, onChange }: { condition: FilterCondition; onChange: (v: DateFilterValue) => void }) {
  const { t } = useTranslation("database");
  const value = condition.value && typeof condition.value === "object" && !Array.isArray(condition.value) ? (condition.value as DateFilterValue) : null;
  const isRange = condition.operator === "date_between";
  const relative = value && "relative" in value ? value.relative : null;
  const mode = relative ?? "exact";
  const options: SelectOption[] = [
    { value: "exact", label: isRange ? t("filter.dateRange") : t("filter.exactDate") },
    ...RELATIVE_DATES.map((r) => ({ value: r, label: t(`filter.relative.${r}`) })),
  ];

  function setMode(next: string) {
    if (next === "exact") onChange(isRange ? { start: localToday(), end: localToday() } : { date: localToday() });
    else onChange({ relative: next as RelativeDate });
  }

  return (
    <>
      <SinglePick options={options} value={mode} onSelect={setMode} ariaLabel={t("filter.dateMode")} className="min-w-[130px]">
        {mode === "exact" ? (isRange ? t("filter.dateRange") : t("filter.exactDate")) : t(`filter.relative.${mode as RelativeDate}`)}
      </SinglePick>
      {mode === "exact" && !isRange && (
        <DebouncedField type="date" ariaLabel={t("filter.date")} value={value && "date" in value ? value.date : ""} onCommit={(d) => d && onChange({ date: d })} />
      )}
      {mode === "exact" && isRange && (
        <>
          <DebouncedField
            type="date"
            ariaLabel={t("filter.dateFrom")}
            value={value && "start" in value ? value.start : ""}
            onCommit={(d) => d && onChange({ start: d, end: value && "end" in value ? value.end : d })}
          />
          <DebouncedField
            type="date"
            ariaLabel={t("filter.dateTo")}
            value={value && "end" in value ? value.end : ""}
            onCommit={(d) => d && onChange({ start: value && "start" in value ? value.start : d, end: d })}
          />
        </>
      )}
    </>
  );
}

function ValueEditor({ condition, column, onChange }: { condition: FilterCondition; column: ColumnInfo; onChange: (c: FilterCondition) => void }) {
  const { t } = useTranslation("database");
  const { people, personName, ensureMembers } = useDatabase();
  const op = condition.operator;
  const type = column.type;

  useEffect(() => {
    if (type === "person" || type === "created_by") ensureMembers();
  }, [type, ensureMembers]);

  if (!operatorTakesValue(op)) return null;

  if (type === "date" || type === "created_time" || type === "last_edited_time") {
    return <DateValueEditor condition={condition} onChange={(v) => onChange(withValue(condition, v))} />;
  }

  if (type === "number") {
    return (
      <DebouncedField
        inputMode="decimal"
        ariaLabel={t("filter.value")}
        value={typeof condition.value === "number" ? String(condition.value) : ""}
        onCommit={(text) => {
          const n = parseNumberInput(text);
          if (n !== undefined) onChange(withValue(condition, n === null ? undefined : n));
        }}
      />
    );
  }

  if (type === "select" || type === "multi_select") {
    const options = column.property?.options.options ?? [];
    const pickOptions: SelectOption[] = options.map((o) => ({ value: o.id, label: o.name, icon: <OptionLozenge name={o.name} color={o.color} />, hideLabel: true }));
    if (op === "is" || op === "is_not") {
      const current = typeof condition.value === "string" ? condition.value : null;
      const chosen = options.find((o) => o.id === current);
      return (
        <SinglePick options={pickOptions} value={current} onSelect={(v) => onChange(withValue(condition, v))} ariaLabel={t("filter.value")} className="min-w-[140px]">
          {chosen ? <OptionLozenge name={chosen.name} color={chosen.color} /> : <span className="text-text-3">{t("filter.choose")}</span>}
        </SinglePick>
      );
    }
    const values = Array.isArray(condition.value) ? condition.value : typeof condition.value === "string" ? [condition.value] : [];
    const chosen = values.map((id) => options.find((o) => o.id === id)).filter((o): o is NonNullable<typeof o> => !!o);
    return (
      <MultiPick
        options={pickOptions}
        values={values}
        ariaLabel={t("filter.value")}
        onToggle={(id) => onChange(withValue(condition, values.includes(id) ? values.filter((v) => v !== id) : [...values, id]))}
        summary={
          chosen.length === 0 ? (
            <span className="text-text-3">{t("filter.choose")}</span>
          ) : (
            <span className="flex min-w-0 gap-1 overflow-hidden">
              {chosen.map((o) => (
                <OptionLozenge key={o.id} name={o.name} color={o.color} />
              ))}
            </span>
          )
        }
      />
    );
  }

  if (type === "person" || type === "created_by") {
    const values = Array.isArray(condition.value) ? condition.value : typeof condition.value === "string" ? [condition.value] : [];
    const pickOptions: SelectOption[] = [
      { value: "me", label: t("filter.me"), icon: <PersonChip name={t("filter.me")} />, hideLabel: true },
      ...people.map((p) => ({ value: p.id, label: p.name, icon: <PersonChip name={p.name} image={p.image} />, hideLabel: true })),
    ];
    return (
      <MultiPick
        options={pickOptions}
        values={values}
        ariaLabel={t("filter.value")}
        onToggle={(id) => onChange(withValue(condition, values.includes(id) ? values.filter((v) => v !== id) : [...values, id]))}
        summary={
          values.length === 0 ? (
            <span className="text-text-3">{t("filter.choose")}</span>
          ) : (
            <span className="truncate">{values.map((v) => (v === "me" ? t("filter.me") : personName(v))).join(", ")}</span>
          )
        }
      />
    );
  }

  // text, url, title
  return <DebouncedField ariaLabel={t("filter.value")} value={typeof condition.value === "string" ? condition.value : ""} onCommit={(text) => onChange(withValue(condition, text === "" ? undefined : text))} />;
}

// ---------------------------------------------------------------------------------------------------
// Rules and groups
// ---------------------------------------------------------------------------------------------------

function Lead({ index, op, onOp }: { index: number; op: "and" | "or"; onOp?: (op: "and" | "or") => void }) {
  const { t } = useTranslation("database");
  const options: SelectOption[] = [
    { value: "and", label: t("filter.and") },
    { value: "or", label: t("filter.or") },
  ];
  return (
    <div className="flex h-8 w-[64px] flex-none items-center text-[13px] text-text-2">
      {index === 0 ? (
        t("filter.where")
      ) : index === 1 && onOp ? (
        <SinglePick options={options} value={op} onSelect={(v) => onOp(v as "and" | "or")} ariaLabel={t("filter.groupOperator")} width={120} className="w-full">
          {op === "and" ? t("filter.and") : t("filter.or")}
        </SinglePick>
      ) : (
        <span className="px-2">{op === "and" ? t("filter.and") : t("filter.or")}</span>
      )}
    </div>
  );
}

function RuleRow({
  condition,
  index,
  groupOp,
  onGroupOp,
  columns,
  byId,
  onChange,
  onRemove,
}: {
  condition: FilterCondition;
  index: number;
  groupOp: "and" | "or";
  onGroupOp: (op: "and" | "or") => void;
  columns: ColumnInfo[];
  byId: Map<string, ColumnInfo>;
  onChange: (c: FilterCondition) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation("database");
  const column = byId.get(condition.propertyId);
  if (!column) return null;
  const propertyOptions: SelectOption[] = columns.map((c) => ({ value: c.id, label: c.name, icon: <TypeIcon type={c.type} /> }));
  const operatorOptions: SelectOption[] = operatorsFor(column.type).map((o) => ({ value: o, label: t(`filter.op.${o}`) }));
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Lead index={index} op={groupOp} onOp={onGroupOp} />
      <SinglePick
        options={propertyOptions}
        value={column.id}
        onSelect={(id) => {
          const next = byId.get(id);
          if (next && id !== column.id) onChange(retargetCondition(condition, id, next.type));
        }}
        ariaLabel={t("filter.property")}
        className="w-[140px]"
      >
        <TypeIcon type={column.type} />
        <span className="truncate">{column.name}</span>
      </SinglePick>
      <SinglePick
        options={operatorOptions}
        value={condition.operator}
        onSelect={(o) => onChange(withOperator(condition, o as FilterOperator))}
        ariaLabel={t("filter.operator")}
        className="w-[130px]"
      >
        {t(`filter.op.${condition.operator}`)}
      </SinglePick>
      <ValueEditor condition={condition} column={column} onChange={onChange} />
      <IconButton aria-label={t("filter.removeRule")} title={t("filter.removeRule")} onClick={onRemove} className="ml-auto hover:text-danger">
        <Trash2 size={14} strokeWidth={1.75} />
      </IconButton>
    </div>
  );
}

function GroupBody({
  group,
  path,
  columns,
  byId,
  onFilter,
  root,
}: {
  group: FilterGroup;
  path: NodePath;
  columns: ColumnInfo[];
  byId: Map<string, ColumnInfo>;
  onFilter: (next: FilterGroup) => void;
  root: FilterGroup;
}) {
  const { t } = useTranslation("database");
  const defaultColumn = columns.find((c) => c.property) ?? columns[0]!;
  const nested = path.length > 0;
  return (
    <div className="flex flex-col gap-2">
      {group.children.map((child, i) => {
        const childPath = [...path, i];
        if (isGroup(child)) {
          return (
            <div key={i} className="flex flex-wrap items-start gap-2">
              <Lead index={i} op={group.op} onOp={(op) => onFilter(setGroupOp(root, path, op))} />
              <div className="min-w-0 flex-1 rounded-[8px] border border-border bg-surface-2 p-2">
                <GroupBody group={child} path={childPath} columns={columns} byId={byId} onFilter={onFilter} root={root} />
              </div>
              <IconButton aria-label={t("filter.removeGroup")} title={t("filter.removeGroup")} onClick={() => onFilter(removeNode(root, childPath))} className="hover:text-danger">
                <Trash2 size={14} strokeWidth={1.75} />
              </IconButton>
            </div>
          );
        }
        return (
          <RuleRow
            key={i}
            condition={child}
            index={i}
            groupOp={group.op}
            onGroupOp={(op) => onFilter(setGroupOp(root, path, op))}
            columns={columns}
            byId={byId}
            onChange={(c) => onFilter(updateNode(root, childPath, () => c))}
            onRemove={() => onFilter(removeNode(root, childPath))}
          />
        );
      })}
      {group.children.length === 0 && nested && <p className="px-1 text-[13px] text-text-3">{t("filter.emptyGroup")}</p>}
      <div className="flex flex-wrap gap-1">
        <Button variant="ghost" size="sm" onClick={() => onFilter(addChild(root, path, newCondition(defaultColumn.id, defaultColumn.type)))}>
          <Plus size={14} strokeWidth={2} />
          {t("filter.addRule")}
        </Button>
        {canAddGroupAt(path) && (
          <Button variant="ghost" size="sm" onClick={() => onFilter(addChild(root, path, newGroup()))}>
            <Plus size={14} strokeWidth={2} />
            {t("filter.addGroup")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** The advanced filter: a root AND/OR group of rules and (one level of) nested groups. Every edit is reported at once. */
export function FilterEditor({
  filter,
  onChange,
  columns,
  byId,
}: {
  filter: FilterGroup;
  onChange: (next: FilterGroup) => void;
  columns: ColumnInfo[];
  byId: Map<string, ColumnInfo>;
}) {
  const { t } = useTranslation("database");
  return (
    <div className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto p-3">
      {filter.children.length === 0 && <p className="text-[13px] text-text-3">{t("filter.empty")}</p>}
      <GroupBody group={filter} path={[]} columns={columns} byId={byId} onFilter={onChange} root={filter} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// Chips for the toolbar
// ---------------------------------------------------------------------------------------------------

/** Plain-text summary of a rule, for a chip. */
export function describeCondition(c: FilterCondition, column: ColumnInfo, t: (key: string, o?: Record<string, unknown>) => string, personName: (id: string) => string): string {
  const op = t(`filter.op.${c.operator}`);
  let value = "";
  const v = c.value;
  if (operatorTakesValue(c.operator) && v !== undefined) {
    if (typeof v === "string" || typeof v === "number") {
      const option = column.property?.options.options?.find((o) => o.id === v);
      value = option ? option.name : String(v);
    } else if (Array.isArray(v)) {
      value = v
        .map((id) => (id === "me" ? t("filter.me") : (column.property?.options.options?.find((o) => o.id === id)?.name ?? personName(id))))
        .join(", ");
    } else if ("relative" in v) value = t(`filter.relative.${v.relative}`);
    else if ("date" in v) value = v.date;
    else value = `${v.start} → ${v.end}`;
  }
  return [column.name, op, value].filter(Boolean).join(" ");
}
