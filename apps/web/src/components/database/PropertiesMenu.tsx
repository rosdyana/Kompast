import { Eye, EyeOff, Pencil, Plus } from "lucide-react";
import { Button, IconButton } from "@kompast/ui/Button";
import type { DatabaseViewConfig } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import { TypeIcon } from "./icons";
import { DragHandle, ReorderList } from "./Reorder";
import { moveVisible, toggleVisible, type ColumnInfo } from "./utils";

/** Show/hide and reorder columns for this view (saved as your own view settings); with edit access also add and edit properties. */
export function PropertiesMenu({
  config,
  byId,
  columns,
  canEdit,
  onConfig,
  onAdd,
  onEdit,
}: {
  config: DatabaseViewConfig;
  byId: Map<string, ColumnInfo>;
  columns: ColumnInfo[];
  canEdit: boolean;
  onConfig: (next: DatabaseViewConfig) => void;
  onAdd: () => void;
  onEdit: (column: ColumnInfo) => void;
}) {
  const { t } = useTranslation("database");
  const shownIds = config.visibleProperties.filter((id) => id !== "title" && byId.has(id));
  const hidden = columns.filter((c) => !config.visibleProperties.includes(c.id));
  const title = byId.get("title");

  const editButton = (column: ColumnInfo) =>
    canEdit && column.property ? (
      <IconButton aria-label={t("properties.edit", { name: column.name })} title={t("properties.edit", { name: column.name })} onClick={() => onEdit(column)}>
        <Pencil size={13} strokeWidth={1.75} />
      </IconButton>
    ) : null;

  return (
    <div className="flex max-h-[70vh] flex-col overflow-y-auto p-2">
      <p className="px-1 pb-1.5 text-[12.5px] text-text-3">{t("properties.hint")}</p>
      {title && (
        <div className="flex items-center gap-1.5 rounded-[6px] py-0.5">
          <DragHandle handleProps={{}} disabled />
          <TypeIcon type="title" />
          <span className="min-w-0 flex-1 truncate text-[13.5px]">{title.name}</span>
          <span className="px-1 text-[12px] text-text-3">{t("properties.alwaysShown")}</span>
        </div>
      )}
      <ReorderList
        items={shownIds}
        getId={(id) => id}
        getLabel={(id) => byId.get(id)?.name ?? ""}
        onMove={(a, b) => onConfig(moveVisible(config, a, b))}
        render={(id, api) => {
          const column = byId.get(id)!;
          return (
            <div className="flex items-center gap-1.5 rounded-[6px] py-0.5">
              <DragHandle handleProps={api.handleProps} disabled={shownIds.length < 2} />
              <TypeIcon type={column.type} />
              <span className="min-w-0 flex-1 truncate text-[13.5px]">{column.name}</span>
              {editButton(column)}
              <IconButton aria-label={t("properties.hide", { name: column.name })} title={t("properties.hide", { name: column.name })} onClick={() => onConfig(toggleVisible(config, id))}>
                <Eye size={14} strokeWidth={1.75} />
              </IconButton>
            </div>
          );
        }}
      />
      {hidden.length > 0 && (
        <>
          <p className="px-1 pb-1 pt-3 text-[12px] font-medium uppercase tracking-wide text-text-3">{t("properties.hidden")}</p>
          {hidden.map((column) => (
            <div key={column.id} className="flex items-center gap-1.5 rounded-[6px] py-0.5">
              <span className="w-5 flex-none" />
              <TypeIcon type={column.type} />
              <span className="min-w-0 flex-1 truncate text-[13.5px] text-text-2">{column.name}</span>
              {editButton(column)}
              <IconButton aria-label={t("properties.show", { name: column.name })} title={t("properties.show", { name: column.name })} onClick={() => onConfig(toggleVisible(config, column.id))}>
                <EyeOff size={14} strokeWidth={1.75} />
              </IconButton>
            </div>
          ))}
        </>
      )}
      {canEdit && (
        <div className="mt-2 border-t border-border pt-2">
          <Button variant="ghost" size="sm" onClick={onAdd}>
            <Plus size={14} strokeWidth={2} />
            {t("properties.add")}
          </Button>
        </div>
      )}
    </div>
  );
}
