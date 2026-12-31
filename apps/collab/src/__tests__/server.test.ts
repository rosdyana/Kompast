import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { adminDb, eq, schema } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import { signCollabToken, signInternalCollabToken, FIRST_RANK } from "@kompast/core";
import { createCollabServer } from "../server";

const PORT = 14173;

function connect(pageId: string, doc: Y.Doc, token: string) {
  return new HocuspocusProvider({ url: `ws://127.0.0.1:${PORT}`, name: pageId, document: doc, token });
}

/** Same as connect(), but the socket sends the given Origin header, the way a browser page would. */
function connectFromOrigin(pageId: string, doc: Y.Doc, token: string, origin: string) {
  class OriginSocket extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { origin } } as never);
    }
  }
  // WebSocketPolyfill is honored at runtime but missing from the config type, so it goes in through a typed variable.
  const config = { url: `ws://127.0.0.1:${PORT}`, name: pageId, document: doc, token, WebSocketPolyfill: OriginSocket };
  return new HocuspocusProvider(config as ConstructorParameters<typeof HocuspocusProvider>[0]);
}

async function waitForRow(pageId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await adminDb.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, pageId));
    if (row) return row;
    await new Promise((r) => setTimeout(r, 100));
  }
  return undefined;
}

async function waitForOutcome(provider: HocuspocusProvider, timeoutMs = 5000): Promise<"synced" | "authenticationFailed" | "timeout"> {
  return new Promise((resolve) => {
    provider.on("synced", () => resolve("synced"));
    provider.on("authenticationFailed", () => resolve("authenticationFailed"));
    setTimeout(() => resolve("timeout"), timeoutMs);
  });
}

