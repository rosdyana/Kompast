import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, IconButton } from "@kompast/ui/Button";
import { Dialog } from "@kompast/ui/Dialog";
import { FormField, NativeSelect, TextField } from "@kompast/ui/Input";
import { Switch } from "@kompast/ui/Switch";
import { PROPERTY_TYPES, SELECT_OPTION_COLORS, type PropertyType, type SelectOptionColor } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { addDatabasePropertyFn, deleteDatabasePropertyFn, updateDatabasePropertyFn } from "@/lib/server-fns/databases";
import { OptionLozenge } from "./cells";
import { DragHandle, ReorderList } from "./Reorder";
import { nextOptionColor, reorderIds, type DbProperty } from "./utils";

interface DraftOption {
  /** Stable key for the list; the server id for options that already exist. */
  key: string;
  id?: string;
  name: string;
  color: SelectOptionColor;
}

let keySeq = 0;
const newKey = () => `new-${++keySeq}`;

/**
 * Creates or edits a property: name, type, select options (add, rename, color, delete, reorder), number format, date
 * time. Editing also deletes (with a confirmation). Nothing is saved until "Save".
 */
export function PropertyDialog({
  open,
  onClose,
  databasePageId,
  property,
  onSaved,
  onDeleted,
}: {
  open: boolean;
  onClose: () => void;
  databasePageId: string;
  /** Null: a new property. */
  property: DbProperty | null;
  /** `cleared`: values dropped by a type change or option removal. */
  onSaved: (property: DbProperty, info: { created: boolean; cleared: number }) => void;
  onDeleted: (propertyId: string) => void;
}) {
  if (!open) return null;
  return <PropertyDialogBody onClose={onClose} databasePageId={databasePageId} property={property} onSaved={onSaved} onDeleted={onDeleted} />;
}

