import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  FileDown,
  FileText,
  Home,
  Inbox,
  KanbanSquare,
  KeyRound,
  Languages,
  Lock,
  LogOut,
  Map as MapIcon,
  Moon,
  Plus,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Star,
  Sun,
  Table2,
  Trash2,
  Users,
  Zap,
} from "lucide-react";
import { Kbd } from "@kompast/ui/Kbd";
import { Popover } from "@kompast/ui/Popover";
import { MenuItem, MenuList, MenuSeparator, MenuLabel } from "@kompast/ui/Menu";
import { useSidebarCollapsed } from "@kompast/ui/SidebarShell";
import { useTheme } from "@kompast/ui/theme";
import { useTranslation, SUPPORTED_LOCALES, LOCALE_LABELS, type SupportedLocale } from "@kompast/i18n";
import { useToast } from "@kompast/ui/Toast";
import { authClient } from "@/lib/auth-client";
import { assignProjectToTeamFn } from "@/lib/server-fns/projects";
import { setLocaleFn } from "@/lib/server-fns/locale";
import { cn } from "@/lib/cn";
import { DocsDndProvider, useSpaceDrop } from "@/components/docs/DocsDnd";
import type { SpaceDest } from "@/components/docs/tree-drop";
import { useOptimisticPages } from "@/components/docs/optimistic-pages";
import { DocsTree, PageIcon, type DocsTreePage } from "@/components/docs/DocsTree";
import { CompassMark, ProjectIcon } from "./ProjectIcon";
import { useWorkbench } from "./WorkbenchContext";
import { ReleaseNotesDialog } from "./ReleaseNotesDialog";

export interface SidebarShellData {
  user: { id: string; name: string };
  organization: { name: string } | null;
  memberCount: number;
  projects: { id: string; key: string; name: string; teamId: string | null }[];
  teams: { id: string; name: string; myRole: string | null; locked: boolean; adminNames: string[] }[];
  isAdmin: boolean;
  isSuperAdmin: boolean;
  pages: DocsTreePage[];
  /** When `pages` was requested (optimistic-pages.ts). */
  loadSeq: number;
  favoriteIds: string[];
}

const row =
  "group/row flex h-[30px] w-full items-center gap-2 rounded-[6px] px-2 text-left text-[14px] text-text-2 outline-none transition-colors hover:bg-surface-3 hover:text-text";
const rowActive = "[&.active]:bg-surface-4 [&.active]:font-medium [&.active]:text-text";

function NavLink({ to, icon, children, hint }: { to: "/" | "/ask" | "/docs/trash" | "/settings" | "/tokens"; icon: ReactNode; children: ReactNode; hint?: ReactNode }) {
  const { setMobileOpen } = useSidebarCollapsed();
  return (
    <Link to={to} activeOptions={{ exact: to === "/" }} onClick={() => setMobileOpen(false)} className={cn(row, rowActive)}>
      <span className="grid w-[18px] flex-none place-items-center text-text-3">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint}
    </Link>
  );
}

function FooterIconLink({ to, label, icon }: { to: "/docs/trash" | "/settings"; label: string; icon: ReactNode }) {
  const { setMobileOpen } = useSidebarCollapsed();
  return (
    <Link
      to={to}
      aria-label={label}
      title={label}
      onClick={() => setMobileOpen(false)}
      activeProps={{ className: "bg-surface-4 text-text" }}
      className="grid h-7 w-7 place-items-center rounded-[6px] text-text-3 hover:bg-surface-3 hover:text-text"
    >
      {icon}
    </Link>
  );
}

const LAST_SEEN_VERSION_KEY = "kompast:lastSeenVersion";

/**
 * Bottom row: the version opens the release notes (with an unread dot after an
 * upgrade), then Trash and, for admins, Settings.
 */
