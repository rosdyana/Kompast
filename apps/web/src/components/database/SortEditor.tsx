import { useRef, useState } from "react";

/** The server accepts at most this many sort rules. */
export const MAX_SORTS = 10;
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Button, IconButton } from "@kompast/ui/Button";
import { SelectMenu, type SelectOption } from "@kompast/ui/SelectMenu";
import type { SortRule } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { SinglePick } from "./FilterEditor";
import { TypeIcon } from "./icons";
import { DragHandle, ReorderList } from "./Reorder";
import type { ColumnInfo } from "./utils";

/** Sort rules in priority order: pick a property, flip the direction, drag to reorder, remove. */
export function SortEditor({
  sorts,
  columns,
  byId,
  onChange,
}: {
  sorts: SortRule[];
  columns: ColumnInfo[];
  byId: Map<string, ColumnInfo>;
  onChange: (next: SortRule[]) => void;
}) {
  const { t } = useTranslation("database");
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const unused = columns.filter((c) => !sorts.some((s) => s.propertyId === c.id));
  const optionsFor = (keep?: string): SelectOption[] =>
    columns.filter((c) => c.id === keep || unused.includes(c)).map((c) => ({ value: c.id, label: c.name, icon: <TypeIcon type={c.type} /> }));

  return (
    <div className="flex flex-col gap-1 p-3">
      {sorts.length === 0 && <p className="pb-1 text-[13px] text-text-3">{t("sort.empty")}</p>}
      <ReorderList
        items={sorts}
        getId={(s) => s.propertyId}
        getLabel={(s) => byId.get(s.propertyId)?.name ?? ""}
        className="flex flex-col gap-1"
        onMove={(activeId, overId) => {
          const ids = sorts.map((s) => s.propertyId);
          const from = ids.indexOf(activeId);
          const to = ids.indexOf(overId);
          if (from < 0 || to < 0) return;
          const next = sorts.filter((s) => s.propertyId !== activeId);
          next.splice(to, 0, sorts[from]!);
          onChange(next);
        }}
        render={(rule, api) => {
          const column = byId.get(rule.propertyId);
          if (!column) return null;
          return (
            <div className="flex items-center gap-2 rounded-[6px] py-0.5">
              <DragHandle handleProps={api.handleProps} disabled={sorts.length < 2} />
              <SinglePick
                options={optionsFor(rule.propertyId)}
                value={rule.propertyId}
                onSelect={(id) => onChange(sorts.map((s) => (s.propertyId === rule.propertyId ? { ...s, propertyId: id } : s)))}
                ariaLabel={t("sort.property")}
                className="min-w-0 flex-1"
              >
                <TypeIcon type={column.type} />
                <span className="truncate">{column.name}</span>
              </SinglePick>
              <Button
                variant="outline"
                size="md"
                aria-label={t("sort.toggleDirection")}
                onClick={() => onChange(sorts.map((s) => (s.propertyId === rule.propertyId ? { ...s, direction: s.direction === "asc" ? "desc" : "asc" } : s)))}
                className="w-[130px] justify-start text-[13px]"
              >
                {rule.direction === "asc" ? <ArrowUp size={14} strokeWidth={2} /> : <ArrowDown size={14} strokeWidth={2} />}
                {rule.direction === "asc" ? t("sort.ascending") : t("sort.descending")}
              </Button>
              <IconButton aria-label={t("sort.remove")} title={t("sort.remove")} onClick={() => onChange(sorts.filter((s) => s.propertyId !== rule.propertyId))} className="hover:text-danger">
                <Trash2 size={14} strokeWidth={1.75} />
              </IconButton>
            </div>
          );
        }}
      />
      <div>
        <Button ref={addRef} variant="ghost" size="sm" disabled={unused.length === 0 || sorts.length >= MAX_SORTS} onClick={() => setAddOpen((v) => !v)} aria-haspopup="listbox">
          <Plus size={14} strokeWidth={2} />
          {t("sort.add")}
        </Button>
        <SelectMenu
          open={addOpen}
          onClose={() => setAddOpen(false)}
          anchorRef={addRef}
          options={optionsFor()}
          value={null}
          onSelect={(id) => onChange([...sorts, { propertyId: id, direction: "asc" }])}
          width={220}
          searchPlaceholder={t("picker.search")}
          emptyText={t("picker.noMatches")}
        />
      </div>
      {sorts.length > 0 && (
        <Button variant="ghost" size="sm" onClick={() => onChange([])} className="mt-1 self-start text-text-2">
          {t("sort.clear")}
        </Button>
      )}
    </div>
  );
}
