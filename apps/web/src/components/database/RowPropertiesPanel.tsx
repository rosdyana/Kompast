import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "@kompast/i18n";
import { getDatabaseFn, getDatabaseRowFn } from "@/lib/server-fns/databases";
import { PersonChip, PropertyCell } from "./cells";
import { DatabaseProvider, useDatabase, useRowValueSaver } from "./context";
import { TypeIcon } from "./icons";
import { nextLoadSeq, rowStore } from "./optimistic-rows";
import { applyRowChanges, formatMoment, type DatabaseDetail, type DbPerson, type DbProperty, type DbRow } from "./utils";

/**
 * The property values of a database row, shown above the row page's editor, editable inline with the same cell
 * editors as the table (read-only without edit access), plus created/edited time and creator.
 */
export interface RowPropertiesPanelProps {
  rowPageId: string;
  databasePageId: string;
  /** False for readers without edit access on the row page. */
  canEdit: boolean;
}

export function RowPropertiesPanel({ rowPageId, databasePageId, canEdit }: RowPropertiesPanelProps) {
  const [detail, setDetail] = useState<DatabaseDetail | null>(null);
  const [row, setRow] = useState<{ row: DbRow; people: DbPerson[]; loadSeq: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const token = useRef(0);

  useEffect(() => {
    let cancelled = false;
    getDatabaseFn({ data: { databasePageId } })
      .then((d) => !cancelled && setDetail(d))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [databasePageId]);

  const loadRow = useCallback(async () => {
    const mine = ++token.current;
    const seq = nextLoadSeq();
    try {
      const res = await getDatabaseRowFn({ data: { rowPageId } });
      if (mine !== token.current) return;
      setRow({ row: res.row, people: res.people, loadSeq: seq });
    } catch {
      if (mine === token.current) setFailed(true);
    }
  }, [rowPageId]);
  useEffect(() => {
    setRow(null);
    void loadRow();
  }, [loadRow]);

  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => void loadRow(), 350);
  }, [loadRow]);
  useEffect(
    () => () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
    },
    [],
  );

  /** An edit was saved: the server's answer is the row, so no reload (and no page scan) is needed. */
  const onRowSaved = useCallback(
    (saved?: DbRow) => {
      if (!saved) return scheduleReload();
      setRow((prev) => (prev ? { ...prev, row: saved, loadSeq: nextLoadSeq() } : prev));
    },
    [scheduleReload],
  );

  const onPropertyUpdated = useCallback((property: DbProperty) => {
    setDetail((d) => (d ? { ...d, properties: d.properties.map((p) => (p.id === property.id ? property : p)) } : d));
  }, []);

  const missing = rowStore.useMissing(row?.loadSeq ?? 0);
  const current = useMemo(() => (row ? applyRowChanges([row.row], 1, missing, databasePageId).rows[0]! : null), [row, missing, databasePageId]);

  if (failed || !detail || !current || !row) return null;
  const properties = detail.properties;
  return (
    <DatabaseProvider
      databasePageId={databasePageId}
      properties={properties}
      canEdit={canEdit}
      people={row.people}
      onSaved={onRowSaved}
      onPropertyUpdated={onPropertyUpdated}
    >
      <PanelBody row={current} properties={properties} canEdit={canEdit} onSaved={onRowSaved} />
    </DatabaseProvider>
  );
}

function PanelBody({ row, properties, canEdit, onSaved }: { row: DbRow; properties: DbProperty[]; canEdit: boolean; onSaved: (row?: DbRow) => void }) {
  const { t } = useTranslation("database");
  const { locale, personName } = useDatabase();
  const setValues = useRowValueSaver(onSaved);
  return (
    <section aria-label={t("panel.label")} className="mb-4 rounded-[8px] border border-border bg-surface">
      <dl className="grid grid-cols-1 gap-y-0.5 p-2 sm:grid-cols-[minmax(120px,200px)_1fr]">
        {properties.map((p) => (
          <Fragment key={p.id}>
            <dt className="flex min-h-8 items-center gap-1.5 px-2 text-[13px] text-text-2">
              <TypeIcon type={p.type} />
              <span className="truncate">{p.name}</span>
            </dt>
            <dd className="min-w-0">
              <PropertyCell property={p} value={row.values[p.id]} canEdit={canEdit} layout="panel" onChange={(v) => setValues(row.pageId, { [p.id]: v })} />
            </dd>
          </Fragment>
        ))}
      </dl>
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 py-2 text-[12.5px] text-text-3">
        <span>{t("panel.created", { when: formatMoment(row.createdAt, locale) })}</span>
        <span>{t("panel.edited", { when: formatMoment(row.updatedAt, locale) })}</span>
        {row.createdBy && (
          <span className="inline-flex items-center gap-1.5">
            {t("panel.by")} <PersonChip name={personName(row.createdBy)} />
          </span>
        )}
      </p>
    </section>
  );
}