function SidebarFooter({ isAdmin }: { isAdmin: boolean }) {
  const { t } = useTranslation("nav");
  const [unseen, setUnseen] = useState(false);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);

  // Read after mount: localStorage doesn't exist during SSR, so the dot is client-only.
  useEffect(() => {
    try {
      setUnseen(localStorage.getItem(LAST_SEEN_VERSION_KEY) !== __APP_VERSION__);
    } catch {
      // Storage blocked: no dot.
    }
  }, []);

  function openReleaseNotes() {
    setReleaseNotesOpen(true);
    setUnseen(false);
    try {
      localStorage.setItem(LAST_SEEN_VERSION_KEY, __APP_VERSION__);
    } catch {
      // Storage blocked: the dot may show again next visit.
    }
  }

  return (
    <div className="flex h-11 flex-none items-center gap-0.5 border-t border-border px-2">
      <button
        type="button"
        onClick={openReleaseNotes}
        aria-label={t("releaseNotesOpen", { version: __APP_VERSION__ })}
        title={t("releaseNotes")}
        className="mr-auto inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[12.5px] tabular-nums text-text-2 hover:bg-surface-3 hover:text-text"
      >
        {unseen && <span className="h-[7px] w-[7px] flex-none rounded-full bg-accent" />}
        v{__APP_VERSION__}
        {unseen && <span className="sr-only">{t("newReleaseDot")}</span>}
      </button>
      <FooterIconLink to="/docs/trash" label={t("trash")} icon={<Trash2 size={16} strokeWidth={1.75} />} />
      {isAdmin && <FooterIconLink to="/settings" label={t("settings")} icon={<Settings size={16} strokeWidth={1.75} />} />}
      <ReleaseNotesDialog open={releaseNotesOpen} onClose={() => setReleaseNotesOpen(false)} />
    </div>
  );
}

function SectionHeader({ label, children, drop }: { label: string; children?: ReactNode; drop?: SpaceDest }) {
  const target = useSpaceDrop(drop ?? null);
  return (
    <div ref={target.setNodeRef} className={cn("group/section flex h-7 items-center gap-1 pl-2 pr-1 pt-2", target.className)}>
      <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-text-3">{label}</span>
      <div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/section:opacity-100">{children}</div>
    </div>
  );
}

/** A quieter, smaller SectionHeader for the Projects/Docs groups inside a team. */
function SubgroupHeader({ label, children, drop }: { label: string; children?: ReactNode; drop?: SpaceDest }) {
  const target = useSpaceDrop(drop ?? null);
  return (
    <div ref={target.setNodeRef} className={cn("group/section flex h-6 items-center gap-1 pl-2 pr-1 pt-1", target.className)}>
      <span className="min-w-0 flex-1 truncate text-[11px] font-medium uppercase tracking-[0.04em] text-text-3">{label}</span>
      <div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/section:opacity-100">{children}</div>
    </div>
  );
}

function HoverAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="grid h-[22px] w-[22px] flex-none place-items-center rounded-[4px] text-text-3 hover:bg-surface-4 hover:text-text"
    >
      {children}
    </button>
  );
}

type ProjectView = "backlog" | "board" | "table" | "roadmap" | "docs" | "automation";
const PROJECT_VIEWS: { key: ProjectView; icon: typeof Inbox }[] = [
  { key: "backlog", icon: Inbox },
  { key: "board", icon: KanbanSquare },
  { key: "table", icon: Table2 },
  { key: "roadmap", icon: MapIcon },
  { key: "docs", icon: FileText },
  { key: "automation", icon: Zap },
];

/** Super admin's "Assign to team" for a legacy Unassigned project — the only way it becomes visible to anyone else. */
function AssignToTeamAction({ project, teams }: { project: SidebarShellData["projects"][number]; teams: SidebarShellData["teams"] }) {
  const { t } = useTranslation(["nav", "common"]);
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);

  async function assign(team: SidebarShellData["teams"][number]) {
    setOpen(false);
    try {
      await assignProjectToTeamFn({ data: { projectId: project.id, teamId: team.id } });
      toast.show({ title: t("assignedToTeam", { team: team.name }) });
      await router.invalidate();
    } catch (err) {
      toast.show({ tone: "error", title: t("common:somethingWentWrong"), description: err instanceof Error ? err.message : undefined });
    }
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen(!open)}
        aria-label={t("assignToTeam")}
        title={t("assignToTeam")}
        aria-haspopup="menu"
        aria-expanded={open}
        className="grid h-[22px] w-[22px] flex-none place-items-center rounded-[4px] text-text-3 opacity-0 transition-opacity hover:bg-surface-4 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
      >
        <Users size={13} strokeWidth={1.75} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} width={220} role="menu">
        <MenuList>
          <MenuLabel>{t("assignToTeam")}</MenuLabel>
          {teams.map((team) => (
            <MenuItem key={team.id} onClick={() => assign(team)}>
              {team.name}
            </MenuItem>
          ))}
        </MenuList>
      </Popover>
    </>
  );
}

