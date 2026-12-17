import { useLoaderData, useRouter } from "@tanstack/react-router";
import { useToast } from "@kompast/ui/Toast";
import { useTranslation } from "@kompast/i18n";
import {
  archivePageFn,
  duplicatePageFn,
  movePageFn,
  movePageToSpaceFn,
  restorePageFn,
  toggleFavoritePageFn,
  updatePageMetaFn,
} from "@/lib/server-fns/pages";
import { showPageChange, type PageChange } from "./optimistic-pages";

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
 * way. `onChanged` reloads lists that keep pages in local state (the project
 * Docs tab); the shell's sidebar trees refresh through router.invalidate().
 *
 * Tree changes show immediately (optimistic-pages.ts). The toast follows the
 * server's answer; the reload runs after it and nothing waits for that.
 */
export function usePageActions(opts: { onChanged?: () => Promise<unknown> | void } = {}) {
  const { t } = useTranslation(["docs", "common"]);
  const router = useRouter();
  const toast = useToast();
  const { user } = useLoaderData({ from: "/_app" });

  const refresh = async () => {
    await Promise.all([router.invalidate(), opts.onChanged?.()]);
  };
  /** Shows `change`, runs the request, and takes the change back if it fails. Returns false (after the error toast) on failure. */
  async function apply(change: PageChange, request: () => Promise<unknown>) {
    const shown = showPageChange(change);
    try {
      await request();
    } catch (err) {
      shown.drop();
      fail(err);
      return false;
    }
    shown.confirm();
    void refresh();
    return true;
  }
  const fail = (err: unknown) =>
    toast.show({ tone: "error", title: t("common:somethingWentWrong"), description: err instanceof Error ? err.message : undefined });
  const ownSpace = (s: SpaceTarget) => ({ projectId: s.projectId, teamId: s.teamId, privateOwnerId: s.private ? user.id : null });
  const open = (pageId: string) => router.navigate({ to: "/docs/$pageId", params: { pageId } });

  /** Copies the page and its sub-pages. `navigate` opens the copy (header); otherwise the toast offers "Open" (rows). */
  async function duplicate(page: { id: string }, o: { navigate?: boolean } = {}) {
    const copy = { kind: "copy", sourceId: page.id, titleSuffix: t("pageDetail.copySuffix"), userId: user.id } as const;
    const shown = showPageChange({ ...copy, copy: { id: `pending:${crypto.randomUUID()}`, pending: true } });
    try {
      const res = await duplicatePageFn({ data: { pageId: page.id, titleSuffix: copy.titleSuffix } });
      shown.confirm({ ...copy, copy: { id: res.page.id, pending: false } });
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
      void refresh();
      return res.page;
    } catch (err) {
      shown.drop();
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
    const shown = showPageChange({ kind: "remove", pageId: page.id });
    try {
      await archivePageFn({ data: page.id });
    } catch (err) {
      shown.drop();
      fail(err);
      return;
    }
    // Leave first: reloading while still on the trashed page would reload a page that is gone.
    shown.confirm();
    void (o.leave ? router.navigate({ to: "/docs" }) : Promise.resolve()).finally(() => void refresh());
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
    const ok = await apply({ kind: "move", pageId, parentPageId: null, space: ownSpace(space) }, () =>
      movePageToSpaceFn({ data: { pageId, ...space } }),
    );
    if (ok) toast.show({ title: t("pageDetail.movedTo", { space: label }) });
    return ok;
  }

  async function moveUnderPage(pageId: string, parentPageId: string, label: string) {
    const ok = await apply({ kind: "move", pageId, parentPageId }, () => movePageFn({ data: { pageId, parentPageId } }));
    if (ok) toast.show({ title: t("pageDetail.movedTo", { space: label }) });
    return ok;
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
    const { parentPageId, beforeId, afterId } = drop;
    const space = parentPageId === null ? drop.space : undefined;
    if (parentPageId) o.onNested?.(parentPageId);
    const ok = await apply({ kind: "move", pageId, parentPageId, beforeId, afterId, space: space && ownSpace(space) }, () =>
      space ? movePageToSpaceFn({ data: { pageId, ...space, beforeId, afterId } }) : movePageFn({ data: { pageId, parentPageId, beforeId, afterId } }),
    );
    if (!ok) return false;
    const undoTo = drop.crossesSpace ? undefined : o.undoTo;
    toast.show({
      title: o.reorder ? t("docsTree.dropMoved") : t("pageDetail.movedTo", { space: o.label }),
      action: undoTo
        ? {
            label: t("pageDetail.undo"),
            onClick: () => void apply({ kind: "move", pageId, ...undoTo }, () => movePageFn({ data: { pageId, ...undoTo } })),
          }
        : undefined,
    });
    return true;
  }

  const rename = (pageId: string, title: string) => apply({ kind: "rename", pageId, title }, () => updatePageMetaFn({ data: { pageId, title } }));

  return { duplicate, copyLink, trash, rename, toggleFavorite, moveToSpace, moveUnderPage, moveByDrop };
}
