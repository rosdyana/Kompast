import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLoaderData } from "@tanstack/react-router";
import { Building2, Lock, UsersRound } from "lucide-react";
import { useTranslation } from "@kompast/i18n";
import { listMoveTargetsFn } from "@/lib/server-fns/pages";
import { ProjectIcon } from "@/components/shell/ProjectIcon";
import { PageIcon } from "./DocsTree";
import { PagePickerDialog, type PickerSection } from "./PagePickerDialog";
import { usePageActions, type SpaceTarget } from "./usePageActions";

type MoveTarget = Awaited<ReturnType<typeof listMoveTargetsFn>>[number];

/** What the dialog needs to know about the page being moved, to mark its current location and warn about visibility changes. */
export interface MovePageSubject {
  id: string;
  parentPageId: string | null;
  projectId?: string | null;
  teamId?: string | null;
  privateOwnerId?: string | null;
  sharedWith?: string[];
}

type Selection = { kind: "space"; key: string } | { kind: "page"; id: string };

const RESULT_CAP = 100;
const spaceKeyOf = (s: { projectId?: string | null; teamId?: string | null; private?: boolean }) =>
  s.projectId ? `project:${s.projectId}` : s.teamId ? `team:${s.teamId}` : s.private ? "private" : "workspace";

/**
 * "Move to…" picker shared by the doc header menu and the sidebar rows: pick a
 * space (the page becomes a top-level page there) or another doc (it becomes a
 * sub-page, in that doc's space). Core re-checks every permission on submit.
 */
