import { createOptimisticStore, createSaveQueue, nextLoadSeq } from "@/lib/optimistic";
import type { RowChange } from "./utils";

export { nextLoadSeq };

/**
 * Edits to database rows, drawn on top of the loaded rows until a load that started after the server confirmed them is
 * on screen (see lib/optimistic.ts). One store and one queue for every database on the page, so edits reach the
 * server in the order they were made.
 */
export const rowStore = createOptimisticStore<RowChange>();
const queue = createSaveQueue();

/**
 * Shows `change` at once, runs the request after earlier edits, and on failure takes the change back out and rethrows
 * (the caller toasts). `finalize` turns the answer into the change that replaces it (a created row's real id).
 */
export async function saveRowChange<T>(change: RowChange, run: () => Promise<T>, finalize?: (result: T) => RowChange): Promise<T> {
  const shown = rowStore.show(change);
  try {
    const result = await queue.enqueue(run);
    shown.confirm(finalize ? finalize(result) : undefined);
    return result;
  } catch (err) {
    shown.drop();
    throw err;
  }
}

/** Runs a non-row server call after the row edits already queued (so a reload sees them). */
export function afterRowSaves<T>(run: () => Promise<T>): Promise<T> {
  return queue.enqueue(run);
}

export const hasPendingRowSaves = () => queue.hasMore();
