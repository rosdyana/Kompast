import { useEffect, useState } from "react";
import { createReactBlockSpec } from "@blocknote/react";
import { Check, Table2 } from "lucide-react";
import { SkeletonRows } from "@kompast/ui/EmptyState";
import { useTranslation } from "@kompast/i18n";
import { databaseViewBlockConfig } from "@/lib/blocknote-schema";
import { DatabaseView } from "@/components/database/DatabaseView";
import { getDatabaseFn, listAccessibleDatabasesFn } from "@/lib/server-fns/databases";
import { PageIcon } from "./DocsTree";
import { PagePickerDialog, type PickerSection } from "./PagePickerDialog";

/** Neutral box for a database the reader can't open (no access, deleted, or still loading). Never carries the database's title. */
function EmbedNote({ children }: { children: React.ReactNode }) {
  return (
    <div contentEditable={false} className="my-1 flex w-full items-center gap-2 rounded-[8px] border border-border bg-surface-2 px-4 py-3 text-[13.5px] text-text-3">
      <Table2 size={15} strokeWidth={1.75} className="flex-none" />
      {children}
    </div>
  );
}

/**
 * A linked view of a database inside a doc. Access is whatever getDatabaseFn says for the reader: a database they
 * can't see (or that was deleted) renders the same generic box either way, so the block never confirms it exists.
 */
export function DatabaseViewEmbed({ databasePageId, viewId }: { databasePageId: string; viewId: string }) {
  const { t } = useTranslation("docs");
  const [state, setState] = useState<{ status: "loading" } | { status: "denied" } | { status: "ok"; viewId: string | undefined }>({ status: "loading" });

  useEffect(() => {
    if (!databasePageId) {
      setState({ status: "denied" });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    getDatabaseFn({ data: { databasePageId } })
      .then((db) => {
        if (cancelled) return;
        // A view deleted since the block was inserted falls back to the database's first view.
        setState({ status: "ok", viewId: db.views.some((v) => v.id === viewId) ? viewId : db.views[0]?.id });
      })
      .catch(() => !cancelled && setState({ status: "denied" }));
    return () => {
      cancelled = true;
    };
  }, [databasePageId, viewId]);

  if (state.status === "denied") return <EmbedNote>{t("databaseBlock.noAccess")}</EmbedNote>;
  if (state.status === "loading") {
    return (
      <div contentEditable={false} aria-busy className="my-1 w-full rounded-[8px] border border-border bg-surface p-3">
        <SkeletonRows rows={3} />
      </div>
    );
  }
  return (
    <div contentEditable={false} className="kp-embed my-1 w-full rounded-[8px] border border-border bg-surface">
      <DatabaseView embedded databasePageId={databasePageId} initialViewId={state.viewId} />
    </div>
  );
}

export const databaseViewBlockSpec = createReactBlockSpec(databaseViewBlockConfig, {
  render: ({ block }) => <DatabaseViewEmbed databasePageId={block.props.databasePageId} viewId={block.props.viewId} />,
});

type DatabaseOption = { id: string; title: string; icon: string | null; space: { kind: "workspace" | "team" | "project" | "private"; name: string | null } };
type ViewOption = { id: string; name: string };

/** Step 1 pick a database, step 2 pick one of its views, then Insert. */
export function DatabaseViewPickerDialog({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (databasePageId: string, viewId: string) => void;
}) {
  const { t } = useTranslation("docs");
  const [query, setQuery] = useState("");
  const [databases, setDatabases] = useState<DatabaseOption[] | null>(null);
  const [error, setError] = useState(false);
  const [databaseId, setDatabaseId] = useState<string | null>(null);
  const [views, setViews] = useState<ViewOption[]>([]);
  const [viewId, setViewId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setDatabaseId(null);
    setViews([]);
    setViewId(null);
    setDatabases(null);
    setError(false);
  }, [open]);

  // Databases of every space the caller can open; the search runs server-side (debounced) so it also reaches past the first page of results.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      listAccessibleDatabasesFn({ data: { search: query.trim() || undefined, limit: 50 } })
        .then((list) => {
          if (cancelled) return;
          setError(false);
          setDatabases(list.map((d) => ({ id: d.id, title: d.title, icon: d.icon, space: d.space })));
        })
        .catch(() => !cancelled && setError(true));
    }, query ? 200 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  useEffect(() => {
    if (!databaseId) return;
    let cancelled = false;
    getDatabaseFn({ data: { databasePageId: databaseId } })
      .then((db) => {
        if (cancelled) return;
        const list = db.views.map((v) => ({ id: v.id, name: v.name }));
        setViews(list);
        setViewId(list[0]?.id ?? null);
      })
      .catch(() => !cancelled && setError(true));
    return () => {
      cancelled = true;
    };
  }, [databaseId]);

  const spaceLabel = (d: DatabaseOption) =>
    d.space.kind === "workspace" ? t("databaseBlock.spaceWorkspace") : d.space.kind === "private" ? t("databaseBlock.spacePrivate") : (d.space.name ?? "");
  const shown = databases ?? [];

  const sections: PickerSection[] = [
    {
      key: "databases",
      label: t("databaseBlock.databasesHeading"),
      rows: shown.map((d) => ({
        key: `db:${d.id}`,
        icon: <PageIcon icon={d.icon} size={16} type="database" />,
        title: d.title || t("untitled"),
        titleMuted: !d.title,
        subtitle: spaceLabel(d) || undefined,
        badge: d.id === databaseId ? <Check size={14} className="flex-none text-accent" /> : undefined,
      })),
      message: error
        ? { text: t("databaseBlock.loadFailed"), tone: "danger" }
        : databases === null
          ? { text: t("loadingEllipsis"), tone: "muted" }
          : databases.length === 0
            ? { text: query.trim() ? t("databaseBlock.noMatches") : t("databaseBlock.noDatabases"), tone: "muted" }
            : undefined,
    },
  ];
  if (databaseId && views.length > 0) {
    sections.push({
      key: "views",
      label: t("databaseBlock.viewsHeading"),
      rows: views.map((v) => ({
        key: `view:${v.id}`,
        icon: <Table2 size={15} strokeWidth={1.75} className="text-text-3" />,
        title: v.name || t("databaseBlock.viewFallbackName"),
        badge: v.id === viewId ? <Check size={14} className="flex-none text-accent" /> : undefined,
      })),
    });
  }

  return (
    <PagePickerDialog
      open={open}
      onClose={onClose}
      title={t("databaseBlock.pickerTitle")}
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={t("databaseBlock.searchPlaceholder")}
      sections={sections}
      selectedKey={viewId ? `view:${viewId}` : databaseId ? `db:${databaseId}` : null}
      onSelect={(key) => {
        if (key.startsWith("db:")) {
          const id = key.slice(3);
          if (id !== databaseId) {
            setDatabaseId(id);
            setViews([]);
            setViewId(null);
          }
        } else if (key.startsWith("view:")) {
          setViewId(key.slice(5));
        }
      }}
      confirmLabel={t("databaseBlock.insert")}
      confirmDisabled={!databaseId || !viewId}
      onConfirm={() => {
        if (databaseId && viewId) {
          onPick(databaseId, viewId);
          onClose();
        }
      }}
    />
  );
}