export function MovePageDialog({
  open,
  onClose,
  page,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  page: MovePageSubject;
  onChanged?: () => Promise<unknown> | void;
}) {
  const { t } = useTranslation(["docs", "nav", "common"]);
  const shell = useLoaderData({ from: "/_app" });
  const actions = usePageActions({ onChanged });
  const [query, setQuery] = useState("");
  const [targets, setTargets] = useState<MoveTarget[] | null>(null);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setQuery("");
    setSelected(null);
    setTargets(null);
    setError(false);
    listMoveTargetsFn({ data: page.id })
      .then((rows) => !cancelled && setTargets(rows))
      .catch(() => !cancelled && setError(true));
    return () => {
      cancelled = true;
    };
  }, [open, page.id]);

  const personalRoot = !!page.privateOwnerId && (page.sharedWith?.length ?? 0) === 0;
  const currentSpace: SpaceTarget = { projectId: page.projectId ?? null, teamId: page.teamId ?? null, private: personalRoot };

  // Only spaces the viewer can actually see: RLS would reject a move into
  // anything else anyway (locked teams never appear; projects are already
  // RLS-filtered in the shell).
  const spaces: { key: string; label: string; icon: ReactNode; space: SpaceTarget }[] = useMemo(
    () => [
      { key: "workspace", label: t("nav:workspaceDocs"), icon: <Building2 size={15} />, space: { projectId: null, teamId: null } },
      { key: "private", label: t("nav:privateDocs"), icon: <Lock size={15} />, space: { projectId: null, teamId: null, private: true } },
      ...shell.teams
        .filter((tm) => !tm.locked)
        .map((tm) => ({ key: `team:${tm.id}`, label: tm.name, icon: <UsersRound size={15} />, space: { projectId: null, teamId: tm.id } })),
      ...shell.projects.map((p) => ({
        key: `project:${p.id}`,
        label: p.name,
        icon: <ProjectIcon projectKey={p.key} size={15} />,
        space: { projectId: p.id, teamId: null },
      })),
    ],
    [shell.teams, shell.projects, t],
  );

  const spaceLabel = (s: { projectId: string | null; teamId: string | null; privateOwnerId: string | null; isShared?: boolean }) => {
    if (s.privateOwnerId) return s.isShared ? t("nav:sharedDocs") : t("nav:privateDocs");
    if (s.projectId) return shell.projects.find((p) => p.id === s.projectId)?.name ?? t("nav:workspaceDocs");
    if (s.teamId) return shell.teams.find((tm) => tm.id === s.teamId)?.name ?? t("nav:workspaceDocs");
    return t("nav:workspaceDocs");
  };

  const byId = useMemo(() => new Map((targets ?? []).map((p) => [p.id, p])), [targets]);
  const pathOf = (p: MoveTarget) => {
    const names: string[] = [];
    const seen = new Set([p.id]);
    let cursor = p.parentPageId ? byId.get(p.parentPageId) : undefined;
    while (cursor && !seen.has(cursor.id) && names.length < 8) {
      seen.add(cursor.id);
      names.unshift(cursor.title || t("untitled"));
      cursor = cursor.parentPageId ? byId.get(cursor.parentPageId) : undefined;
    }
    return [spaceLabel(p), ...names].join(" › ");
  };

  const needle = query.trim().toLowerCase();
  const shownSpaces = spaces.filter((s) => !needle || s.label.toLowerCase().includes(needle));
  const matchingDocs = (targets ?? []).filter((p) => !needle || (p.title || t("untitled")).toLowerCase().includes(needle));
  const shownDocs = matchingDocs.slice(0, RESULT_CAP);

  const isCurrentSpace = (key: string) => !page.parentPageId && key === spaceKeyOf(currentSpace);
  const isCurrentDoc = (id: string) => page.parentPageId === id;

  // The destination's space differs from where the page is now -> who can see it changes.
  const spaceChanges = (() => {
    if (!selected) return false;
    if (selected.kind === "space") return selected.key !== spaceKeyOf(currentSpace);
    const target = byId.get(selected.id);
    if (!target) return false;
    return (
      (target.projectId ?? null) !== (page.projectId ?? null) ||
      (target.teamId ?? null) !== (page.teamId ?? null) ||
      !!target.privateOwnerId !== !!page.privateOwnerId ||
      (!!target.privateOwnerId && target.isShared !== (page.sharedWith?.length ?? 0) > 0)
    );
  })();

  async function confirm() {
    if (!selected || busy) return;
    setBusy(true);
    let ok = false;
    if (selected.kind === "space") {
      const dest = spaces.find((s) => s.key === selected.key);
      if (dest) ok = await actions.moveToSpace(page.id, dest.space, dest.label);
    } else {
      const dest = byId.get(selected.id);
      if (dest) ok = await actions.moveUnderPage(page.id, dest.id, dest.title || t("untitled"));
    }
    setBusy(false);
    if (ok) onClose();
  }

  const currentBadge = <span className="flex-none text-[12px] text-text-3">{t("pageDetail.moveCurrent")}</span>;

  const sections: PickerSection[] = [];
  if (shownSpaces.length > 0) {
    sections.push({
      key: "spaces",
      label: t("pageDetail.moveSpaces"),
      rows: shownSpaces.map((s) => {
        const current = isCurrentSpace(s.key);
        return { key: `space:${s.key}`, icon: s.icon, compactIcon: true, title: s.label, disabled: current, badge: current ? currentBadge : undefined };
      }),
    });
  }
  sections.push({
    key: "pages",
    label: t("pageDetail.movePages"),
    rows: shownDocs.map((p) => {
      const current = isCurrentDoc(p.id);
      return {
        key: `page:${p.id}`,
        icon: <PageIcon icon={p.icon} size={16} />,
        title: p.title || t("untitled"),
        titleMuted: !p.title,
        subtitle: pathOf(p),
        disabled: current,
        badge: current ? currentBadge : undefined,
      };
    }),
    message: error
      ? { text: t("pageDetail.moveLoadFailed"), tone: "danger" }
      : targets === null
        ? { text: t("common:loading"), tone: "muted" }
        : shownDocs.length === 0
          ? { text: t("pageDetail.moveNoResults"), tone: "muted" }
          : undefined,
  });

  const selectedKey = selected ? (selected.kind === "space" ? `space:${selected.key}` : `page:${selected.id}`) : null;

  return (
    <PagePickerDialog
      open={open}
      onClose={onClose}
      title={t("pageDetail.moveDialogTitle")}
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={t("pageDetail.moveSearchPlaceholder")}
      sections={sections}
      selectedKey={selectedKey}
      onSelect={(key) => setSelected(key.startsWith("space:") ? { kind: "space", key: key.slice(6) } : { kind: "page", id: key.slice(5) })}
      footerNote={spaceChanges ? t("pageDetail.moveSpaceChangeNote") : null}
      confirmLabel={t("pageDetail.moveConfirm")}
      confirmDisabled={!selected || busy}
      onConfirm={confirm}
    />
  );
}
