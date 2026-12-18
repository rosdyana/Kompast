import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { redactEmbedsForGuests } from "../blocknote-schema";
import { createServerEditor } from "../server-editor";

describe("kompastView block schema", () => {
  it("round-trips through a real Yjs encode/decode without losing its props", async () => {
    const editor = createServerEditor();
    const blocks = [
      { type: "paragraph", content: "Hello" },
      { type: "kompastView", props: { boardId: "board_123", viewId: "view_456", projectKey: "KPT" } },
    ];

    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const state = Y.encodeStateAsUpdate(ydoc);

    const restored = new Y.Doc();
    Y.applyUpdate(restored, state);

    const decoded: any[] = editor.yDocToBlocks(restored, "document-store");
    const kompastBlock = decoded.find((b) => b.type === "kompastView");
    expect(kompastBlock?.props).toMatchObject({ boardId: "board_123", viewId: "view_456", projectKey: "KPT" });

    const paragraph = decoded.find((b) => b.type === "paragraph");
    expect(paragraph).toBeDefined();
  });

  it("blocksToFullHTML alone leaks raw prop values as data-* attributes (documents why redaction happens before export, not inside the block's own render)", async () => {
    const editor = createServerEditor();
    const blocks = [{ type: "kompastView", props: { boardId: "board_123", viewId: "view_456", projectKey: "KPT" } }];

    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const decoded = editor.yDocToBlocks(ydoc, "document-store");
    const html = await editor.blocksToFullHTML(decoded);

    expect(html).toContain("board_123");
  });

  it("redactEmbedsForGuests strips kompastView blocks before export, so no board data reaches the guest HTML", async () => {
    const editor = createServerEditor();
    const blocks = [{ type: "kompastView", props: { boardId: "board_123", viewId: "view_456", projectKey: "KPT" } }];

    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const decoded = editor.yDocToBlocks(ydoc, "document-store");
    const html = await editor.blocksToFullHTML(redactEmbedsForGuests(decoded) as any);

    expect(html).toContain("Kanban table");
    expect(html).not.toContain("board_123");
    expect(html).not.toContain("view_456");
  });

  it("databaseView round-trips through Yjs and redactEmbedsForGuests keeps its ids out of guest HTML", async () => {
    const editor = createServerEditor();
    const blocks = [{ type: "databaseView", props: { databasePageId: "page_db_123", viewId: "dbview_456" } }];
    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const decoded = editor.yDocToBlocks(ydoc, "document-store");
    expect(decoded[0]?.type).toBe("databaseView");
    expect((decoded[0] as any).props.databasePageId).toBe("page_db_123");
    const html = await editor.blocksToFullHTML(redactEmbedsForGuests(decoded) as any);
    expect(html).toContain("Database view");
    expect(html).not.toContain("page_db_123");
    expect(html).not.toContain("dbview_456");
  });

  it("databaseView renders a placeholder line in markdown (MCP/REST get_page) without dropping neighbours", async () => {
    const editor = createServerEditor();
    const blocks = [
      { type: "paragraph", content: [{ type: "text", text: "before", styles: {} }] },
      { type: "databaseView", props: { databasePageId: "page_db_123", viewId: "dbview_456" } },
      { type: "paragraph", content: [{ type: "text", text: "after", styles: {} }] },
    ];
    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const decoded = editor.yDocToBlocks(ydoc, "document-store");
    const md = await editor.blocksToMarkdownLossy(decoded as any);
    expect(md).toContain("before");
    expect(md).toContain("after");
    expect(md).toContain("Database view");
  });

  it("redactEmbedsForGuests also strips kompastView blocks nested inside a container block's children", async () => {
    const nested = [
      {
        type: "paragraph",
        content: [{ type: "text", text: "outer", styles: {} }],
        children: [{ type: "kompastView", props: { boardId: "board_999", viewId: "", projectKey: "" }, children: [] }],
      },
    ];
    const redacted = redactEmbedsForGuests(nested);
    expect(JSON.stringify(redacted)).not.toContain("board_999");
    expect(redacted[0].children[0].type).toBe("paragraph");
  });
});

describe("mention inline content schema", () => {
  it("round-trips an inline @mention through a real Yjs encode/decode without losing its props", async () => {
    const editor = createServerEditor();
    const blocks = [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "See ", styles: {} },
          { type: "mention", props: { pageId: "page_abc", title: "Design doc", icon: "📄" } },
          { type: "text", text: " for details", styles: {} },
        ],
      },
    ];

    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const state = Y.encodeStateAsUpdate(ydoc);

    const restored = new Y.Doc();
    Y.applyUpdate(restored, state);

    const decoded: any[] = editor.yDocToBlocks(restored, "document-store");
    const mention = decoded[0]?.content.find((c: any) => c.type === "mention");
    expect(mention?.props).toMatchObject({ pageId: "page_abc", title: "Design doc", icon: "📄" });
  });

  it("exports a mention's denormalized title as plain text, unaffected by guest redaction", async () => {
    const editor = createServerEditor();
    const blocks = [
      { type: "paragraph", content: [{ type: "mention", props: { pageId: "page_abc", title: "Design doc", icon: "📄" } }] },
    ];

    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const decoded = editor.yDocToBlocks(ydoc, "document-store");
    const html = await editor.blocksToFullHTML(redactEmbedsForGuests(decoded) as any);

    expect(html).toContain("Design doc");
  });
});

describe("userMention inline content on the server", () => {
  it("round-trips through Yjs and exports as @Name in the guest HTML", async () => {
    const editor = createServerEditor();
    const blocks = [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Please review, ", styles: {} },
          { type: "userMention", props: { userId: "user_ana", name: "Ana" } },
        ],
      },
    ];

    const ydoc = editor.blocksToYDoc(blocks as any, "document-store");
    const restored = new Y.Doc();
    Y.applyUpdate(restored, Y.encodeStateAsUpdate(ydoc));
    const decoded: any[] = editor.yDocToBlocks(restored, "document-store");
    const mention = decoded[0].content.find((c: any) => c.type === "userMention");
    expect(mention.props).toMatchObject({ userId: "user_ana", name: "Ana" });

    const html = await editor.blocksToFullHTML(decoded);
    expect(html).toContain("@Ana");
  });
});
