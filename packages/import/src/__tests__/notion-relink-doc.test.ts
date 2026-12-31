import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { blocksToYDocState, yDocStateToBlocks } from "@kompast/editor";
import { DOC_FRAGMENT, findNotionLinkIds, pageMentionIds, relinkNotionLinks, type RelinkTarget } from "@kompast/core/notion-relink-doc";

/**
 * The relink edit on real BlockNote documents (built with the same
 * blocksToYDocState the importers use, so the marks and nodes have the shape
 * stored pages have), read back through the editor schema.
 */

const A = "2388fca69d60814a94fbd146666634df";
const B = "3808fca69d60805f900bc6430e1838ea";
const UNKNOWN = "11111111111141118111111111111111";
const dashed = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

const targets = new Map<string, RelinkTarget>([
  [dashed(A), { pageId: "page_a", title: "Engineering Guideline", icon: "🤖" }],
  [dashed(B), { pageId: "page_b", title: "Automation List", icon: null }],
]);

const text = (t: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: t, styles });
const link = (href: string, ...content: unknown[]) => ({ type: "link", href, content });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });

function docOf(blocks: unknown[]): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, blocksToYDocState(blocks));
  return doc;
}

function relink(doc: Y.Doc): number {
  let replaced = 0;
  doc.transact(() => {
    replaced = relinkNotionLinks(doc.getXmlFragment(DOC_FRAGMENT), targets);
  });
  return replaced;
}

function contentOf(doc: Y.Doc): any[] {
  return yDocStateToBlocks(Y.encodeStateAsUpdate(doc));
}

describe("relinkNotionLinks", () => {
  it("replaces a link in the middle of a sentence and keeps the text around it", () => {
    const doc = docOf([paragraph(text("See the "), link(`https://www.notion.so/${A}`, text("guide")), text(" before you start."))]);
    expect(findNotionLinkIds(doc.getXmlFragment(DOC_FRAGMENT))).toEqual([dashed(A)]);
    expect(relink(doc)).toBe(1);
    expect(contentOf(doc)[0].content).toEqual([
      { type: "text", text: "See the ", styles: {} },
      { type: "mention", props: { pageId: "page_a", title: "Engineering Guideline", icon: "🤖" } },
      { type: "text", text: " before you start.", styles: {} },
    ]);
  });

  it("turns a partly bold link into one mention and keeps the formatting after it", () => {
    const doc = docOf([
      paragraph(link(`https://app.notion.com/p/Engineering-Guideline-${A}`, text("Eng ", { bold: true }), text("Guide")), text("after", { italic: true })),
    ]);
    expect(relink(doc)).toBe(1);
    expect(contentOf(doc)[0].content).toEqual([
      { type: "mention", props: { pageId: "page_a", title: "Engineering Guideline", icon: "🤖" } },
      { type: "text", text: "after", styles: { italic: true } },
    ]);
  });

  it("replaces several links in one run, in order, and leaves unknown and other links alone", () => {
    const doc = docOf([
      paragraph(
        link(`https://www.notion.so/${A}`, text("one")),
        text(", "),
        link(`https://www.notion.so/${UNKNOWN}`, text("missing")),
        text(", "),
        link("https://example.com/docs", text("web")),
        text(" and "),
        link(`https://www.notion.so/acme/Automation-List-${B}`, text("two")),
      ),
    ]);
    expect(findNotionLinkIds(doc.getXmlFragment(DOC_FRAGMENT)).sort()).toEqual([dashed(A), dashed(B), dashed(UNKNOWN)].sort());
    expect(relink(doc)).toBe(2);
    const content = contentOf(doc)[0].content;
    expect(content.map((n: any) => n.type)).toEqual(["mention", "text", "link", "text", "link", "text", "mention"]);
    expect(content[0].props.pageId).toBe("page_a");
    expect(content[2]).toMatchObject({ href: `https://www.notion.so/${UNKNOWN}` });
    expect(content[4]).toMatchObject({ href: "https://example.com/docs" });
    expect(content[6].props.pageId).toBe("page_b");
    expect(findNotionLinkIds(doc.getXmlFragment(DOC_FRAGMENT))).toEqual([dashed(UNKNOWN)]);
  });

  it("reaches links in nested blocks and table cells", () => {
    const doc = docOf([
      { type: "bulletListItem", content: [text("parent")], children: [paragraph(link(`https://www.notion.so/${A}`, text("child")))] },
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: [[link(`https://www.notion.so/${B}`, text("cell"))], [text("plain")]] }],
        },
      },
    ]);
    expect(relink(doc)).toBe(2);
    const blocks = contentOf(doc);
    expect(blocks[0].children[0].content[0]).toMatchObject({ type: "mention", props: { pageId: "page_a" } });
    const cell = blocks[1].content.rows[0].cells[0];
    expect((Array.isArray(cell) ? cell : cell.content)[0]).toMatchObject({ type: "mention", props: { pageId: "page_b" } });
    expect(pageMentionIds(doc.getXmlFragment(DOC_FRAGMENT)).sort()).toEqual(["page_a", "page_b"]);
  });

  it("changes nothing the second time", () => {
    const doc = docOf([paragraph(text("x "), link(`https://www.notion.so/${A}`, text("guide")))]);
    expect(relink(doc)).toBe(1);
    const before = Y.encodeStateVector(doc);
    expect(relink(doc)).toBe(0);
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });

  it("merges with a concurrent edit made elsewhere in the same paragraph", () => {
    const doc = docOf([paragraph(text("Start "), link(`https://www.notion.so/${A}`, text("guide")), text(" end"))]);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    // Someone else types at the end of the paragraph while the relink runs.
    const otherText = other.getXmlFragment(DOC_FRAGMENT).get(0) as Y.XmlElement;
    const paragraphText = (((otherText.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0)) as Y.XmlText;
    paragraphText.insert(paragraphText.length, "!");
    relink(doc);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    expect(contentOf(doc)).toEqual(contentOf(other));
    const content = contentOf(doc)[0].content;
    expect(content.some((n: any) => n.type === "mention")).toBe(true);
    expect(content.map((n: any) => n.text ?? "").join("")).toContain("!");
  });
});
