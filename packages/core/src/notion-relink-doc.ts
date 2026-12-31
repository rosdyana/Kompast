import * as Y from "yjs";
import { notionIdFromUrl } from "./notion-url";

/**
 * Turns links to Notion pages inside a stored doc into Kompast page mentions,
 * as small Yjs edits on the live document. Pure (yjs only, no database), so
 * apps/collab runs it on the document it holds through its own subpath, the
 * same way it imports collab-token, without the core barrel.
 *
 * In a BlockNote doc a link is a `link` attribute (`{ href }`) on a run of an
 * XmlText, and a page mention is an empty `mention` XmlElement next to the
 * XmlText (attributes pageId, title, icon). A link is replaced by cutting its
 * XmlText after the link, inserting the mention, and carrying the rest of the
 * text, with its formatting, into a new XmlText after the mention. Nothing is
 * rebuilt or reapplied, so edits other people make at the same time merge as
 * usual.
 *
 * Nodes are told apart by shape (`toDelta`, `nodeName`), not instanceof: a
 * bundle can end up with two copies of yjs.
 */

export const DOC_FRAGMENT = "document-store";

export interface RelinkTarget {
  pageId: string;
  title: string;
  icon: string | null;
}

interface TextNode {
  toDelta(): DeltaOp[];
  delete(index: number, length: number): void;
  readonly length: number;
  parent: unknown;
}

interface ElementNode {
  nodeName: string;
  toArray(): unknown[];
  insert(index: number, content: unknown[]): void;
  delete(index: number, length?: number): void;
  getAttribute(name: string): unknown;
}

interface DeltaOp {
  insert: unknown;
  attributes?: Record<string, unknown>;
}

function isText(node: unknown): node is TextNode {
  return !!node && typeof (node as TextNode).toDelta === "function";
}

function isElement(node: unknown): node is ElementNode {
  return !!node && typeof (node as ElementNode).nodeName === "string" && typeof (node as ElementNode).toArray === "function";
}

function hasChildren(node: unknown): node is { toArray(): unknown[] } {
  return !!node && typeof (node as { toArray?: unknown }).toArray === "function";
}

function collectTexts(node: unknown, out: TextNode[]): void {
  if (isText(node)) {
    out.push(node);
    return;
  }
  if (hasChildren(node)) for (const child of node.toArray()) collectTexts(child, out);
}

function hrefOf(op: DeltaOp): string | null {
  const link = op.attributes?.link as { href?: unknown } | undefined;
  return typeof link?.href === "string" ? link.href : null;
}

function opLength(op: DeltaOp): number {
  return typeof op.insert === "string" ? op.insert.length : 1;
}

/** The Notion page ids that links in the doc point at (dashed, each once, in document order). */
export function findNotionLinkIds(fragment: Y.XmlFragment): string[] {
  const texts: TextNode[] = [];
  collectTexts(fragment, texts);
  const ids = new Set<string>();
  for (const text of texts) {
    for (const op of text.toDelta()) {
      const href = hrefOf(op);
      const id = href ? notionIdFromUrl(href) : null;
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

/** The page ids of every page mention in the doc, each once. */
export function pageMentionIds(fragment: Y.XmlFragment): string[] {
  const ids = new Set<string>();
  const walk = (node: unknown) => {
    if (isElement(node) && node.nodeName === "mention") {
      const pageId = node.getAttribute("pageId");
      if (typeof pageId === "string" && pageId) ids.add(pageId);
    }
    if (hasChildren(node) && !isText(node)) for (const child of node.toArray()) walk(child);
  };
  walk(fragment);
  return [...ids];
}

interface Segment {
  start: number;
  end: number;
  target: RelinkTarget;
}

/**
 * The runs of one XmlText to replace: consecutive ops linking to the same
 * Notion page are one segment, so a link that is partly bold becomes one
 * mention, not two.
 */
function segmentsOf(ops: DeltaOp[], targets: ReadonlyMap<string, RelinkTarget>): Segment[] {
  const segments: Segment[] = [];
  let offset = 0;
  let open: (Segment & { href: string }) | null = null;
  for (const op of ops) {
    const length = opLength(op);
    const href = hrefOf(op);
    const id = href ? notionIdFromUrl(href) : null;
    const target = id ? targets.get(id) : undefined;
    if (open && href === open.href && target) {
      open.end = offset + length;
    } else {
      if (open) segments.push(open);
      open = target && href ? { start: offset, end: offset + length, target, href } : null;
    }
    offset += length;
  }
  if (open) segments.push(open);
  return segments;
}

/** The ops of a delta from character `from` on. */
function deltaFrom(ops: DeltaOp[], from: number): DeltaOp[] {
  const out: DeltaOp[] = [];
  let offset = 0;
  for (const op of ops) {
    const length = opLength(op);
    if (offset + length <= from) {
      offset += length;
      continue;
    }
    if (offset >= from) out.push(op);
    else if (typeof op.insert === "string") out.push({ ...op, insert: op.insert.slice(from - offset) });
    offset += length;
  }
  return out;
}

/**
 * Replaces every link to a Notion page in `targets` with a mention of the
 * Kompast page. Run it inside one transaction (the caller's DirectConnection
 * transact, or doc.transact). Returns how many links it replaced.
 */
export function relinkNotionLinks(fragment: Y.XmlFragment, targets: ReadonlyMap<string, RelinkTarget>): number {
  if (targets.size === 0) return 0;
  const texts: TextNode[] = [];
  collectTexts(fragment, texts);
  let replaced = 0;
  for (const text of texts) {
    const ops = text.toDelta();
    const segments = segmentsOf(ops, targets);
    if (segments.length === 0) continue;
    const parent = text.parent;
    if (!isElement(parent)) continue;
    const index = parent.toArray().indexOf(text);
    if (index < 0) continue;
    // Last segment first: each cut leaves the earlier segments where they were, and each insert lands right after
    // this XmlText, ahead of what the later segments already put there.
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i]!;
      const nextStart = i + 1 < segments.length ? segments[i + 1]!.start : text.length;
      // The text after this link, up to the next replaced link (already cut off and moved after this XmlText).
      const between = trimDelta(deltaFrom(ops, segment.end), nextStart - segment.end);
      text.delete(segment.start, text.length - segment.start);
      const mention = new Y.XmlElement("mention");
      mention.setAttribute("pageId", segment.target.pageId);
      mention.setAttribute("title", segment.target.title);
      mention.setAttribute("icon", segment.target.icon ?? "");
      const inserted: unknown[] = [mention];
      let tail: Y.XmlText | null = null;
      if (between.length > 0) {
        tail = new Y.XmlText();
        inserted.push(tail);
      }
      parent.insert(index + 1, inserted);
      if (tail) tail.applyDelta(between);
      replaced++;
    }
    // A link at the very start leaves its XmlText empty: drop it rather than keep an empty run.
    if (text.length === 0) parent.delete(index, 1);
  }
  return replaced;
}

/** The first `length` characters of a delta. */
function trimDelta(ops: DeltaOp[], length: number): DeltaOp[] {
  const out: DeltaOp[] = [];
  let left = length;
  for (const op of ops) {
    if (left <= 0) break;
    const size = opLength(op);
    if (size <= left) {
      out.push(op);
      left -= size;
    } else if (typeof op.insert === "string") {
      out.push({ ...op, insert: op.insert.slice(0, left) });
      left = 0;
    }
  }
  return out;
}
