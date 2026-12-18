import { useMemo } from "react";
import { useTranslation } from "@kompast/i18n";
import { VIRTUAL_COLUMNS, type ColumnInfo, type DbProperty } from "./utils";

/** Every column a view can show: the title, the stored properties, then created/edited time and creator. */
export function useColumns(properties: DbProperty[]) {
  const { t } = useTranslation("database");
  return useMemo(() => {
    const virtual: ColumnInfo[] = VIRTUAL_COLUMNS.map((id) => ({ id, type: id, name: t(`virtual.${id}`), property: null }));
    const stored: ColumnInfo[] = properties.map((p) => ({ id: p.id, type: p.type, name: p.name, property: p }));
    const columns = [virtual[0]!, ...stored, ...virtual.slice(1)];
    return { columns, byId: new Map(columns.map((c) => [c.id, c])) };
  }, [properties, t]);
}