describe("collab server", () => {
  // These sockets are made by Node, which sends no Origin header, and the server only accepts that under NODE_ENV=test.
  vi.stubEnv("NODE_ENV", "test");
  const server = createCollabServer(PORT);
  const orgId = "test-collab-org";
  const userId = "test-collab-user";
  const pageIds = ["test-collab-page-persist", "test-collab-page-load", "test-collab-page-reject", "test-collab-page-mismatch", "test-collab-page-relink"];

  beforeAll(async () => {
    await server.listen();

    for (const pageId of [...pageIds, "test-collab-page-absent"]) await adminDb.delete(schema.ydocState).where(eq(schema.ydocState.pageId, pageId));
    await adminDb.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await adminDb.delete(schema.user).where(eq(schema.user.id, userId));
    await adminDb.delete(schema.organization).where(eq(schema.organization.id, orgId));

    await adminDb.insert(schema.organization).values({ id: orgId, name: "Collab Org", slug: orgId });
    await adminDb.insert(schema.user).values({ id: userId, name: "Collab User", email: `${userId}@example.com` });
    await adminDb.insert(schema.page).values(
      pageIds.map((id) => ({ id, organizationId: orgId, title: id, rank: FIRST_RANK, createdBy: userId })),
    );
  });

  afterAll(async () => {
    await adminDb.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await adminDb.delete(schema.user).where(eq(schema.user.id, userId));
    await adminDb.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await server.destroy();
  });

  it("persists a real client's Yjs update to ydoc_state, round-trippable", async () => {
    const pageId = "test-collab-page-persist";
    const token = signCollabToken({ userId, organizationId: orgId, pageId, role: "edit" });
    const stale = new Date("2020-01-01T00:00:00Z");
    await adminDb.update(schema.page).set({ updatedAt: stale }).where(eq(schema.page.id, pageId));
    const doc = new Y.Doc();
    const provider = connect(pageId, doc, token);

    try {
      expect(await waitForOutcome(provider)).toBe("synced");

      doc.getText("content").insert(0, "hello from a real client");
      server.hocuspocus.flushPendingStores();

      const row = await waitForRow(pageId);
      expect(row).toBeDefined();

      const restored = new Y.Doc();
      Y.applyUpdate(restored, row!.state);
      expect(restored.getText("content").toString()).toBe("hello from a real client");

      // A body edit must bump the page's own updatedAt ("Edited …", recent pages).
      let pageRow: { updatedAt: Date } | undefined;
      for (let i = 0; i < 40; i++) {
        [pageRow] = await adminDb.select({ updatedAt: schema.page.updatedAt }).from(schema.page).where(eq(schema.page.id, pageId));
        if (pageRow && pageRow.updatedAt > stale) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(pageRow!.updatedAt.getTime()).toBeGreaterThan(stale.getTime());
    } finally {
      provider.destroy();
    }
  });

  it("loads previously-stored state back into a fresh connection", async () => {
    const pageId = "test-collab-page-load";
    const seed = new Y.Doc();
    seed.getText("content").insert(0, "seeded content");
    await adminDb.insert(schema.ydocState).values({ pageId, state: Buffer.from(Y.encodeStateAsUpdate(seed)) });

    const token = signCollabToken({ userId, organizationId: orgId, pageId, role: "view" });
    const doc = new Y.Doc();
    const provider = connect(pageId, doc, token);

    try {
      expect(await waitForOutcome(provider)).toBe("synced");
      expect(doc.getText("content").toString()).toBe("seeded content");
    } finally {
      provider.destroy();
    }
  });

  it("caps the websocket frame size at 5 MiB", () => {
    expect(server.configuration.websocketOptions).toMatchObject({ maxPayload: 5 * 1024 * 1024 });
  });

  it("refuses the WebSocket handshake itself (403) from another site's origin", async () => {
    // Raw upgrade request: the refusal happens before any Yjs/auth message, so
    // a provider would just retry forever — the status code is what to check.
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: PORT,
        path: "/",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          Origin: "https://evil.example",
        },
      });
      req.on("response", (res) => resolve(res.statusCode ?? 0));
      req.on("upgrade", () => resolve(101));
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("accepts a socket from the app's own origin", async () => {
    const pageId = "test-collab-page-load";
    const token = signCollabToken({ userId, organizationId: orgId, pageId, role: "view" });
    const provider = connectFromOrigin(pageId, new Y.Doc(), token, new URL(loadEnv().APP_URL).origin);

    try {
      expect(await waitForOutcome(provider)).toBe("synced");
    } finally {
      provider.destroy();
    }
  });

  it("rejects a connection with an invalid token", async () => {
    const doc = new Y.Doc();
    const provider = connect("test-collab-page-reject", doc, "not-a-real-token");

    try {
      expect(await waitForOutcome(provider)).toBe("authenticationFailed");
    } finally {
      provider.destroy();
    }
  });

  it("rejects a token whose pageId does not match the requested document", async () => {
    const token = signCollabToken({ userId, organizationId: orgId, pageId: "wrong-page", role: "edit" });
    const doc = new Y.Doc();
    const provider = connect("test-collab-page-mismatch", doc, token);

    try {
      expect(await waitForOutcome(provider)).toBe("authenticationFailed");
    } finally {
      provider.destroy();
    }
  });

  // ── internal relink route ────────────────────────────────────────────────────

  const NOTION_HEX = "2388fca69d60814a94fbd146666634df";
  const NOTION_ID = "2388fca6-9d60-814a-94fb-d146666634df";
  const targets = { [NOTION_ID]: { pageId: "page_target", title: "Engineering Guideline", icon: null } };

  /** A BlockNote-shaped doc: one paragraph, "See " + a link to the Notion page + " now". */
  function seedLinkDoc(): Uint8Array {
    const doc = new Y.Doc();
    const group = new Y.XmlElement("blockGroup");
    doc.getXmlFragment("document-store").insert(0, [group]);
    const container = new Y.XmlElement("blockContainer");
    container.setAttribute("id", "block-1");
    group.insert(0, [container]);
    const paragraph = new Y.XmlElement("paragraph");
    container.insert(0, [paragraph]);
    const text = new Y.XmlText();
    paragraph.insert(0, [text]);
    text.insert(0, "See ");
    text.insert(4, "guide", { link: { href: `https://www.notion.so/${NOTION_HEX}` } });
    // Explicitly unlinked: an insert right after a formatted run would otherwise take on its link.
    text.insert(9, " now", { link: null });
    return Y.encodeStateAsUpdate(doc);
  }

  function paragraphOf(doc: Y.Doc): Y.XmlElement {
    const group = doc.getXmlFragment("document-store").get(0) as Y.XmlElement;
    return (group.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  }

  async function relink(pageId: string, token: string, body: unknown = { pageId, targets }) {
    const res = await fetch(`http://127.0.0.1:${PORT}/internal/notion-relink`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { replaced?: number; mentionedPageIds?: string[]; error?: string } };
  }

  it("relinks a page that is open, keeping the editor's unsaved typing, and changes nothing the second time", async () => {
    const pageId = "test-collab-page-relink";
    await adminDb.insert(schema.ydocState).values({ pageId, state: Buffer.from(seedLinkDoc()) });
    const doc = new Y.Doc();
    const provider = connect(pageId, doc, signCollabToken({ userId, organizationId: orgId, pageId, role: "edit" }));
    try {
      expect(await waitForOutcome(provider)).toBe("synced");
      // Typed in the browser, not saved yet when the relink arrives.
      (paragraphOf(doc).get(0) as Y.XmlText).insert(0, "Please: ");

      const token = signInternalCollabToken({ purpose: "notion-relink", userId, organizationId: orgId, pageId });
      const first = await relink(pageId, token);
      expect(first).toEqual({ status: 200, body: { replaced: 1, mentionedPageIds: ["page_target"] } });

      // The open editor receives the mention, and still has what was typed.
      for (let i = 0; i < 40 && paragraphOf(doc).length < 3; i++) await new Promise((r) => setTimeout(r, 50));
      const nodes = paragraphOf(doc).toArray();
      expect((nodes[0] as Y.XmlText).toString()).toBe("Please: See ");
      expect((nodes[1] as Y.XmlElement).nodeName).toBe("mention");
      expect((nodes[1] as Y.XmlElement).getAttribute("pageId")).toBe("page_target");
      expect((nodes[2] as Y.XmlText).toString()).toBe(" now");

      // Stored with both changes, and the page as it was before the relink is in its history.
      server.hocuspocus.flushPendingStores();
      let stored: Y.Doc | null = null;
      for (let i = 0; i < 40; i++) {
        const [row] = await adminDb.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, pageId));
        const candidate = new Y.Doc();
        Y.applyUpdate(candidate, row!.state);
        if (paragraphOf(candidate).length === 3 && (paragraphOf(candidate).get(0) as Y.XmlText).toString().startsWith("Please")) {
          stored = candidate;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(stored).not.toBeNull();
      const versions = await adminDb.select().from(schema.pageVersion).where(eq(schema.pageVersion.pageId, pageId));
      expect(versions.length).toBeGreaterThanOrEqual(1);

      expect(await relink(pageId, signInternalCollabToken({ purpose: "notion-relink", userId, organizationId: orgId, pageId }))).toEqual({
        status: 200,
        body: { replaced: 0, mentionedPageIds: ["page_target"] },
      });
    } finally {
      provider.destroy();
      await adminDb.delete(schema.pageVersion).where(eq(schema.pageVersion.pageId, pageId));
    }
  });

  it("refuses a browser collab token, a token for another page, and a page that doesn't exist", async () => {
    const pageId = "test-collab-page-relink";
    const browserToken = signCollabToken({ userId, organizationId: orgId, pageId, role: "full" });
    expect((await relink(pageId, browserToken)).status).toBe(401);
    expect((await relink(pageId, "not-a-token")).status).toBe(401);

    const otherPage = signInternalCollabToken({ purpose: "notion-relink", userId, organizationId: orgId, pageId: "test-collab-page-load" });
    expect((await relink(pageId, otherPage)).status).toBe(403);

    const absent = "test-collab-page-absent";
    expect((await relink(absent, signInternalCollabToken({ purpose: "notion-relink", userId, organizationId: orgId, pageId: absent }))).status).toBe(404);
    // No empty document was created and stored for the missing page.
    expect(await adminDb.select().from(schema.ydocState).where(eq(schema.ydocState.pageId, absent))).toHaveLength(0);

    // The plain HTTP default still answers anything else.
    const res = await fetch(`http://127.0.0.1:${PORT}/`);
    expect(res.status).toBe(200);
  });
});