function ProjectNode({
  project,
  teamParam,
  assignTeams,
}: {
  project: SidebarShellData["projects"][number];
  teamParam: string;
  /** Set only for Unassigned projects (super admin): enables the assign action. */
  assignTeams?: SidebarShellData["teams"];
}) {
  const { t } = useTranslation("nav");
  const { setMobileOpen } = useSidebarCollapsed();
  const location = useRouterState({ select: (s) => s.location });
  const base = `/projects/${teamParam}/${project.key}`;
  const isHere = location.pathname === base || location.pathname.startsWith(`/issues/${teamParam}/${project.key}/`);
  const [openOverride, setOpenOverride] = useState<boolean | null>(null);
  const open = openOverride ?? isHere;
  const currentTab = (location.search as { tab?: string }).tab ?? "backlog";

  return (
    <div>
      <div className={cn(row, "pl-1 pr-1", isHere && !open && "bg-surface-4 font-medium text-text")}>
        <button
          type="button"
          onClick={() => setOpenOverride(!open)}
          aria-label={project.name}
          aria-expanded={open}
          className="relative grid h-[22px] w-[22px] flex-none place-items-center rounded-[4px] hover:bg-surface-4"
        >
          <span className="transition-opacity group-hover/row:opacity-0">
            <ProjectIcon projectKey={project.key} size={18} />
          </span>
          <ChevronRight size={14} strokeWidth={2} className={cn("absolute opacity-0 transition group-hover/row:opacity-100", open && "rotate-90")} />
        </button>
        <Link
          to="/projects/$teamId/$projectKey"
          params={{ teamId: teamParam, projectKey: project.key }}
          search={{ tab: "backlog" }}
          onClick={() => {
            setOpenOverride(true);
            setMobileOpen(false);
          }}
          className="flex h-full min-w-0 flex-1 items-center truncate pl-1"
        >
          <span className="truncate">{project.name}</span>
        </Link>
        {assignTeams && assignTeams.length > 0 && <AssignToTeamAction project={project} teams={assignTeams} />}
      </div>
      {open && (
        <div className="flex flex-col gap-px pb-1">
          {PROJECT_VIEWS.map(({ key, icon: Icon }) => {
            const active = location.pathname === base && currentTab === key;
            return (
              <Link
                key={key}
                to="/projects/$teamId/$projectKey"
                params={{ teamId: teamParam, projectKey: project.key }}
                search={{ tab: key }}
                onClick={() => setMobileOpen(false)}
                className={cn(row, "h-[28px] pl-[34px] text-[13.5px]", active && "bg-surface-4 font-medium text-text")}
              >
                <Icon size={15} strokeWidth={1.75} className="flex-none text-text-3" />
                <span className="truncate">{t(`views.${key}`)}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * A team the viewer isn't in (D4 in the team-visibility spec): name only,
 * not expandable, with who to ask. Its content is hidden by RLS regardless —
 * this row is purely a pointer.
 */
function LockedTeamRow({ team }: { team: SidebarShellData["teams"][number] }) {
  const { t } = useTranslation("nav");
  const hint = team.adminNames.length > 0 ? t("lockedTeamHint", { names: team.adminNames.join(", ") }) : t("lockedTeamNoAdmin");
  return (
    <div title={hint} aria-label={`${team.name}. ${hint}`} className="flex h-7 items-center gap-1 rounded-[6px] pl-1 pr-2 text-[12.5px] font-medium text-text-3">
      <Lock size={12} strokeWidth={2} className="mx-px flex-none" />
      <span className="truncate">{team.name}</span>
    </div>
  );
}

function TeamGroup({
  team,
  projects,
  pages,
  canCreateProject,
  canManageTeam,
  assignTeams,
}: {
  team: { id: string; name: string };
  projects: SidebarShellData["projects"];
  /** This team's own team-space docs; undefined for the Unassigned pseudo-team, which has no space. */
  pages?: DocsTreePage[];
  canCreateProject: boolean;
  canManageTeam: boolean;
  assignTeams?: SidebarShellData["teams"];
}) {
  const { t } = useTranslation("nav");
  const { t: tDocs } = useTranslation("docs");
  const router = useRouter();
  const { createPage, createDatabase, openNotionImport } = useWorkbench();
  const [open, setOpen] = useState(true);
  const isUnassigned = team.id === "__unassigned";
  // Bulk Notion import into a team space is team-admin only (core
  // requirePageImportTarget) — the same people canManageTeam already covers.
  const canImport = canManageTeam;
  const teamDrop: SpaceDest | undefined = pages ? { projectId: null, teamId: team.id } : undefined;
  // The empty-state button is a second target for the same space; only one of the two is ever mounted.
  const teamEmptyDrop = useSpaceDrop(pages && pages.length === 0 ? teamDrop! : null, "empty");

  return (
    <div>
      <div className="group/team flex h-7 items-center gap-1 rounded-[6px] pl-1 pr-1 hover:bg-surface-3">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-[12.5px] font-medium text-text-3 hover:text-text-2"
        >
          <ChevronDown size={13} strokeWidth={2} className={cn("flex-none transition-transform", !open && "-rotate-90")} />
          <span className="truncate">{team.name}</span>
        </button>
        <div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/team:opacity-100">
          {canManageTeam && (
            <HoverAction label={t("manageTeam")} onClick={() => router.navigate({ to: "/teams/$teamId", params: { teamId: team.id } })}>
              <Settings size={13} strokeWidth={1.75} />
            </HoverAction>
          )}
        </div>
      </div>
      {open && (
        <div className="flex flex-col gap-px pl-3">
          {/* Projects and team docs as two labelled groups, so docs don't read as children of the last project. */}
          <SubgroupHeader label={t("teamProjects")}>
            {canCreateProject && (
              <HoverAction
                label={t("newProject")}
                onClick={() => router.navigate({ to: "/projects/new", search: { teamId: isUnassigned ? undefined : team.id } })}
              >
                <Plus size={14} strokeWidth={2} />
              </HoverAction>
            )}
          </SubgroupHeader>
          {projects.length === 0 && <p className="py-1 pl-2 text-[13px] text-text-3">{t("noProjectsInTeam")}</p>}
          {projects.map((p) => (
            <ProjectNode key={p.id} project={p} teamParam={isUnassigned ? "none" : team.id} assignTeams={assignTeams} />
          ))}
          {pages && (
            <>
              <SubgroupHeader label={t("teamDocs")} drop={teamDrop}>
                {canImport && (
                  <HoverAction label={t("importToTeam")} onClick={() => openNotionImport({ team: team.id })}>
                    <FileDown size={13} strokeWidth={1.75} />
                  </HoverAction>
                )}
                <HoverAction label={tDocs("newDatabase")} onClick={() => createDatabase({ teamId: team.id })}>
                  <Table2 size={13} strokeWidth={1.75} />
                </HoverAction>
                <HoverAction label={t("newTeamDoc")} onClick={() => createPage({ teamId: team.id })}>
                  <Plus size={14} strokeWidth={2} />
                </HoverAction>
              </SubgroupHeader>
              {pages.length > 0 ? (
                <DocsTree pages={pages} onAddChild={(parentPageId) => createPage({ parentPageId })} />
              ) : (
                <button
                  ref={teamEmptyDrop.setNodeRef}
                  type="button"
                  onClick={() => createPage({ teamId: team.id })}
                  className={cn(row, "text-text-3", teamEmptyDrop.className)}
                >
                  <FileText size={14} strokeWidth={1.75} className="w-[18px] flex-none" />
                  <span className="truncate">{t("newTeamDoc")}</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function WorkspaceMenu({ shell }: { shell: SidebarShellData }) {
  const { t, i18n } = useTranslation(["nav", "common"]);
  const router = useRouter();
  const { theme, toggleTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const langRef = useRef<HTMLButtonElement>(null);
  // The language submenu is its own portaled Popover, so a pointerdown in it
  // is "outside" the workspace menu — without this ref in ignoreRefs the
  // workspace menu closes on pointerdown, unmounting the submenu before the
  // click lands and the locale change never fires.
  const langMenuRef = useRef<HTMLDivElement>(null);
  const { setCollapsed } = useSidebarCollapsed();
  const workspaceName = shell.organization?.name ?? t("workspaceFallback");

  async function signOut() {
    await authClient.signOut();
    await router.navigate({ to: "/login" });
  }

  async function selectLocale(locale: SupportedLocale) {
    setLangOpen(false);
    setOpen(false);
    await setLocaleFn({ data: { locale } });
    await router.invalidate();
  }

  return (
    <div className="flex h-12 flex-none items-center gap-1 px-2">
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("workspaceMenu")}
        className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[6px] px-1.5 text-left hover:bg-surface-3"
      >
        <CompassMark size={22} />
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-text">{workspaceName}</span>
        <ChevronDown size={14} strokeWidth={2} className="flex-none text-text-3" />
      </button>
      <button
        type="button"
        onClick={() => setCollapsed(true)}
        aria-label={t("collapseSidebar")}
        title={`${t("collapseSidebar")} (⌘\\)`}
        className="hidden h-7 w-7 flex-none place-items-center rounded-[6px] text-text-3 opacity-0 transition-opacity hover:bg-surface-3 hover:text-text focus-visible:opacity-100 group-hover/sidebar:opacity-100 md:grid"
      >
        <ChevronsLeft size={17} strokeWidth={1.75} />
      </button>

      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} width={280} role="menu" ignoreRefs={[langRef, langMenuRef]}>
        <div className="flex items-center gap-2.5 border-b border-border px-3 py-3">
          <CompassMark size={32} />
          <div className="min-w-0">
            <p className="truncate text-[14px] font-semibold">{workspaceName}</p>
            <p className="text-[12.5px] text-text-3">{t("memberCount", { count: shell.memberCount })}</p>
          </div>
        </div>
        <MenuList>
          {shell.isAdmin && (
            <MenuItem icon={<Settings size={15} />} onClick={() => { setOpen(false); router.navigate({ to: "/settings" }); }}>
              {t("settings")}
            </MenuItem>
          )}
          {shell.isAdmin && (
            <MenuItem icon={<Users size={15} />} onClick={() => { setOpen(false); router.navigate({ to: "/settings", search: { tab: "members" } }); }}>
              {t("members")}
            </MenuItem>
          )}
          <MenuItem icon={<KeyRound size={15} />} onClick={() => { setOpen(false); router.navigate({ to: "/tokens" }); }}>
            {t("apiToken")}
          </MenuItem>
          <MenuItem icon={<BookOpen size={15} />} onClick={() => { setOpen(false); window.open("/api/docs", "_blank", "noreferrer"); }}>
            {t("apiDocs")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={theme === "dark" ? <Sun size={15} /> : <Moon size={15} />} onClick={toggleTheme} hint={theme === "dark" ? t("themeDark") : t("themeLight")}>
            {theme === "dark" ? t("themeToLight") : t("themeToDark")}
          </MenuItem>
          <MenuItem ref={langRef} icon={<Languages size={15} />} onClick={() => setLangOpen(!langOpen)} hint={LOCALE_LABELS[i18n.language as SupportedLocale]}>
            {t("language")}
          </MenuItem>
          <MenuSeparator />
          <MenuLabel>{shell.user.name}</MenuLabel>
          <MenuItem icon={<LogOut size={15} />} onClick={signOut}>
            {t("logOut")}
          </MenuItem>
        </MenuList>
      </Popover>
      <Popover open={open && langOpen} onClose={() => setLangOpen(false)} anchorRef={langRef} placement="right-start" width={200} role="menu">
        <div ref={langMenuRef}>
          <MenuList>
            {SUPPORTED_LOCALES.map((locale) => (
              <MenuItem key={locale} onClick={() => selectLocale(locale)} selected={locale === i18n.language}>
                {LOCALE_LABELS[locale]}
              </MenuItem>
            ))}
          </MenuList>
        </div>
      </Popover>
    </div>
  );
}

/** Empty Private section: "new private page", and the drop target for moving a doc into Private. */
function PrivateEmptyButton() {
  const { t } = useTranslation("nav");
  const { createPage } = useWorkbench();
  const drop = useSpaceDrop({ projectId: null, teamId: null, private: true }, "empty");
  return (
    <button
      ref={drop.setNodeRef}
      type="button"
      onClick={() => createPage({ private: true })}
      className={cn(row, "text-text-3", drop.className)}
      title={t("privateDocsHint")}
    >
      <Lock size={14} strokeWidth={1.75} className="w-[18px] flex-none" />
      <span className="truncate">{t("newPrivatePage")}</span>
    </button>
  );
}

export function AppSidebar({ shell: loaded }: { shell: SidebarShellData }) {
  const shell = { ...loaded, pages: useOptimisticPages(loaded.pages, loaded.loadSeq, null) };
  const { t } = useTranslation("nav");
  const { t: tDocs } = useTranslation("docs");
  const { openPalette, openCreateIssue, createPage, createDatabase, openNotionImport } = useWorkbench();
  const { setMobileOpen } = useSidebarCollapsed();
  const favorites = shell.pages.filter((p) => shell.favoriteIds.includes(p.id));
  // shell.pages is every visible non-project page; team-space ones go under
  // their team. Personal pages: my unshared ones under Private, shared trees
  // I own or was invited into under Shared. RLS also hands the super admin
  // departed members' private pages; those live in Settings, not here.
  const workspacePages = shell.pages.filter((p) => !p.teamId && !p.privateOwnerId);
  const isShared = (p: DocsTreePage) => (p.sharedWith?.length ?? 0) > 0;
  const privatePages = shell.pages.filter((p) => p.privateOwnerId === shell.user.id && !isShared(p));
  const sharedPages = shell.pages.filter((p) => isShared(p) && (p.privateOwnerId === shell.user.id || p.sharedWith!.includes(shell.user.id)));
  const openTeams = shell.teams.filter((team) => !team.locked);
  const lockedTeams = shell.teams.filter((team) => team.locked);

  const teamGroups = [
    ...openTeams.map((team) => ({
      team,
      projects: shell.projects.filter((p) => p.teamId === team.id),
      pages: shell.pages.filter((p) => p.teamId === team.id),
      canCreateProject: shell.isSuperAdmin || team.myRole === "admin",
      canManageTeam: shell.isSuperAdmin || team.myRole === "admin",
    })),
    // Only ever non-empty for the super admin: RLS hides team-less projects from everyone else.
    ...(shell.projects.some((p) => !p.teamId)
      ? [
          {
            team: { id: "__unassigned", name: t("unassignedTeam") },
            projects: shell.projects.filter((p) => !p.teamId),
            canCreateProject: shell.isSuperAdmin,
            canManageTeam: false,
            assignTeams: shell.isSuperAdmin ? shell.teams : undefined,
          },
        ]
      : []),
  ];

  return (
    <>
      <WorkspaceMenu shell={shell} />

      <div className="flex flex-col gap-px px-2 pb-2">
        <button type="button" onClick={() => { setMobileOpen(false); openPalette(); }} className={row}>
          <Search size={16} strokeWidth={1.75} className="w-[18px] flex-none text-text-3" />
          <span className="min-w-0 flex-1 truncate">{t("search")}</span>
          <Kbd className="opacity-0 group-hover/row:opacity-100">⌘K</Kbd>
        </button>
        <NavLink to="/" icon={<Home size={16} strokeWidth={1.75} />}>
          {t("home")}
        </NavLink>
        <NavLink to="/ask" icon={<Sparkles size={16} strokeWidth={1.75} />}>
          {t("askKompast")}
        </NavLink>
        <button
          type="button"
          onClick={() => { setMobileOpen(false); openCreateIssue(); }}
          disabled={shell.projects.length === 0}
          className={cn(row, "disabled:opacity-50")}
        >
          <SquarePen size={16} strokeWidth={1.75} className="w-[18px] flex-none text-text-3" />
          <span className="min-w-0 flex-1 truncate">{t("createIssue")}</span>
          <Kbd className="opacity-0 group-hover/row:opacity-100">C</Kbd>
        </button>
      </div>

      <nav aria-label={t("mainNavigation")} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <DocsDndProvider pages={shell.pages}>
        {favorites.length > 0 && (
          <div className="mb-2">
            <SectionHeader label={t("favorites")} />
            <div className="flex flex-col gap-px">
              {favorites.map((p) => (
                <Link
                  key={p.id}
                  to="/docs/$pageId"
                  params={{ pageId: p.id }}
                  onClick={() => setMobileOpen(false)}
                  className={cn(row, rowActive, "pl-[7px]")}
                >
                  <PageIcon icon={p.icon} size={16} type={p.type} />
                  <span className="min-w-0 flex-1 truncate">{p.title || t("palette.untitled")}</span>
                  <Star size={12} strokeWidth={2} className="flex-none fill-current text-amber opacity-70" />
                </Link>
              ))}
            </div>
          </div>
        )}

        <div className="mb-2">
          <SectionHeader label={t("teams")}>
            {shell.isSuperAdmin && (
              <Link
                to="/teams/new"
                title={t("newTeam")}
                aria-label={t("newTeam")}
                className="grid h-[22px] w-[22px] place-items-center rounded-[4px] text-text-3 hover:bg-surface-4 hover:text-text"
              >
                <Users size={13} strokeWidth={1.75} />
              </Link>
            )}
          </SectionHeader>
          {teamGroups.length === 0 && lockedTeams.length === 0 ? (
            <p className="px-2 py-1 text-[13px] text-text-3">{shell.isSuperAdmin ? t("noTeamsYetSuperAdmin") : t("noTeamsYetMember")}</p>
          ) : (
            <div className="flex flex-col gap-1">
              {teamGroups.map((g) => (
                <TeamGroup key={g.team.id} {...g} />
              ))}
              {lockedTeams.map((team) => (
                <LockedTeamRow key={team.id} team={team} />
              ))}
            </div>
          )}
        </div>

        <div>
          <SectionHeader label={t("workspaceDocs")} drop={{ projectId: null, teamId: null }}>
            {/* Bulk import into everyone's docs is admin-only; the server enforces it too. */}
            {(shell.isAdmin || shell.isSuperAdmin) && (
              <HoverAction label={t("importToWorkspace")} onClick={() => openNotionImport("workspace")}>
                <FileDown size={13} strokeWidth={1.75} />
              </HoverAction>
            )}
            <HoverAction label={tDocs("newDatabase")} onClick={() => createDatabase()}>
              <Table2 size={13} strokeWidth={1.75} />
            </HoverAction>
            <HoverAction label={t("newPage")} onClick={() => createPage()}>
              <Plus size={14} strokeWidth={2} />
            </HoverAction>
          </SectionHeader>
          <DocsTree pages={workspacePages} onAddChild={(parentPageId) => createPage({ parentPageId })} />
          <button type="button" onClick={() => createPage()} className={cn(row, "mt-px text-text-3")}>
            <Plus size={16} strokeWidth={1.75} className="w-[18px] flex-none" />
            <span className="truncate">{t("newPage")}</span>
          </button>
          <button type="button" onClick={() => createDatabase()} className={cn(row, "text-text-3")}>
            <Table2 size={15} strokeWidth={1.75} className="w-[18px] flex-none" />
            <span className="truncate">{tDocs("newDatabase")}</span>
          </button>
        </div>

        {sharedPages.length > 0 && (
          <div className="mt-2">
            <SectionHeader label={t("sharedDocs")} drop={{ projectId: null, teamId: null, shared: true }} />
            <DocsTree pages={sharedPages} onAddChild={(parentPageId) => createPage({ parentPageId })} />
          </div>
        )}

        <div className="mt-2">
          <SectionHeader label={t("privateDocs")} drop={{ projectId: null, teamId: null, private: true }}>
            <HoverAction label={t("importToPrivate")} onClick={() => openNotionImport("private")}>
              <FileDown size={13} strokeWidth={1.75} />
            </HoverAction>
            <HoverAction label={tDocs("newDatabase")} onClick={() => createDatabase({ private: true })}>
              <Table2 size={13} strokeWidth={1.75} />
            </HoverAction>
            <HoverAction label={t("newPrivatePage")} onClick={() => createPage({ private: true })}>
              <Plus size={14} strokeWidth={2} />
            </HoverAction>
          </SectionHeader>
          {/* Children inherit the parent's space (core resolveSpace), so onAddChild needs no flag. */}
          {privatePages.length > 0 ? (
            <DocsTree pages={privatePages} onAddChild={(parentPageId) => createPage({ parentPageId })} />
          ) : (
            <PrivateEmptyButton />
          )}
        </div>
        </DocsDndProvider>
      </nav>

      <SidebarFooter isAdmin={shell.isAdmin} />
    </>
  );
}
