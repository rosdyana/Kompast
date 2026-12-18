import { createFileRoute, Outlet, redirect, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SidebarProvider, SidebarShell, useSidebarCollapsed } from "@kompast/ui/SidebarShell";
import { ToastProvider, useToast } from "@kompast/ui/Toast";
import { useTranslation } from "@kompast/i18n";
import { getWorkspaceShellFn } from "@/lib/server-fns/workspace";
import { listPageTreeFn, createPageFn } from "@/lib/server-fns/pages";
import { createDatabaseFn } from "@/lib/server-fns/databases";
import { nextLoadSeq } from "@/components/docs/optimistic-pages";
import { useLiveShell } from "@/lib/use-live-shell";
import { AppSidebar, type SidebarShellData } from "@/components/shell/AppSidebar";
import { Topbar } from "@/components/shell/Topbar";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { CreateIssueDialog } from "@/components/shell/CreateIssueDialog";
import { ShortcutsDialog } from "@/components/shell/ShortcutsDialog";
import { NotionImportDialog, type NotionImportTarget } from "@/components/docs/NotionImportDialog";
import { NotionMigrationWizard } from "@/components/docs/notion-migration/NotionMigrationWizard";
import { WorkbenchContext, type CreateIssueDefaults, type PageChrome } from "@/components/shell/WorkbenchContext";
import { ErrorPage } from "@/components/shared/ErrorPage";

export const Route = createFileRoute("/_app")({
  loader: async () => {
    // Both at once: this loader re-runs after every sidebar change, so a second round trip is felt.
    const loadSeq = nextLoadSeq();
    const pageTreePromise = listPageTreeFn();
    pageTreePromise.catch(() => undefined); // signed out: the redirects below win
    const shell = await getWorkspaceShellFn();
    if (!shell) throw redirect({ to: "/login" });
    if ("noWorkspace" in shell) throw redirect({ to: "/no-workspace" });
    const pageTree = await pageTreePromise;
    return { ...shell, pages: pageTree.pages, loadSeq, favoriteIds: pageTree.favoriteIds };
  },
  // Only on entry or when invalidated. By default any reload of the current URL
  // also reruns this loader, whatever filter router.invalidate() was given.
  shouldReload: ({ cause }) => cause === "enter",
  component: AppShell,
  // Only reached when this route's own loader fails (no shell data to render
  // the sidebar with), so it gets the full-screen page. Errors in child routes
  // are handled by defaultErrorComponent in router.tsx, which renders inside
  // this route's Outlet and keeps the sidebar visible.
  errorComponent: ({ error, reset }) => <ErrorPage variant="serverError" error={error} reset={reset} fullScreen />,
});

function isTypingTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable || !!el.closest?.("[contenteditable='true']");
}

function AppShell() {
  return (
    <ToastProvider>
      <SidebarProvider>
        <Workbench />
      </SidebarProvider>
    </ToastProvider>
  );
}

