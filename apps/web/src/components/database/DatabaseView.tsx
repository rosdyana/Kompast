import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpDown, Columns3, ExternalLink, ListFilter, Plus, SlidersHorizontal, X } from "lucide-react";
import { Button } from "@kompast/ui/Button";
import { EmptyState, SkeletonRows } from "@kompast/ui/EmptyState";
import { SearchField } from "@kompast/ui/Input";
import { Switch } from "@kompast/ui/Switch";
import { useToast } from "@kompast/ui/Toast";
import { isConfigEqual, normalizeDatabaseViewConfig, type DatabaseViewConfig } from "@kompast/core/database-view-config";
import { useTranslation } from "@kompast/i18n";
import {
  clearPersonalViewConfigFn,
  createDatabaseRowFn,
  createDatabaseViewFn,
  deleteDatabaseViewFn,
  getDatabaseFn,
  moveDatabaseRowFn,
  queryDatabaseFn,
  reorderDatabaseViewFn,
  saveViewForEveryoneFn,
  setPersonalViewConfigFn,
  updateDatabaseViewFn,
} from "@/lib/server-fns/databases";
import { createSaveQueue } from "@/lib/optimistic";
import { cn } from "@/lib/cn";
import { BoardLayout } from "./BoardLayout";
import { DatabaseProvider, useDatabase, useRowValueSaver } from "./context";
import { describeCondition, FilterEditor, SinglePick } from "./FilterEditor";
import { nextLoadSeq, rowStore, saveRowChange } from "./optimistic-rows";
import { PropertiesMenu } from "./PropertiesMenu";
import { PropertyDialog } from "./PropertyDialog";
import { SortEditor } from "./SortEditor";
import { TableLayout } from "./TableLayout";
import { ToolbarPopover } from "./ToolbarPopover";
import { useColumns } from "./useColumns";
import { ViewTabs } from "./ViewTabs";
import {
  applyRowChanges,
  columnRowValue,
  countActiveConditions,
  isConditionComplete,
  isGroup,
  localToday,
  moveBetweenColumns,
  moveTarget,
  removeNode,
  type ColumnInfo,
  type DatabaseDetail,
  type DbPerson,
  type DbProperty,
  type DbRow,
  type RowValue,
  wire,
} from "./utils";

/**
 * A database's views (table / board), filters, sorts and rows. Used by the docs route for a database page and by
 * the `databaseView` block inside a doc (`embedded`).
 */
export interface DatabaseViewProps {
  databasePageId: string;
  /** The view to show first (a linked-view block pins one). Defaults to the database's first view. */
  initialViewId?: string;
  /** Inside a doc block: compact header, no page title. */
  embedded?: boolean;
  /** `?view=<id>` of the database page: wins over the remembered view. Ignored when embedded (a block pins its view). */
  viewParam?: string;
  /** With a user id the page remembers the active view per database and user (localStorage). Not used when embedded. */
  userId?: string;
  /** The active view changed by the user (the page mirrors it into `?view=`). */
  onViewChange?: (viewId: string) => void;
}

