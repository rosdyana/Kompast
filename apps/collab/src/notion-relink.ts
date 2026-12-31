import type { IncomingMessage, ServerResponse } from "node:http";
import type { Hocuspocus } from "@hocuspocus/server";
import * as Y from "yjs";
import { adminDb, and, eq, isNull, schema } from "@kompast/db";
// Subpaths, not the core barrel: see the note in server.ts.
import { verifyInternalCollabToken } from "@kompast/core/collab-token";
import { id } from "@kompast/core/ids";
import { DOC_FRAGMENT, findNotionLinkIds, pageMentionIds, relinkNotionLinks, type RelinkTarget } from "@kompast/core/notion-relink-doc";

/**
 * POST /internal/notion-relink: apps/worker asks for the Notion links in one
 * page to become Kompast mentions. The edit is made here, on the live document
 * Hocuspocus holds (a direct connection), so people who have the page open see
 * it at once and nothing they type is overwritten; writing ydoc_state from the
 * worker instead would be lost on collab's next save, or lose theirs.
 *
 * Not under /api/collab, the only collab path the reverse proxy exposes
 * (infra/Caddyfile.example), and it needs a token signed for this purpose
 * (verifyInternalCollabToken), which a browser's collab token can't pass for.
 */
export const NOTION_RELINK_PATH = "/internal/notion-relink";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TARGETS = 5000;

export interface NotionRelinkResponse {
  replaced: number;
  /** Every page the doc mentions after the edit, for the caller's backlink rows. */
  mentionedPageIds: string[];
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseTargets(raw: unknown): Map<string, RelinkTarget> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "targets must be an object");
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_TARGETS) throw new HttpError(400, "Too many targets");
  const out = new Map<string, RelinkTarget>();
  for (const [notionId, value] of entries) {
    const v = value as Partial<RelinkTarget> | null;
    if (!v || typeof v.pageId !== "string" || !v.pageId || typeof v.title !== "string" || (v.icon !== null && v.icon !== undefined && typeof v.icon !== "string")) {
      throw new HttpError(400, `Bad target for ${notionId}`);
    }
    out.set(notionId, { pageId: v.pageId, title: v.title, icon: v.icon ?? null });
  }
  return out;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function relinkPage(instance: Hocuspocus, request: IncomingMessage): Promise<NotionRelinkResponse> {
  const header = request.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const claims = token ? verifyInternalCollabToken(token, "notion-relink") : null;
  if (!claims) throw new HttpError(401, "Invalid or expired token");

  let body: { pageId?: unknown; targets?: unknown };
  try {
    body = JSON.parse(await readBody(request));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Body must be JSON");
  }
  if (body.pageId !== claims.pageId) throw new HttpError(403, "Token does not authorize this page");
  const targets = parseTargets(body.targets);

  // A direct connection to a page id with no row would create and store an empty document for it.
  const [page] = await adminDb
    .select({ id: schema.page.id })
    .from(schema.page)
    .where(and(eq(schema.page.id, claims.pageId), eq(schema.page.organizationId, claims.organizationId), isNull(schema.page.archivedAt)));
  if (!page) throw new HttpError(404, "Page not found");

  const connection = await instance.openDirectConnection(claims.pageId, { userId: claims.userId, organizationId: claims.organizationId });
  try {
    const document = connection.document as unknown as Y.Doc | null;
    if (!document) throw new HttpError(500, "Document not loaded");
    const fragment = document.getXmlFragment(DOC_FRAGMENT);
    const wanted = findNotionLinkIds(fragment).filter((notionId) => targets.has(notionId));
    if (wanted.length === 0) return { replaced: 0, mentionedPageIds: pageMentionIds(fragment) };

    // History keeps the page as it was before the edit, so it can be restored. (collab's own snapshot is throttled,
    // and is taken from the state after the change.)
    await adminDb.insert(schema.pageVersion).values({
      id: id("pageversion"),
      pageId: claims.pageId,
      snapshot: Buffer.from(Y.encodeStateAsUpdate(document)),
      authorId: claims.userId,
    });

    let replaced = 0;
    await connection.transact((doc) => {
      replaced = relinkNotionLinks((doc as unknown as Y.Doc).getXmlFragment(DOC_FRAGMENT), targets);
    });
    return { replaced, mentionedPageIds: pageMentionIds(fragment) };
  } finally {
    // Stores the document (onStoreDocument) and unloads it when no one else has it open.
    await connection.disconnect();
  }
}

/**
 * The onRequest hook body. Answers the internal route and then throws null,
 * which Hocuspocus reads as "handled" (it skips its own default reply); every
 * other request falls through to that default.
 */
export async function handleInternalRequest(data: { request: IncomingMessage; response: ServerResponse; instance: Hocuspocus }): Promise<void> {
  const { request, response, instance } = data;
  const path = (request.url ?? "").split("?")[0];
  if (path !== NOTION_RELINK_PATH) return;
  if (request.method !== "POST") {
    send(response, 405, { error: "Method not allowed" });
    throw null;
  }
  try {
    send(response, 200, await relinkPage(instance, request));
  } catch (err) {
    if (err instanceof HttpError) send(response, err.status, { error: err.message });
    else {
      console.error("[collab] notion relink failed:", err);
      send(response, 500, { error: "Relink failed" });
    }
  }
  throw null;
}