function Workbench() {
  const shell = Route.useLoaderData() as SidebarShellData;
  const router = useRouter();
  useLiveShell();
  const toast = useToast();
  const { t } = useTranslation(["nav", "common"]);
  const { toggle } = useSidebarCollapsed();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [createDefaults, setCreateDefaults] = useState<CreateIssueDefaults | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [chrome, setChrome] = useState<PageChrome | null>(null);
  const [notionWizardTarget, setNotionWizardTarget] = useState<NotionImportTarget | null>(null);
  const [notionImportTarget, setNotionImportTarget] = useState<NotionImportTarget | null>(null);

  const chromeRef = useRef(chrome);
  chromeRef.current = chrome;

  const openCreateIssue = useCallback((defaults?: CreateIssueDefaults) => {
    setPaletteOpen(false);
    setCreateDefaults(defaults ?? chromeRef.current?.createDefaults ?? null);
    setCreateOpen(true);
  }, []);

  const createPage = useCallback(
    async (opts?: { parentPageId?: string | null; projectId?: string | null; teamId?: string | null; private?: boolean }) => {
      try {
        const page = await createPageFn({
          data: {
            parentPageId: opts?.parentPageId ?? undefined,
            projectId: opts?.projectId ?? undefined,
            teamId: opts?.teamId ?? undefined,
            private: opts?.private || undefined,
          },
        });
        await router.navigate({ to: "/docs/$pageId", params: { pageId: page.id } });
        await router.invalidate();
      } catch (err) {
        toast.show({ tone: "error", title: t("common:somethingWentWrong"), description: err instanceof Error ? err.message : undefined });
      }
    },
    [router, toast, t],
  );

  const createDatabase = useCallback(
    async (opts?: { parentPageId?: string | null; projectId?: string | null; teamId?: string | null; private?: boolean }) => {
      try {
        const created = await createDatabaseFn({
          data: {
            parentPageId: opts?.parentPageId ?? undefined,
            projectId: opts?.projectId ?? undefined,
            teamId: opts?.teamId ?? undefined,
            private: opts?.private || undefined,
          },
        });
        await router.navigate({ to: "/docs/$pageId", params: { pageId: created.pageId } });
        await router.invalidate();
      } catch (err) {
        toast.show({ tone: "error", title: t("common:somethingWentWrong"), description: err instanceof Error ? err.message : undefined });
      }
    },
    [router, toast, t],
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (mod && e.key === "\\") {
        e.preventDefault();
        toggle();
        return;
      }
      if (mod || e.altKey || isTypingTarget(e.target)) return;
      if (document.querySelector("[role='dialog'][aria-modal='true']")) return;
      if (e.key === "/") {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === "c" || e.key === "C") {
        if (shell.projects.length === 0) return;
        e.preventDefault();
        openCreateIssue();
      } else if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, openCreateIssue, shell.projects.length]);

  const workbench = useMemo(
    () => ({
      openPalette: () => setPaletteOpen(true),
      openCreateIssue,
      openShortcuts: () => setShortcutsOpen(true),
      createPage,
      createDatabase,
      openNotionImport: (target: NotionImportTarget) => setNotionImportTarget(target),
      chrome,
      setChrome,
    }),
    [openCreateIssue, createPage, createDatabase, chrome],
  );

  return (
    <WorkbenchContext.Provider value={workbench}>
      <div className="flex h-screen overflow-hidden bg-bg print:block print:h-auto print:overflow-visible">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:rounded-[6px] focus:bg-surface focus:px-3 focus:py-2 focus:text-[14px] focus:font-medium focus:text-text focus:shadow-kp"
        >
          {t("skipToContent")}
        </a>
        <SidebarShell className="print:hidden">
          <AppSidebar shell={shell} />
        </SidebarShell>
        <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-1 flex-col focus:outline-none print:block print:flex-none">
          <Topbar canCreateIssue={shell.projects.length > 0} />
          <div id="kp-main-scroll" className="min-h-0 flex-1 overflow-auto print:h-auto print:overflow-visible">
            <Outlet />
          </div>
        </main>
      </div>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        shell={shell}
        onCreateIssue={() => openCreateIssue()}
        onCreatePage={() => createPage()}
      />
      <CreateIssueDialog open={createOpen} onClose={() => setCreateOpen(false)} defaults={createDefaults} shell={shell} />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <NotionImportDialog
        open={notionImportTarget !== null}
        onClose={() => setNotionImportTarget(null)}
        initialTarget={notionImportTarget ?? "private"}
        canImportToWorkspace={shell.isAdmin || shell.isSuperAdmin}
        onConnect={() => {
          setNotionWizardTarget(notionImportTarget ?? "private");
          setNotionImportTarget(null);
        }}
      />
      <NotionMigrationWizard
        open={notionWizardTarget !== null}
        onClose={() => setNotionWizardTarget(null)}
        initialTarget={notionWizardTarget ?? "private"}
        canImportToWorkspace={shell.isAdmin || shell.isSuperAdmin}
      />
    </WorkbenchContext.Provider>
  );
}