const viewStorageKey = (userId: string, databasePageId: string) => `kompast:database-view:${userId}:${databasePageId}`;
function readStoredView(key: string | null): string | null {
  if (!key || typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStoredView(key: string | null, id: string) {
  if (!key || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, id);
  } catch {
    /* private mode / quota: the view just isn't remembered */
  }
}

export function DatabaseView(props: DatabaseViewProps) {
  // A different database is a fresh component: no state carries over.
  return <DatabaseViewInner key={props.databasePageId} {...props} />;
}

interface RowsState {
  rows: DbRow[];
  total: number;
  hasMore: boolean;
  people: DbPerson[];
  loadSeq: number;
}
const EMPTY_ROWS: RowsState = { rows: [], total: 0, hasMore: false, people: [], loadSeq: 0 };
const PAGE = 100;

function DatabaseViewInner({ databasePageId, initialViewId, embedded = false, viewParam, userId, onViewChange }: DatabaseViewProps) {
  const { t } = useTranslation("database");
  const toast = useToast();
  // The toast context value changes whenever a toast appears; `fail` must not, or an error while loading rows would
  // re-run the load effect and loop.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const fail = useCallback(
    (title: string, err: unknown) => toastRef.current.show({ tone: "error", title, description: err instanceof Error ? err.message : undefined }),
    [],
  );

  // --- schema + views --------------------------------------------------------------------------------
  const [detail, setDetail] = useState<DatabaseDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const storageKey = !embedded && userId ? viewStorageKey(userId, databasePageId) : null;
  const [viewId, setViewIdState] = useState<string | null>(() => initialViewId ?? (embedded ? null : (viewParam ?? readStoredView(storageKey))));
  const setViewId = useCallback(
    (id: string | null) => {
      setViewIdState(id);
      if (!embedded && id) {
        writeStoredView(storageKey, id);
        onViewChange?.(id);
      }
    },
    [embedded, storageKey, onViewChange],
  );
  const loadDetail = useCallback(async () => {
    try {
      const d = await getDatabaseFn({ data: { databasePageId } });
      setDetail(d);
      setLoadError(null);
      return d;
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : t("errors.generic"));
      return null;
    }
  }, [databasePageId, t]);
  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const properties = detail?.properties ?? NO_PROPERTIES;
  const canEdit = detail?.canEdit ?? false;
  const view = useMemo(() => {
    if (!detail) return null;
    return detail.views.find((v) => v.id === viewId) ?? detail.views.find((v) => v.id === initialViewId) ?? detail.views[0] ?? null;
  }, [detail, viewId, initialViewId]);
  const { columns, byId } = useColumns(properties);
  const configProps = useMemo(() => properties.map((p) => ({ id: p.id, type: p.type })), [properties]);

  // --- the effective config: shared, or the caller's own saved changes, or what they just edited -------
  const [localConfigs, setLocalConfigs] = useState<Record<string, DatabaseViewConfig>>({});
  const configQueue = useRef(createSaveQueue());
  const latestLocal = useRef(localConfigs);
  latestLocal.current = localConfigs;

  const config = useMemo<DatabaseViewConfig | null>(() => {
    if (!view) return null;
    return normalizeDatabaseViewConfig(localConfigs[view.id] ?? view.personalConfig ?? view.config, configProps);
  }, [view, localConfigs, configProps]);
  const sharedConfig = view?.config ?? null;
  const differsFromShared = !!config && !!sharedConfig && !isConfigEqual(config, sharedConfig);

  const changeConfig = useCallback(
    (next: DatabaseViewConfig) => {
      if (!view || !config) return;
      const id = view.id;
      const prev = config;
      setLocalConfigs((m) => ({ ...m, [id]: next }));
      configQueue.current
        .enqueue(() => setPersonalViewConfigFn({ data: { viewId: id, config: wire(next) } }))
        .catch((err: unknown) => {
          // Take the edit back, unless a newer one has replaced it already.
          if (latestLocal.current[id] === next) setLocalConfigs((m) => ({ ...m, [id]: prev }));
          fail(t("errors.saveView"), err);
        });
    },
    [view, config, fail, t],
  );

  async function resetPersonal() {
    if (!view) return;
    const id = view.id;
    try {
      await configQueue.current.enqueue(() => clearPersonalViewConfigFn({ data: { viewId: id } }));
      setLocalConfigs((m) => ({ ...m, [id]: view.config }));
      setDetail((d) => (d ? { ...d, views: d.views.map((v) => (v.id === id ? { ...v, personalConfig: null } : v)) } : d));
    } catch (err) {
      fail(t("errors.saveView"), err);
    }
  }

  async function saveForEveryone() {
    if (!view || !config) return;
    const id = view.id;
    const next = config;
    try {
      await configQueue.current.enqueue(() => saveViewForEveryoneFn({ data: { viewId: id, config: wire(next) } }));
      setLocalConfigs((m) => ({ ...m, [id]: next }));
      setDetail((d) => (d ? { ...d, views: d.views.map((v) => (v.id === id ? { ...v, config: next, personalConfig: null } : v)) } : d));
      toast.show({ tone: "success", title: t("personal.savedForEveryone") });
    } catch (err) {
      fail(t("errors.saveForEveryone"), err);
    }
  }

  // --- rows -----------------------------------------------------------------------------------------
  const [rowsState, setRowsState] = useState<RowsState>(EMPTY_ROWS);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const rowsRef = useRef(rowsState);
  rowsRef.current = rowsState;
  const live = useRef({ config, view, search: debouncedSearch });
  live.current = { config, view, search: debouncedSearch };
  const token = useRef(0);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const loadRows = useCallback(
    async (mode: "fresh" | "keep" | "more") => {
      const { config: cfg, view: v, search: q } = live.current;
      if (!cfg || !v) return;
      const mine = ++token.current;
      const seq = nextLoadSeq();
      const have = rowsRef.current.rows.length;
      const offset = mode === "more" ? have : 0;
      const limit = mode === "more" ? PAGE : mode === "keep" ? Math.min(500, Math.max(PAGE, have)) : PAGE;
      if (mode === "more") setLoadingMore(true);
      else if (have === 0) setLoading(true);
      try {
        const res = await queryDatabaseFn({
          data: {
            databasePageId,
            viewId: v.id,
            config: wire(cfg),
            search: q || undefined,
            limit,
            offset,
            today: localToday(),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        });
        if (mine !== token.current) return;
        setRowsState((prev) => {
          const byId = new Map(prev.people.map((p) => [p.id, p]));
          for (const p of res.people) byId.set(p.id, p);
          const people = [...byId.values()];
          if (mode === "more") {
            const seen = new Set(prev.rows.map((r) => r.pageId));
            return { rows: [...prev.rows, ...res.rows.filter((r) => !seen.has(r.pageId))], total: res.total, hasMore: res.hasMore, people, loadSeq: prev.loadSeq };
          }
          return { rows: res.rows, total: res.total, hasMore: res.hasMore, people, loadSeq: seq };
        });
      } catch (err) {
        if (mine === token.current) fail(t("errors.loadRows"), err);
      } finally {
        if (mine === token.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [databasePageId, fail, t],
  );

  /** After edits: reload shortly after the last one, keeping what was loaded. */
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => void loadRows("keep"), 350);
  }, [loadRows]);
  useEffect(
    () => () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
    },
    [],
  );

  const queryKey = config && view ? JSON.stringify([view.id, config.filter, config.sorts, debouncedSearch, properties.map((p) => `${p.id}:${p.type}`)]) : null;
  useEffect(() => {
    if (queryKey) void loadRows("fresh");
  }, [queryKey, loadRows]);

  const missing = rowStore.useMissing(rowsState.loadSeq);
  const shown = useMemo(() => applyRowChanges(rowsState.rows, rowsState.total, missing, databasePageId), [rowsState.rows, rowsState.total, missing, databasePageId]);
  const setValues = useRowValueSaver(scheduleReload);

  // --- rows: create, move ---------------------------------------------------------------------------
  const [renameRowId, setRenameRowId] = useState<string | null>(null);

  async function createRow(values: Record<string, RowValue | null> = {}) {
    const pendingId = `pending-${Math.random().toString(36).slice(2, 10)}`;
    const now = new Date();
    const stored: Record<string, RowValue> = {};
    for (const [k, v] of Object.entries(values)) if (v !== null) stored[k] = v;
    const temp: DbRow = { pageId: pendingId, title: "", icon: null, createdAt: now, updatedAt: now, createdBy: null, values: stored };
    try {
      const created = await saveRowChange(
        { kind: "create", databasePageId, row: temp },
        () => createDatabaseRowFn({ data: { databasePageId, values: Object.keys(values).length > 0 ? values : undefined } }),
        (row) => ({ kind: "create", databasePageId, row: row as DbRow }),
      );
      setRenameRowId(created.pageId);
      scheduleReload();
    } catch (err) {
      fail(t("errors.createRow"), err);
    }
  }

  function moveRow(rowId: string, target: { beforeId?: string; afterId?: string }) {
    saveRowChange({ kind: "move", rowId, ...target }, () => moveDatabaseRowFn({ data: { rowPageId: rowId, ...target } }))
      .then(scheduleReload)
      .catch((err: unknown) => {
        fail(t("errors.moveRow"), err);
        scheduleReload();
      });
  }

  // --- views: create, rename, duplicate, layout, delete, reorder --------------------------------------
  const patchView = (id: string, patch: Partial<DatabaseDetail["views"][number]>) =>
    setDetail((d) => (d ? { ...d, views: d.views.map((v) => (v.id === id ? { ...v, ...patch } : v)) } : d));

  async function createView(layout: "table" | "board") {
    try {
      const created = await createDatabaseViewFn({ data: { databasePageId, name: layout === "table" ? t("views.defaultTable") : t("views.defaultBoard"), layout } });
      await loadDetail();
      setViewId(created.id);
    } catch (err) {
      fail(t("errors.createView"), err);
    }
  }
  async function duplicateView(id: string) {
    const source = detail?.views.find((v) => v.id === id);
    if (!source || !config) return;
    try {
      const created = await createDatabaseViewFn({
        data: { databasePageId, name: t("views.copyName", { name: source.name }), layout: source.layout, config: id === view?.id ? wire(config) : undefined, copyFromViewId: id === view?.id ? undefined : id },
      });
      await loadDetail();
      setViewId(created.id);
    } catch (err) {
      fail(t("errors.createView"), err);
    }
  }
  function updateView(id: string, patch: { name?: string; layout?: "table" | "board" }) {
    patchView(id, patch);
    updateDatabaseViewFn({ data: { viewId: id, ...patch } }).catch((err: unknown) => {
      fail(t("errors.updateView"), err);
      void loadDetail();
    });
  }
  async function removeView(id: string) {
    try {
      await deleteDatabaseViewFn({ data: { viewId: id } });
      const d = await loadDetail();
      if (viewId === id) setViewId(d?.views[0]?.id ?? null);
    } catch (err) {
      fail(t("errors.deleteView"), err);
    }
  }
  function moveView(activeId: string, overId: string) {
    if (!detail) return;
    const ids = detail.views.map((v) => v.id);
    const target = moveTarget(ids, activeId, overId);
    if (!target) return;
    setDetail((d) => {
      if (!d) return d;
      const list = d.views.filter((v) => v.id !== activeId);
      const moved = d.views.find((v) => v.id === activeId)!;
      list.splice(ids.indexOf(overId), 0, moved);
      return { ...d, views: list };
    });
    reorderDatabaseViewFn({ data: { viewId: activeId, ...target } }).catch((err: unknown) => {
      fail(t("errors.updateView"), err);
      void loadDetail();
    });
  }

  // --- properties -----------------------------------------------------------------------------------
  const [propertyDialog, setPropertyDialog] = useState<{ property: DbProperty | null; fromProperties?: boolean } | null>(null);
  const onPropertyUpdated = useCallback((property: DbProperty) => {
    setDetail((d) => (d ? { ...d, properties: d.properties.map((p) => (p.id === property.id ? property : p)) } : d));
  }, []);

  /** Closes the dialog; one opened from the Properties popover hands focus back to the toolbar button (the popover's own trigger-focus is gone with it). */
  function closePropertyDialog() {
    const back = propertyDialog?.fromProperties === true;
    setPropertyDialog(null);
    // After the dialog's own focus restore (to the unmounted popover item) has run.
    if (back) setTimeout(() => propsRef.current?.focus(), 0);
  }
  async function onPropertySaved(property: DbProperty, info: { created: boolean; cleared: number }) {
    if (info.created) setDetail((d) => (d ? { ...d, properties: [...d.properties, property] } : d));
    else onPropertyUpdated(property);
    if (info.cleared > 0) toast.show({ tone: "info", title: t("property.cleared", { count: info.cleared }) });
    const d = await loadDetail();
    // A new column is added to the shared views; keep your own version of this view in step.
    if (info.created && d && view && (localConfigs[view.id] || d.views.find((v) => v.id === view.id)?.personalConfig)) {
      const base = normalizeDatabaseViewConfig(localConfigs[view.id] ?? d.views.find((v) => v.id === view.id)?.personalConfig, d.properties.map((p) => ({ id: p.id, type: p.type })));
      if (!base.visibleProperties.includes(property.id)) changeConfig({ ...base, visibleProperties: [...base.visibleProperties, property.id] });
    }
    scheduleReload();
  }
  function onPropertyDeleted() {
    void loadDetail();
    scheduleReload();
  }

  // --- toolbar state --------------------------------------------------------------------------------
  const [filterOpen, setFilterOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [propsOpen, setPropsOpen] = useState(false);
  const [groupOpen, setGroupOpen] = useState(false);
  const filterRef = useRef<HTMLButtonElement>(null);
  const sortRef = useRef<HTMLButtonElement>(null);
  const propsRef = useRef<HTMLButtonElement>(null);
  const groupRef = useRef<HTMLButtonElement>(null);

  if (loadError && !detail) {
    return (
      <EmptyState
        title={t("errors.noAccess")}
        description={embedded ? undefined : loadError}
        action={
          <Button variant="outline" onClick={() => void loadDetail()}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  }
  if (!detail || !view || !config) return <SkeletonRows rows={5} className="py-2" />;

  const isBoard = view.layout === "board";
  const groupable = properties.filter((p) => p.type === "select" || p.type === "person");
  const groupBy = groupable.find((p) => p.id === config.groupByPropertyId) ?? groupable.find((p) => p.type === "select") ?? groupable[0] ?? null;
  const activeFilters = countActiveConditions(config.filter);
  const filtered = activeFilters > 0 || debouncedSearch !== "";
  const manualOrder = canEdit && config.sorts.length === 0;
  const clearFilters = () => {
    setSearch("");
    changeConfig({ ...config, filter: { ...config.filter, children: [] } });
  };

  const toolbarButton = (active: boolean) =>
    cn("gap-1.5", active && "bg-accent-soft text-accent-text hover:bg-accent-soft hover:text-accent-text");

  return (
    <DatabaseProvider
      databasePageId={databasePageId}
      properties={properties}
      canEdit={canEdit}
      people={rowsState.people}
      onSaved={scheduleReload}
      onPropertyUpdated={onPropertyUpdated}
    >
      <div className={cn("flex min-w-0 flex-col", embedded ? "gap-2" : "gap-3")} data-database-view>
        {embedded && (
          <div className="flex items-center gap-2">
            <Link to="/docs/$pageId" params={{ pageId: databasePageId }} className="inline-flex min-w-0 items-center gap-1.5 text-[14px] font-semibold hover:underline">
              {detail.page.icon ? <span>{detail.page.icon}</span> : null}
              <span className="truncate">{detail.page.title || t("untitled")}</span>
              <ExternalLink size={12} strokeWidth={2} className="flex-none text-text-3" aria-label={t("embedded.open")} />
            </Link>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border pb-2">
          <ViewTabs
            views={detail.views}
            activeId={view.id}
            canManage={canEdit && !embedded}
            onSelect={setViewId}
            onCreate={(l) => void createView(l)}
            onRename={(id, name) => updateView(id, { name })}
            onDuplicate={(id) => void duplicateView(id)}
            onLayout={(id, layout) => updateView(id, { layout })}
            onDelete={(id) => void removeView(id)}
            onMove={moveView}
          />
          <div className="flex flex-wrap items-center gap-1">
            <Button ref={filterRef} variant="ghost" size="sm" className={toolbarButton(activeFilters > 0)} aria-haspopup="dialog" aria-expanded={filterOpen} onClick={() => setFilterOpen((v) => !v)}>
              <ListFilter size={14} strokeWidth={1.75} />
              {t("toolbar.filter")}
              {activeFilters > 0 && <span className="rounded-full bg-accent px-1.5 text-[11px] font-semibold tabular-nums text-on-fill">{activeFilters}</span>}
            </Button>
            <Button ref={sortRef} variant="ghost" size="sm" className={toolbarButton(config.sorts.length > 0)} aria-haspopup="dialog" aria-expanded={sortOpen} onClick={() => setSortOpen((v) => !v)}>
              <ArrowUpDown size={14} strokeWidth={1.75} />
              {t("toolbar.sort")}
              {config.sorts.length > 0 && <span className="rounded-full bg-accent px-1.5 text-[11px] font-semibold tabular-nums text-on-fill">{config.sorts.length}</span>}
            </Button>
            {isBoard && (
              <Button ref={groupRef} variant="ghost" size="sm" className="gap-1.5" aria-haspopup="dialog" aria-expanded={groupOpen} onClick={() => setGroupOpen((v) => !v)}>
                <Columns3 size={14} strokeWidth={1.75} />
                {t("toolbar.group")}
                {groupBy && <span className="max-w-[100px] truncate text-text-3">{groupBy.name}</span>}
              </Button>
            )}
            <Button ref={propsRef} variant="ghost" size="sm" className="gap-1.5" aria-haspopup="dialog" aria-expanded={propsOpen} onClick={() => setPropsOpen((v) => !v)}>
              <SlidersHorizontal size={14} strokeWidth={1.75} />
              {t("toolbar.properties")}
            </Button>
            <SearchField
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onClear={() => setSearch("")}
              clearLabel={t("toolbar.clearSearch")}
              placeholder={t("toolbar.search")}
              aria-label={t("toolbar.search")}
              wrapperClassName="h-7 w-[170px]"
            />
            {canEdit && (
              <Button variant="primary" size="sm" onClick={() => void createRow()}>
                <Plus size={14} strokeWidth={2} />
                {t("toolbar.new")}
              </Button>
            )}
          </div>
        </div>

        <ToolbarPopover open={filterOpen} onClose={() => setFilterOpen(false)} anchorRef={filterRef} width={760} ariaLabel={t("toolbar.filter")}>
          <FilterEditor filter={config.filter} columns={columns} byId={byId} onChange={(filter) => changeConfig({ ...config, filter })} />
        </ToolbarPopover>
        <ToolbarPopover open={sortOpen} onClose={() => setSortOpen(false)} anchorRef={sortRef} width={440} ariaLabel={t("toolbar.sort")}>
          <SortEditor sorts={config.sorts} columns={columns} byId={byId} onChange={(sorts) => changeConfig({ ...config, sorts })} />
        </ToolbarPopover>
        <ToolbarPopover open={propsOpen} onClose={() => setPropsOpen(false)} anchorRef={propsRef} width={340} ariaLabel={t("toolbar.properties")}>
          <PropertiesMenu
            config={config}
            byId={byId}
            columns={columns}
            canEdit={canEdit}
            onConfig={changeConfig}
            onAdd={() => {
              setPropsOpen(false);
              setPropertyDialog({ property: null, fromProperties: true });
            }}
            onEdit={(c: ColumnInfo) => {
              setPropsOpen(false);
              setPropertyDialog({ property: c.property, fromProperties: true });
            }}
          />
        </ToolbarPopover>
        {isBoard && (
          <ToolbarPopover open={groupOpen} onClose={() => setGroupOpen(false)} anchorRef={groupRef} width={300} ariaLabel={t("toolbar.group")}>
            <div className="flex flex-col gap-3 p-3">
              {groupable.length === 0 ? (
                <p className="text-[13px] text-text-3">{t("board.noGroupByHint")}</p>
              ) : (
                <>
                  <label className="flex flex-col gap-1 text-[12.5px] font-medium text-text-2">
                    {t("board.groupBy")}
                    <SinglePick
                      options={groupable.map((p) => ({ value: p.id, label: p.name }))}
                      value={groupBy?.id ?? null}
                      onSelect={(id) => changeConfig({ ...config, groupByPropertyId: id })}
                      ariaLabel={t("board.groupBy")}
                      width={260}
                    >
                      {groupBy?.name ?? t("board.choose")}
                    </SinglePick>
                  </label>
                  <Switch checked={config.hideEmptyGroups === true} onChange={(on) => changeConfig({ ...config, hideEmptyGroups: on })} label={t("board.hideEmpty")} />
                </>
              )}
            </div>
          </ToolbarPopover>
        )}

        {activeFilters > 0 && (
          <FilterChips config={config} byId={byId} onOpen={() => setFilterOpen(true)} onChange={changeConfig} />
        )}

        {differsFromShared && (
          <div role="status" className="flex flex-wrap items-center gap-2 rounded-[8px] bg-accent-soft px-3 py-1.5 text-[13px] text-accent-text">
            <span className="mr-auto">{t("personal.onlyYou")}</span>
            {canEdit && (
              <Button variant="subtle" size="xs" onClick={() => void saveForEveryone()}>
                {t("personal.saveForEveryone")}
              </Button>
            )}
            <Button variant="subtle" size="xs" onClick={() => void resetPersonal()}>
              {t("personal.reset")}
            </Button>
          </div>
        )}

        {isBoard ? (
          <BoardLayout
            rows={shown.rows}
            total={shown.total}
            hasMore={rowsState.hasMore}
            loading={loading}
            loadingMore={loadingMore}
            config={config}
            byId={byId}
            groupBy={groupBy}
            filtered={filtered}
            manualOrder={manualOrder}
            renameRowId={renameRowId}
            onNew={(key) => {
              const type = groupBy?.type === "person" ? "person" : "select";
              void createRow(groupBy ? { [groupBy.id]: columnRowValue(type, key) } : {});
            }}
            onLoadMore={() => void loadRows("more")}
            onMoveWithin={moveRow}
            onMoveAcross={(rowId, fromKey, toKey, overRowId) => {
              if (!groupBy) return;
              const type = groupBy.type === "person" ? "person" : "select";
              const row = shown.rows.find((r) => r.pageId === rowId);
              if (!row) return;
              setValues(rowId, { [groupBy.id]: moveBetweenColumns(row, groupBy.id, type, fromKey, toKey) });
              if (manualOrder && overRowId) moveRow(rowId, { beforeId: overRowId });
            }}
            onClearFilters={clearFilters}
          />
        ) : (
          <TableLayout
            rows={shown.rows}
            total={shown.total}
            hasMore={rowsState.hasMore}
            loading={loading}
            loadingMore={loadingMore}
            config={config}
            byId={byId}
            filtered={filtered}
            manualOrder={manualOrder}
            embedded={embedded}
            renameRowId={renameRowId}
            onConfig={changeConfig}
            onNew={() => void createRow()}
            onLoadMore={() => void loadRows("more")}
            onMoveRow={moveRow}
            onEditProperty={(c) => setPropertyDialog({ property: c.property })}
            onClearFilters={clearFilters}
          />
        )}
      </div>

      {propertyDialog && (
        <PropertyDialog
          open
          onClose={closePropertyDialog}
          databasePageId={databasePageId}
          property={propertyDialog.property}
          onSaved={(p, info) => void onPropertySaved(p, info)}
          onDeleted={onPropertyDeleted}
        />
      )}
    </DatabaseProvider>
  );
}

const NO_PROPERTIES: DbProperty[] = [];

/** One chip per active top-level rule (a group counts as one chip); click opens the filter editor, X removes it. */
function FilterChips({
  config,
  byId,
  onOpen,
  onChange,
}: {
  config: DatabaseViewConfig;
  byId: Map<string, ColumnInfo>;
  onOpen: () => void;
  onChange: (next: DatabaseViewConfig) => void;
}) {
  const { t } = useTranslation("database");
  const { personName } = useDatabase();
  const labelOf = (key: string, o?: Record<string, unknown>) => (t as unknown as (k: string, o?: Record<string, unknown>) => string)(key, o);
  // Index of the first chip that is shown: only chips after it get the "or" connector (a root OR makes them alternatives).
  const firstShown = config.filter.children.findIndex((c) => (isGroup(c) ? countActiveConditions(c) > 0 : byId.has(c.propertyId) && isConditionComplete(c)));
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="list" aria-label={t("filter.active")}>
      {config.filter.children.map((child, i) => {
        let text: string;
        if (isGroup(child)) {
          const n = countActiveConditions(child);
          if (n === 0) return null;
          text = t("filter.groupChip", { count: n });
        } else {
          const column = byId.get(child.propertyId);
          if (!column || !isConditionComplete(child)) return null;
          text = describeCondition(child, column, labelOf, personName);
        }
        const connector = config.filter.op === "or" && i > firstShown ? (
          <span aria-hidden className="px-0.5 text-[12px] font-medium uppercase text-text-3">
            {t("filter.or")}
          </span>
        ) : null;
        return (
          <Fragment key={i}>
            {connector}
            <span role="listitem" aria-label={connector ? `${t("filter.or")} ${text}` : undefined} className="inline-flex h-7 items-center rounded-[6px] bg-accent-soft text-[13px] text-accent-text">
              <button type="button" onClick={onOpen} className="max-w-[260px] truncate pl-2 pr-1.5 outline-none focus-visible:underline">
                {text}
              </button>
              <button
                type="button"
                aria-label={t("filter.removeRule")}
                title={t("filter.removeRule")}
                onClick={() => onChange({ ...config, filter: removeNode(config.filter, [i]) })}
                className="grid h-full w-6 place-items-center rounded-r-[6px] opacity-70 hover:opacity-100"
              >
                <X size={12} strokeWidth={2} />
              </button>
            </span>
          </Fragment>
        );
      })}
    </div>
  );
}