function PropertyDialogBody({
  onClose,
  databasePageId,
  property,
  onSaved,
  onDeleted,
}: {
  onClose: () => void;
  databasePageId: string;
  property: DbProperty | null;
  onSaved: (property: DbProperty, info: { created: boolean; cleared: number }) => void;
  onDeleted: (propertyId: string) => void;
}) {
  const { t } = useTranslation("database");
  const [name, setName] = useState(property?.name ?? "");
  const [type, setType] = useState<PropertyType>(property?.type ?? "text");
  const [options, setOptions] = useState<DraftOption[]>(() =>
    (property?.options.options ?? []).map((o) => ({ key: o.id, id: o.id, name: o.name, color: o.color })),
  );
  const [format, setFormat] = useState<"number" | "percent" | "currency">(property?.options.format ?? "number");
  const [currency, setCurrency] = useState(property?.options.currency ?? "USD");
  const [includeTime, setIncludeTime] = useState(property?.options.includeTime === true);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const typeChanged = !!property && type !== property.type;
  const removedOptions = property ? (property.options.options ?? []).filter((o) => !options.some((d) => d.id === o.id)).length : 0;
  const hasOptions = type === "select" || type === "multi_select";

  function buildOptions() {
    if (hasOptions) return { options: options.filter((o) => o.name.trim()).map((o) => ({ ...(o.id ? { id: o.id } : {}), name: o.name.trim(), color: o.color })) };
    if (type === "number") return { format, ...(format === "currency" ? { currency: currency.trim().toUpperCase().slice(0, 3) || "USD" } : {}) };
    if (type === "date") return { includeTime };
    return undefined;
  }

  async function save() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t("property.nameRequired"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (!property) {
        const created = await addDatabasePropertyFn({ data: { databasePageId, name: trimmed, type, options: buildOptions() } });
        onSaved(created, { created: true, cleared: 0 });
      } else {
        const res = await updateDatabasePropertyFn({
          data: {
            propertyId: property.id,
            ...(trimmed !== property.name ? { name: trimmed } : {}),
            ...(typeChanged ? { type } : {}),
            // A type change converts the values; the new type's settings are set in a second pass.
            ...(!typeChanged ? { options: buildOptions() } : {}),
          },
        });
        onSaved(res.property, { created: false, cleared: res.cleared });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errors.generic"));
      setSaving(false);
    }
  }

  async function remove() {
    if (!property) return;
    setSaving(true);
    try {
      await deleteDatabasePropertyFn({ data: { propertyId: property.id } });
      onDeleted(property.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errors.generic"));
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      size="md"
      title={property ? t("property.editTitle") : t("property.addTitle")}
      closeLabel={t("common.close")}
      footer={
        <>
          {property && !confirmDelete && (
            <Button variant="ghost" onClick={() => setConfirmDelete(true)} disabled={saving} className="mr-auto text-danger hover:text-danger">
              <Trash2 size={14} strokeWidth={1.75} />
              {t("property.delete")}
            </Button>
          )}
          {property && confirmDelete && (
            <div className="mr-auto flex items-center gap-2">
              <span className="text-[13px] text-danger">{t("property.deleteConfirm", { name: property.name })}</span>
              <Button variant="danger" size="sm" onClick={() => void remove()} disabled={saving}>
                {t("property.deleteYes")}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)} disabled={saving}>
                {t("common.cancel")}
              </Button>
            </div>
          )}
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={saving}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4 pt-1"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <FormField label={t("property.name")} htmlFor="db-prop-name" error={error}>
          <TextField id="db-prop-name" data-autofocus value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
        </FormField>
        <FormField label={t("property.type")} htmlFor="db-prop-type">
          <NativeSelect id="db-prop-type" value={type} onChange={(e) => setType(e.target.value as PropertyType)}>
            {PROPERTY_TYPES.map((p) => (
              <option key={p} value={p}>
                {t(`types.${p}`)}
              </option>
            ))}
          </NativeSelect>
          {typeChanged && (
            <p role="alert" className="rounded-[6px] bg-amber-soft px-2.5 py-1.5 text-[12.5px] text-amber">
              {t("property.typeChangeWarning")}
            </p>
          )}
        </FormField>

        {hasOptions && !typeChanged && (
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-text-2">{t("property.options")}</span>
            <ReorderList
              items={options}
              getId={(o) => o.key}
              getLabel={(o) => o.name}
              className="flex flex-col gap-1"
              onMove={(a, b) => {
                const ids = reorderIds(options.map((o) => o.key), a, b);
                setOptions(ids.map((k) => options.find((o) => o.key === k)!));
              }}
              render={(option, api) => (
                <div className="flex items-center gap-1.5">
                  <DragHandle handleProps={api.handleProps} disabled={options.length < 2} />
                  <input
                    value={option.name}
                    maxLength={100}
                    aria-label={t("property.optionName")}
                    onChange={(e) => setOptions((list) => list.map((o) => (o.key === option.key ? { ...o, name: e.target.value } : o)))}
                    className="kp-input h-8 min-w-0 flex-1 text-[13.5px]"
                  />
                  <NativeSelect
                    value={option.color}
                    aria-label={t("property.optionColor")}
                    onChange={(e) => setOptions((list) => list.map((o) => (o.key === option.key ? { ...o, color: e.target.value as SelectOptionColor } : o)))}
                    className="h-8 w-[104px] text-[13px]"
                  >
                    {SELECT_OPTION_COLORS.map((c) => (
                      <option key={c} value={c}>
                        {t(`colors.${c}`)}
                      </option>
                    ))}
                  </NativeSelect>
                  <span className="hidden w-[84px] flex-none sm:block">
                    <OptionLozenge name={option.name || t("property.preview")} color={option.color} />
                  </span>
                  <IconButton aria-label={t("property.removeOption")} title={t("property.removeOption")} onClick={() => setOptions((list) => list.filter((o) => o.key !== option.key))} className="hover:text-danger">
                    <Trash2 size={14} strokeWidth={1.75} />
                  </IconButton>
                </div>
              )}
            />
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setOptions((list) => [...list, { key: newKey(), name: "", color: nextOptionColor(list.length) }])}>
                <Plus size={14} strokeWidth={2} />
                {t("property.addOption")}
              </Button>
              {removedOptions > 0 && <span className="text-[12.5px] text-amber">{t("property.removedOptionsWarning", { count: removedOptions })}</span>}
            </div>
          </div>
        )}

        {type === "number" && !typeChanged && (
          <div className="grid grid-cols-2 gap-3">
            <FormField label={t("property.numberFormat")} htmlFor="db-prop-format">
              <NativeSelect id="db-prop-format" value={format} onChange={(e) => setFormat(e.target.value as typeof format)}>
                <option value="number">{t("property.formatNumber")}</option>
                <option value="percent">{t("property.formatPercent")}</option>
                <option value="currency">{t("property.formatCurrency")}</option>
              </NativeSelect>
            </FormField>
            {format === "currency" && (
              <FormField label={t("property.currency")} htmlFor="db-prop-currency" hint={t("property.currencyHint")}>
                <TextField id="db-prop-currency" value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
              </FormField>
            )}
          </div>
        )}

        {type === "date" && !typeChanged && <Switch checked={includeTime} onChange={setIncludeTime} label={t("property.includeTime")} />}
      </form>
    </Dialog>
  );
}
