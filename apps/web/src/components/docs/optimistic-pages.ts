import { useMemo, useSyncExternalStore } from "react";
import { sameTreeSpace, type TreePage } from "./tree-drop";

/**
 * Changes the user just made to a doc tree, shown before the server answers.
 * They are drawn on top of the loaded pages until a load that started after
 * the server confirmed the change is on screen, or the request fails.
 *
 * That moment is decided by comparing sequence numbers while rendering, not by
 * awaiting router.invalidate(): it resolves before background loaders finish,
 * and other reloads (the live sidebar's) overlap it, so a change dropped then
 * makes the old tree flash by.
 *
 * Applying a change to data that already contains it must be harmless: a
 * reload can pick it up before its own request has answered.
 */

export interface OptimisticPage extends TreePage {
  title: string;
  icon: string | null;
  /** A copy the server hasn't confirmed yet: it has no real id, so its row is inert. */
  pending?: boolean;
}

export type PageChange =
  | {
      kind: "move";
      pageId: string;
      parentPageId: string | null;
      beforeId?: string;
      afterId?: string;
      /** Only for the top level of another space. */
      space?: { projectId: string | null; teamId: string | null; privateOwnerId: string | null };
    }
  | { kind: "remove"; pageId: string }
  | { kind: "rename"; pageId: string; title: string }
  | { kind: "copy"; sourceId: string; copy: { id: string; pending: boolean }; titleSuffix: string; userId: string };

function subtreeIds(pages: TreePage[], rootId: string): Set<string> {
  const ids = new Set([rootId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of pages) {
      if (p.parentPageId && ids.has(p.parentPageId) && !ids.has(p.id)) {
        ids.add(p.id);
        grew = true;
      }
    }
  }
  return ids;
}

const spaceFields = (p: TreePage) => ({
  projectId: p.projectId ?? null,
  teamId: p.teamId ?? null,
  privateOwnerId: p.privateOwnerId ?? null,
  sharedWith: p.sharedWith ?? [],
});

/** Pages are in sibling order, so placing a page is a matter of where it sits in the list. */
export function applyPageChange<T extends OptimisticPage>(pages: T[], change: PageChange): T[] {
  if (change.kind === "remove") {
    const gone = subtreeIds(pages, change.pageId);
    return pages.filter((p) => !gone.has(p.id));
  }
  if (change.kind === "rename") {
    return pages.map((p) => (p.id === change.pageId ? { ...p, title: change.title } : p));
  }
  if (change.kind === "copy") {
    const at = pages.findIndex((p) => p.id === change.sourceId);
    if (at < 0 || pages.some((p) => p.id === change.copy.id)) return pages;
    const source = pages[at]!;
    const copy: T = { ...source, ...change.copy, title: `${source.title}${change.titleSuffix}` };
    // Like the server: a copy of a personal page is the copier's own Private page.
    if (source.privateOwnerId && source.parentPageId === null) Object.assign(copy, { privateOwnerId: change.userId, sharedWith: [] });
    if (!sameTreeSpace(source, copy)) return [...pages, copy];
    return [...pages.slice(0, at + 1), copy, ...pages.slice(at + 1)];
  }

  const page = pages.find((p) => p.id === change.pageId);
  if (!page) return pages;
  const moving = subtreeIds(pages, page.id);
  const parent = change.parentPageId ? pages.find((p) => p.id === change.parentPageId) : undefined;
  // The new parent belongs to another list (a project's docs): the page leaves this one.
  if (change.parentPageId && !parent) return pages.filter((p) => !moving.has(p.id));
  const space = parent ? spaceFields(parent) : change.space ? { ...change.space, sharedWith: [] } : spaceFields(page);
  const moved = { ...page, ...space, parentPageId: change.parentPageId };
  const rest = pages.filter((p) => p.id !== page.id).map((p) => (moving.has(p.id) ? { ...p, ...space } : p));
  const neighbour = change.afterId ?? change.beforeId;
  const at = neighbour ? rest.findIndex((p) => p.id === neighbour) : -1;
  if (at < 0) return [...rest, moved];
  const index = change.afterId ? at + 1 : at;
  return [...rest.slice(0, index), moved, ...rest.slice(index)];
}

/** Orders page loads and confirmations in this tab. Not a timestamp: the first load is the server's, whose clock may differ. */
let clock = 0;
/** Take this before requesting a page list, and pass it on as the list's `loadSeq`. */
export const nextLoadSeq = () => (typeof window === "undefined" ? 0 : ++clock);

/** Long after any reload has delivered the change; only keeps the list from growing. */
const FORGET_MS = 60_000;

type Entry = { key: number; change: PageChange; confirmedSeq?: number };
const NONE: Entry[] = [];
let entries: Entry[] = NONE;
let nextKey = 1;
const listeners = new Set<() => void>();

function set(next: Entry[]) {
  entries = next;
  listeners.forEach((fn) => fn());
}

/** Shows a change right away. Only ever called from event handlers, so the module state stays empty during SSR. */
export function showPageChange(change: PageChange) {
  const key = nextKey++;
  const drop = () => set(entries.filter((e) => e.key !== key));
  set([...entries, { key, change }]);
  return {
    /** The server did it. `final` replaces the change when the answer adds something to it (a copy's real id). */
    confirm: (final: PageChange = change) => {
      const confirmedSeq = ++clock;
      set(entries.map((e) => (e.key === key ? { key, change: final, confirmedSeq } : e)));
      setTimeout(drop, FORGET_MS);
    },
    drop,
  };
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** `pages` with the user's own changes they don't contain yet. `projectId` is the list's project, or null for the sidebar. */
export function useOptimisticPages<T extends OptimisticPage>(pages: T[], loadSeq: number, projectId: string | null): T[] {
  const current = useSyncExternalStore(subscribe, () => entries, () => NONE);
  return useMemo(() => {
    const missing = current.filter((e) => e.confirmedSeq === undefined || e.confirmedSeq > loadSeq);
    if (missing.length === 0) return pages;
    return missing.reduce((list, e) => applyPageChange(list, e.change), pages).filter((p) => (p.projectId ?? null) === projectId);
  }, [pages, current, loadSeq, projectId]);
}
