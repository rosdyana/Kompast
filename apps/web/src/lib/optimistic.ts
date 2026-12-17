import { useMemo, useSyncExternalStore } from "react";

/**
 * Shared by every optimistic overlay (doc tree, issues). A change the user just
 * made is drawn on top of the loaded data until a load that started after the
 * server confirmed it is on screen, or the request fails.
 *
 * That moment is decided by comparing sequence numbers while rendering, not by
 * awaiting router.invalidate(): it resolves before background loaders finish,
 * so a change dropped then makes the old data flash by.
 */

/** Orders loads and confirmations in this tab. Not a timestamp: the first load is the server's, whose clock may differ. One clock for all stores. */
let clock = 0;
/** Take this before requesting data, and pass it on as that data's `loadSeq`. */
export const nextLoadSeq = () => (typeof window === "undefined" ? 0 : ++clock);

/** Long after any reload has delivered the change; only keeps the list from growing. */
const FORGET_MS = 60_000;

type Entry<C> = { key: number; change: C; confirmedSeq?: number };

export interface OptimisticStore<C> {
  /** Shows a change right away. Only call from event handlers, so the store stays empty during SSR. */
  show(change: C): {
    /** The server did it. `final` replaces the change when the answer adds something to it. */
    confirm: (final?: C) => void;
    drop: () => void;
  };
  /** The changes a load with this `loadSeq` doesn't contain yet. */
  useMissing(loadSeq: number): C[];
  /** Same as useMissing, outside React. */
  missing(loadSeq: number): C[];
}

export function createOptimisticStore<C>(): OptimisticStore<C> {
  const none: Entry<C>[] = [];
  const noChanges: C[] = [];
  let entries = none;
  let nextKey = 1;
  const listeners = new Set<() => void>();
  const set = (next: Entry<C>[]) => {
    entries = next;
    listeners.forEach((fn) => fn());
  };
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };
  const pick = (list: Entry<C>[], loadSeq: number) => list.filter((e) => e.confirmedSeq === undefined || e.confirmedSeq > loadSeq).map((e) => e.change);

  return {
    show(change) {
      const key = nextKey++;
      const drop = () => set(entries.filter((e) => e.key !== key));
      set([...entries, { key, change }]);
      return {
        confirm: (final = change) => {
          const confirmedSeq = ++clock;
          set(entries.map((e) => (e.key === key ? { key, change: final, confirmedSeq } : e)));
          setTimeout(drop, FORGET_MS);
        },
        drop,
      };
    },
    useMissing(loadSeq) {
      const current = useSyncExternalStore(subscribe, () => entries, () => none);
      return useMemo(() => {
        const picked = pick(current, loadSeq);
        return picked.length === 0 ? noChanges : picked;
      }, [current, loadSeq]);
    },
    missing: (loadSeq) => pick(entries, loadSeq),
  };
}

/**
 * Runs async work strictly one after another, so a quick second edit reaches
 * the server after the first. A failure rejects only its own promise.
 */
export function createSaveQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return {
    enqueue<T>(fn: () => Promise<T>): Promise<T> {
      waiting++;
      const run = tail.then(fn);
      const done = () => void waiting--;
      tail = run.then(done, done);
      return run;
    },
    /** Whether work is queued or running. */
    hasMore: () => waiting > 0,
  };
}
