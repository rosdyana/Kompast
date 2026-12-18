import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useToast } from "@kompast/ui/Toast";
import { useTranslation, type SupportedLocale } from "@kompast/i18n";
import { addSelectOptionFn, listDatabaseMembersFn, setDatabaseRowValuesFn } from "@/lib/server-fns/databases";
import { saveRowChange } from "./optimistic-rows";
import { nextOptionColor, type DbPerson, type DbProperty, type DbRow, type RowValue } from "./utils";

const INTL_LOCALE: Record<SupportedLocale, string> = { en: "en-US", id: "id-ID", "zh-Hant": "zh-Hant-TW" };

/**
 * What the cell editors need about the database they sit in. Provided by DatabaseView and by RowPropertiesPanel, so
 * a table cell and a row-page property are the same component.
 */
interface DatabaseContextValue {
  databasePageId: string;
  properties: DbProperty[];
  canEdit: boolean;
  locale: string;
  /** People who can see the database (loaded on first use) plus everyone the loaded rows mention. */
  people: DbPerson[];
  membersLoaded: boolean;
  ensureMembers: () => void;
  personName: (id: string) => string;
  /** Optimistic edit of one row's values (key "title" renames); toasts and rolls back on failure. */
  setValues: (rowId: string, values: Record<string, RowValue | null>) => void;
  /** Adds an option to a select property and resolves with its id (null when it failed). */
  addOption: (property: DbProperty, name: string) => Promise<string | null>;
}

const DatabaseContext = createContext<DatabaseContextValue | null>(null);

export function useDatabase(): DatabaseContextValue {
  const ctx = useContext(DatabaseContext);
  if (!ctx) throw new Error("useDatabase outside a database");
  return ctx;
}

/**
 * Saves a row's values optimistically (key "title" renames): the edit shows at once, runs after earlier edits, and on
 * failure is taken back with an error toast. `onSaved` runs after either outcome so the rows reload; it gets the
 * updated row on success.
 */
export function useRowValueSaver(onSaved: (row?: DbRow) => void) {
  const { t } = useTranslation("database");
  const toast = useToast();
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  return useCallback(
    (rowId: string, values: Record<string, RowValue | null>) => {
      saveRowChange({ kind: "values", rowId, values }, () => setDatabaseRowValuesFn({ data: { rowPageId: rowId, values } }))
        .then((row) => onSavedRef.current(row))
        .catch((err: unknown) => {
          toast.show({ tone: "error", title: t("errors.saveRow"), description: err instanceof Error ? err.message : undefined });
          onSavedRef.current();
        });
    },
    [toast, t],
  );
}

export function DatabaseProvider({
  databasePageId,
  properties,
  canEdit,
  people: loadedPeople,
  onSaved,
  onPropertyUpdated,
  children,
}: {
  databasePageId: string;
  properties: DbProperty[];
  canEdit: boolean;
  /** Names for users the loaded rows mention. */
  people: DbPerson[];
  /** A value edit reached the server (with the updated row), or failed (no row): reload. */
  onSaved: (row?: DbRow) => void;
  onPropertyUpdated: (property: DbProperty) => void;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation("database");
  const toast = useToast();
  const locale = INTL_LOCALE[i18n.language as SupportedLocale] ?? "en-US";
  const [members, setMembers] = useState<DbPerson[] | null>(null);
  const membersRequested = useRef(false);

  const ensureMembers = useCallback(() => {
    if (membersRequested.current) return;
    membersRequested.current = true;
    listDatabaseMembersFn({ data: { databasePageId } })
      .then((list) => setMembers(list.map((m) => ({ id: m.userId, name: m.name, image: m.image }))))
      .catch(() => {
        membersRequested.current = false;
      });
  }, [databasePageId]);

  const people = useMemo(() => {
    const byId = new Map<string, DbPerson>();
    for (const p of loadedPeople) byId.set(p.id, p);
    for (const p of members ?? []) byId.set(p.id, p);
    return [...byId.values()];
  }, [loadedPeople, members]);

  const personName = useCallback((id: string) => people.find((p) => p.id === id)?.name ?? t("person.unknown"), [people, t]);

  const setValues = useRowValueSaver(onSaved);

  const addOption = useCallback(
    async (property: DbProperty, name: string) => {
      const existing = property.options.options ?? [];
      try {
        const option = await addSelectOptionFn({ data: { propertyId: property.id, name, color: nextOptionColor(existing.length) } });
        // The server appended it atomically (or returned the existing option of that name); mirror it locally.
        if (!existing.some((o) => o.id === option.id)) {
          onPropertyUpdated({ ...property, options: { ...property.options, options: [...existing, option] } });
        }
        return option.id;
      } catch (err) {
        toast.show({ tone: "error", title: t("errors.addOption"), description: err instanceof Error ? err.message : undefined });
        return null;
      }
    },
    [onPropertyUpdated, toast, t],
  );

  const value = useMemo<DatabaseContextValue>(
    () => ({
      databasePageId,
      properties,
      canEdit,
      locale,
      people,
      membersLoaded: members !== null,
      ensureMembers,
      personName,
      setValues,
      addOption,
    }),
    [databasePageId, properties, canEdit, locale, people, members, ensureMembers, personName, setValues, addOption],
  );

  // Person pickers and filters need the member list; load it as soon as the schema has a person property.
  useEffect(() => {
    if (properties.some((p) => p.type === "person")) ensureMembers();
  }, [properties, ensureMembers]);

  return <DatabaseContext.Provider value={value}>{children}</DatabaseContext.Provider>;
}
