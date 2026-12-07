import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Wrench } from "lucide-react";
import { Dialog } from "@kompast/ui/Dialog";
import { Badge, type BadgeTone } from "@kompast/ui/Badge";
import { EmptyState } from "@kompast/ui/EmptyState";
import { useTranslation } from "@kompast/i18n";
import { cn } from "@/lib/cn";

type DataLocale = "en" | "id" | "zh-Hant";
type Kind = "new" | "improved" | "fixed";
type Release = {
  version: string;
  date: string;
  items: { kind: Kind; text: Record<string, string> }[];
  maintenance: number;
};

const KIND_TONE: Record<Kind, BadgeTone> = { new: "green", improved: "indigo", fixed: "neutral" };

/** Parses "YYYY-MM-DD" as a local date so it doesn't shift a day in negative offsets. */
function formatDate(date: string, language: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return date;
  return new Intl.DateTimeFormat(language, { year: "numeric", month: "short", day: "numeric" }).format(
    new Date(y, m - 1, d),
  );
}

export function ReleaseNotesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation(["nav", "common"]);
  const [releases, setReleases] = useState<Release[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});

  // Loaded lazily on first open, so the JSON isn't on the sidebar's critical path.
  useEffect(() => {
    if (!open || releases || failed) return;
    let cancelled = false;
    import("@/changelog/releases.json")
      .then((m) => {
        if (!cancelled) setReleases(m.default as unknown as Release[]);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, releases, failed]);

  // Each open selects the running version (or the newest entry if it's missing).
  useEffect(() => {
    if (!open || !releases) return;
    const running = releases.find((r) => r.version === __APP_VERSION__);
    setSelected((running ?? releases[0])?.version ?? null);
  }, [open, releases]);

  const current = releases?.find((r) => r.version === selected) ?? releases?.[0];
  const locale: DataLocale = i18n.language.startsWith("zh") ? "zh-Hant" : i18n.language.startsWith("id") ? "id" : "en";

  function onRailKey(e: KeyboardEvent<HTMLElement>) {
    if (!releases || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    const index = releases.findIndex((r) => r.version === current?.version);
    const nextIndex = Math.min(releases.length - 1, Math.max(0, index + (e.key === "ArrowDown" ? 1 : -1)));
    const version = releases[nextIndex]!.version;
    setSelected(version);
    buttons.current[version]?.focus();
  }

  let body;
  if (failed || (releases && releases.length === 0)) {
    body = <EmptyState variant="plain" title={t("releaseNotesEmpty")} className="m-auto py-10" />;
  } else if (!releases || !current) {
    body = <p className="m-auto px-6 py-5 text-text-3">…</p>;
  } else {
    body = (
      <>
        <nav
          aria-label={t("releaseNotesVersions")}
          onKeyDown={onRailKey}
          className="flex w-full flex-none flex-row overflow-x-auto border-b border-border bg-surface-2 p-2 sm:w-[196px] sm:flex-col sm:overflow-y-auto sm:overflow-x-visible sm:border-b-0 sm:border-r"
        >
          {releases.map((r) => {
            const isSelected = r.version === current.version;
            const isCurrent = r.version === __APP_VERSION__;
            return (
              <button
                key={r.version}
                ref={(el) => {
                  buttons.current[r.version] = el;
                }}
                type="button"
                aria-current={isSelected ? "true" : undefined}
                onClick={() => setSelected(r.version)}
                className={cn(
                  "flex h-11 flex-none flex-col justify-center gap-0.5 rounded-[6px] px-2.5 text-left hover:bg-surface-3 sm:w-full",
                  isSelected && "bg-surface-4",
                )}
              >
                <span className="flex items-center gap-2">
                  <span className="text-[14px] font-medium tabular-nums text-text">{r.version}</span>
                  {isCurrent && <Badge tone="accent">{t("releaseNotesCurrent")}</Badge>}
                </span>
                <span className="text-[12px] text-text-3">{formatDate(r.date, i18n.language)}</span>
              </button>
            );
          })}
        </nav>

        <article className="min-w-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-[22px] font-[650] tracking-[-0.015em] text-text">
              {t("versionLabel", { version: current.version })}
            </h3>
            {current.version === __APP_VERSION__ && <Badge tone="accent">{t("releaseNotesCurrent")}</Badge>}
          </div>
          <p className="mb-4 mt-0.5 text-[12.5px] text-text-3">
            {t("releasedOn", { date: formatDate(current.date, i18n.language) })}
          </p>
          <ul>
            {current.items.map((item, i) => (
              <li key={i} className="grid grid-cols-[72px_1fr] gap-2.5 py-1.5 text-[14px] leading-[1.5]">
                <span>
                  <Badge tone={KIND_TONE[item.kind]}>{t(`changelogKind.${item.kind}`)}</Badge>
                </span>
                <span className="text-text">{item.text[locale] ?? item.text.en}</span>
              </li>
            ))}
          </ul>
          {current.maintenance > 0 && (
            <p className="mt-2 flex items-center gap-1.5 text-[12.5px] text-text-3">
              <Wrench size={13} strokeWidth={1.75} className="flex-none" />
              {t("maintenanceUpdates", { count: current.maintenance })}
            </p>
          )}
        </article>
      </>
    );
  }

  return (
    <Dialog open={open} onClose={onClose} title={t("releaseNotes")} size="lg" closeLabel={t("common:close")}>
      {/* The dialog body adds px-5 pb-4; cancel that so the rail and article sit flush. */}
      <div className="-mx-5 -mb-4 flex h-[min(520px,70vh)] flex-col sm:flex-row">{body}</div>
    </Dialog>
  );
}
