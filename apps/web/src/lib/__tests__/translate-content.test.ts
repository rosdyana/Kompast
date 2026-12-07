// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai-stream-client", () => ({ streamAiCompletion: vi.fn() }));

import { streamAiCompletion } from "@/lib/ai-stream-client";
import { blocksToMarkdown, splitMarkdownForTranslation, translateContent } from "../translate-content";

describe("splitMarkdownForTranslation", () => {
  it("keeps short markdown as one chunk", () => {
    expect(splitMarkdownForTranslation("# Title\n\nHello\n\n- a\n- b")).toEqual(["# Title\n\nHello\n\n- a\n- b"]);
  });

  it("cuts only at blank lines, packing whole blocks up to the limit", () => {
    const para = (c: string) => c.repeat(40);
    const chunks = splitMarkdownForTranslation([para("a"), para("b"), para("c")].join("\n\n"), 90);
    expect(chunks).toEqual([`${para("a")}\n\n${para("b")}`, para("c")]);
  });

  it("never splits a fenced code block, even at a blank line inside it", () => {
    const code = "```ts\nconst a = 1;\n\nconst b = 2;\n```";
    const chunks = splitMarkdownForTranslation(`${"x".repeat(30)}\n\n${code}\n\n${"y".repeat(30)}`, 40);
    expect(chunks).toContain(code);
    expect(chunks.join("\n\n")).toBe(`${"x".repeat(30)}\n\n${code}\n\n${"y".repeat(30)}`);
  });

  it("puts a block longer than the limit in a chunk of its own", () => {
    expect(splitMarkdownForTranslation(`short\n\n${"z".repeat(50)}\n\nend`, 20)).toEqual(["short", "z".repeat(50), "end"]);
  });
});

describe("blocksToMarkdown on a docs page", () => {
  it("turns a page mention into its title and drops blocks the rich-text schema doesn't know (kompastView)", () => {
    const md = blocksToMarkdown([
      { type: "paragraph", content: [{ type: "text", text: "See ", styles: {} }, { type: "mention", props: { pageId: "p1", title: "Roadmap", icon: "" } }] },
      { type: "kompastView", props: { boardId: "b1", viewId: "v1", projectKey: "KPT" } },
      { type: "paragraph", content: "After" },
    ]);
    expect(md).toContain("See Roadmap");
    expect(md).toContain("After");
    expect(md).not.toContain("kompastView");
  });
});

describe("translateContent", () => {
  afterEach(() => vi.mocked(streamAiCompletion).mockReset());

  it("translates a long page chunk by chunk, in order", async () => {
    const seen: string[] = [];
    vi.mocked(streamAiCompletion).mockImplementation(async (req, onDelta) => {
      const text = (req as { text: string }).text;
      seen.push(text);
      onDelta(text.toUpperCase());
    });
    const paragraphs = Array.from({ length: 4 }, (_, i) => ({ type: "paragraph", content: `${String(i)}${"w".repeat(2_500)}` }));
    const blocks = await translateContent(paragraphs, "English");
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((t) => t.length <= 6_000)).toBe(true);
    expect(blocks.map((b) => (b.content as { text: string }[])[0]!.text[0])).toEqual(["0", "1", "2", "3"]);
  });
});
