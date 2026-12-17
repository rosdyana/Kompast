import { rootRouteId, type AnyRouter } from "@tanstack/react-router";

/**
 * Reloads every page's data (cached and preloaded matches too) but not the
 * shell: the sidebar tree in `/_app` keeps itself current through
 * lib/use-live-shell.ts. For edits to issues and other page content.
 */
export function invalidateContent(router: Pick<AnyRouter, "invalidate">) {
  return router.invalidate({ filter: (m) => m.routeId !== rootRouteId && m.routeId !== "/_app" });
}
