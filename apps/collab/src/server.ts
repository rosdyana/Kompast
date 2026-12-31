import { Server } from "@hocuspocus/server";
import * as Y from "yjs";
import { adminDb, eq, schema } from "@kompast/db";
import { loadEnv } from "@kompast/env";
// Deliberately NOT `from "@kompast/core"` (the package's barrel): that
// pulls in every service module through one ESM `export *` chain, including
// attachment.ts -> @kompast/storage -> @google-cloud/storage ->
// google-auth-library, which does a truly dynamic `require("child_process")`
// esbuild can't bundle (see tsup.config.ts). collab never touches
// attachments at all, so these two dedicated subpaths (package.json
// `exports`) pull in only what it actually uses.
import { verifyCollabToken, type CollabTokenPayload } from "@kompast/core/collab-token";
import { id } from "@kompast/core/ids";
import { enqueueReindex } from "@kompast/core/rag-queue";
import { handleInternalRequest } from "./notion-relink";

/**
 * documentName -> last time a page_version snapshot was written, so
 * onStoreDocument (which fires on every debounced save) only inserts a
 * history row every VERSION_SNAPSHOT_INTERVAL_MS instead of on every save.
 * In-memory and per-process: fine for the single-collab-instance topology
 * this deploys as (see plan §Deployment) — a multi-instance collab tier
 * would need this moved into Postgres or Redis.
 */
const lastSnapshotAt = new Map<string, number>();
const VERSION_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;

/** Largest single frame a client may send. Generous for real Yjs edits; stops one socket from pushing arbitrarily large frames into memory. */
const MAX_WEBSOCKET_PAYLOAD_BYTES = 5 * 1024 * 1024;

export function createCollabServer(port: number) {
  const env = loadEnv();
  const appOrigin = new URL(env.APP_URL).origin;

  return new Server({
    port,
    quiet: true,
    // Passed straight to the ws server (Hocuspocus's websocketOptions).
    websocketOptions: { maxPayload: MAX_WEBSOCKET_PAYLOAD_BYTES },

    // Refuses the WebSocket handshake itself (not just the later document
    // join) when the page opening it isn't the app — stops another site from
    // holding sockets open here. Browsers always send Origin; only the test
    // suite connects without one. Hocuspocus rethrows a *truthy* rejection
    // from inside its async "upgrade" listener (crashing the process), so
    // the socket is answered and closed here and the hook rejects with null,
    // which Hocuspocus treats as "handled, don't upgrade".
    async onUpgrade({ request, socket }) {
      const origin = request.headers.origin;
      const allowed = origin ? origin === appOrigin : process.env.NODE_ENV === "test";
      if (allowed) return;
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      throw null;
    },

    // Plain HTTP on the same port: only the internal relink route (see notion-relink.ts). Anything else gets Hocuspocus's default reply.
    async onRequest(data) {
      await handleInternalRequest(data);
    },

    async onAuthenticate(data) {
      const payload = verifyCollabToken(data.token);
      if (!payload) throw new Error("Invalid or expired collab token");
      if (payload.pageId !== data.documentName) throw new Error("Token does not authorize this document");

      data.connectionConfig.readOnly = payload.role === "view" || payload.role === "comment";
      return payload satisfies CollabTokenPayload;
    },

    async onLoadDocument(data) {
      const [row] = await adminDb.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, data.documentName));
      if (row) Y.applyUpdate(data.document, row.state);
      return data.document;
    },

    async onStoreDocument(data) {
      const state = Buffer.from(Y.encodeStateAsUpdate(data.document));
      const pageId = data.documentName;

      await adminDb
        .insert(schema.ydocState)
        .values({ pageId, state })
        .onConflictDoUpdate({ target: schema.ydocState.pageId, set: { state, updatedAt: new Date() } });
      // Body edits live only in ydoc_state; bump the page row too so
      // "Edited …", recent-pages lists and sorting reflect content changes,
      // not just title/icon edits.
      await adminDb.update(schema.page).set({ updatedAt: new Date() }).where(eq(schema.page.id, pageId));

      // Queue a reindex of the page's body. Debounced saves collapse into one pending task (enqueueReindex dedups),
      // and the worker re-reads the stored state at process time, so the latest content is what gets embedded.
      const [pageRow] = await adminDb.select({ organizationId: schema.page.organizationId }).from(schema.page).where(eq(schema.page.id, pageId));
      if (pageRow) await enqueueReindex(adminDb, { organizationId: pageRow.organizationId, entityType: "page", entityId: pageId });

      const now = Date.now();
      const last = lastSnapshotAt.get(pageId) ?? 0;
      if (now - last >= VERSION_SNAPSHOT_INTERVAL_MS) {
        lastSnapshotAt.set(pageId, now);
        await adminDb.insert(schema.pageVersion).values({
          id: id("pageversion"),
          pageId,
          snapshot: state,
          authorId: (data.lastContext as CollabTokenPayload | undefined)?.userId ?? null,
        });
      }
    },
  });
}
