import { useRouter } from "@tanstack/react-router";
import { useToast } from "@kompast/ui/Toast";
import { useTranslation } from "@kompast/i18n";
import {
  archivePageFn,
  duplicatePageFn,
  movePageFn,
  movePageToSpaceFn,
  restorePageFn,
  toggleFavoritePageFn,
} from "@/lib/server-fns/pages";

/** Where a page sat before a drag, so Undo can put it back: its parent plus the sibling it followed (or preceded). */
export interface MoveUndoTarget {
  parentPageId: string | null;
  beforeId?: string;
  afterId?: string;
}

/** A "Move to…" space destination: Workspace (all null), a team, a project, or the viewer's own Private space. */
export type SpaceTarget = { projectId: string | null; teamId: string | null; private?: boolean };

/**
 * The page operations shared by the doc header menu and the sidebar rows, so
 * both report errors, refresh the shell tree and word their toasts the same
 * way. `onChanged` is for lists that keep pages in local state (the project
 * Docs tab); the shell's sidebar trees refresh through router.invalidate().
 */
export function usePageActions(opts: { onChanged?: () => void } = {}) {
  const { t } = useTranslation(["docs", "common"]);
  const router = useRouter();
  const toast = useToast();

  const refresh = async () => {
    await router.invalidate();
    opts.onChanged?.();
  };
  const fail = (err: unknown) =>
    toast.show({ tone: "error", title: t("common:somethingWentWrong"), description: err instanceof Error ? err.message : undefined });
  const open = (pageId: string) => router.navigate({ to: "/docs/$pageId", params: { pageId } });

  /** Copies the page and its sub-pages. `navigate` opens the copy (header); otherwise the toast offers "Open" (rows). */
  async function duplicate(page: { id: string }, o: { navigate?: boolean } = {}) {
    try {
      const res = await duplicatePageFn({ data: { pageId: page.id, titleSuffix: t("pageDetail.copySuffix") } });
      const skipped = res.skippedCount > 0 ? t("pageDetail.duplicatedSkipped", { count: res.skippedCount }) : undefined;
      if (o.navigate) {
        toast.show({ title: t("pageDetail.duplicated"), description: skipped });
        await open(res.page.id);
      } else {
        toast.show({
          title: t("pageDetail.duplicated"),
          description: skipped,
          action: { label: t("pageDetail.openCopy"), onClick: () => void open(res.page.id) },
        });
      }
      await refresh();
      return res.page;
    } catch (err) {
      fail(err);
      return null;
    }
  }

  async function copyLink(pageId: string) {
    const url = `${window.location.origin}/docs/${pageId}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.show({ title: t("pageDetail.linkCopied") });
    } catch {
      toast.show({ tone: "error", title: url });
    }
  }

  /** Moves to the trash. `leave` navigates to /docs afterwards (the open page, or one inside it, is gone); Undo then reopens the page. */
  async function trash(page: { id: string; title: string }, o: { leave?: boolean } = {}) {
    try {
      await archivePageFn({ data: page.id });
      if (o.leave) await router.navigate({ to: "/docs" });
      await refresh();
    } catch (err) {
      fail(err);
      return;
    }
    toast.show({
      title: t("pageDetail.movedToTrash"),
      description: page.title || t("untitled"),
      action: {
        label: t("pageDetail.undo"),
        onClick: async () => {
          try {
            await restorePageFn({ data: page.id });
            if (o.leave) await open(page.id);
            await refresh();
          } catch (err) {
            fail(err);
          }
        },
      },
    });
  }

  /** Returns the new favorite state, or null on failure. */
  async function toggleFavorite(pageId: string) {
    try {
      const res = await toggleFavoritePageFn({ data: pageId });
      await refresh();
      return res.favorited;
    } catch (err) {
      fail(err);
      return null;
    }
  }

  async function moveToSpace(pageId: string, space: SpaceTarget, label: string) {
    try {
      await movePageToSpaceFn({ data: { pageId, ...space } });
      toast.show({ title: t("pageDetail.movedTo", { space: label }) });
      await refresh();
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  async function moveUnderPage(pageId: string, parentPageId: string, label: string) {
    try {
      await movePageFn({ data: { pageId, parentPageId } });
      toast.show({ title: t("pageDetail.movedTo", { space: label }) });
      await refresh();
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  /**
   * Applies a resolved drag-and-drop move (tree-drop.ts). Within one space the
   * toast offers Undo back to `undoTo`; a space change has none (who can see
   * the page changed, so silently reverting it is not the right default).
   * Returns whether the move happened; server errors show the error toast.
   */
  async function moveByDrop(
    pageId: string,
    drop: { parentPageId: string | null; beforeId?: string; afterId?: string; space?: SpaceTarget; crossesSpace: boolean },
    o: { label: string; reorder: boolean; undoTo?: MoveUndoTarget; onNested?: (parentPageId: string) => void },
  ) {
    try {
      if (drop.parentPageId === null && drop.space) {
        await movePageToSpaceFn({ data: { pageId, ...drop.space, beforeId: drop.beforeId, afterId: drop.afterId } });
      } else {
        await movePageFn({ data: { pageId, parentPageId: drop.parentPageId, beforeId: drop.beforeId, afterId: drop.afterId } });
      }
    } catch (err) {
      fail(err);
      return false;
    }
    if (drop.parentPageId) o.onNested?.(drop.parentPageId);
    const undoTo = drop.crossesSpace ? undefined : o.undoTo;
    toast.show({
      title: o.reorder ? t("docsTree.dropMoved") : t("pageDetail.movedTo", { space: o.label }),
      action: undoTo
        ? {
            label: t("pageDetail.undo"),
            onClick: async () => {
              try {
                await movePageFn({ data: { pageId, ...undoTo } });
                await refresh();
              } catch (err) {
                fail(err);
              }
            },
          }
        : undefined,
    });
    await refresh();
    return true;
  }

  return { duplicate, copyLink, trash, toggleFavorite, moveToSpace, moveUnderPage, moveByDrop, fail, refresh };
}
