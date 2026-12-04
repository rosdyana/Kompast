import "@blocknote/core/style.css";
import "@blocknote/shadcn/style.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs, type PartialBlock } from "@blocknote/core";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/shadcn";
import { useTheme } from "@kompast/ui/theme";
import { cn } from "@/lib/cn";
import { issueMentionInlineSpec } from "@/components/shared/IssueMentionInlineContent";
import { userMentionInlineSpec } from "@/components/shared/UserMentionInlineContent";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see LiteEditor.tsx's identical schema cast.
/** Exported so the headless translation editor (lib/translate-content.ts) uses the same node types. */
export const richTextSchema = BlockNoteSchema.create({
  blockSpecs: defaultBlockSpecs,
  inlineContentSpecs: { ...defaultInlineContentSpecs, issueMention: issueMentionInlineSpec as any, userMention: userMentionInlineSpec as any },
});

export function normalizeToBlocks(json: unknown): PartialBlock[] | undefined {
  if (json == null) return undefined;
  if (Array.isArray(json)) return json.length > 0 ? (json as PartialBlock[]) : undefined;
  if (typeof json === "object" && "text" in json && typeof (json as { text?: unknown }).text === "string") {
    const text = (json as { text: string }).text;
    if (!text) return undefined;
    return [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }] as PartialBlock[];
  }
  return undefined;
}

type InlineLike = { type?: string; text?: string; content?: unknown; props?: Record<string, unknown> };

/** Plain text of one block's inline content. Table or other non-array content yields "". */
function inlineText(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return (items as InlineLike[])
    .map((item) => {
      if (item.type === "text") return item.text ?? "";
      if (item.type === "link") return inlineText(item.content);
      if (item.type === "userMention") return `@${String(item.props?.name ?? "")}`;
      if (item.type === "issueMention") return `${String(item.props?.projectKey ?? "")}-${String(item.props?.keySeq ?? "")} ${String(item.props?.title ?? "")}`;
      return "";
    })
    .join("");
}

/** One line of plain text per block, depth-first through `children`. */
function blockLines(blocks: PartialBlock[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    lines.push(inlineText((block as { content?: unknown }).content));
    const children = (block as { children?: PartialBlock[] }).children;
    if (Array.isArray(children)) lines.push(...blockLines(children));
  }
  return lines;
}

/** The actual BlockNote editor. Only mounted once the wrapper is near the viewport (see RichTextView). */
function MountedRichText({ blocks, contentKey }: { blocks: PartialBlock[]; contentKey: string }) {
  const { theme } = useTheme();
  // Remounts the underlying editor instance whenever `contentKey` changes: `useCreateBlockNote`'s `initialContent`
  // is only consumed once, at editor-creation time, so a content-derived dependency keeps the view in sync.
  const editor = useCreateBlockNote({ schema: richTextSchema, initialContent: blocks }, [contentKey]);
  return <BlockNoteView editor={editor} editable={false} theme={theme} className="kp-lite-editor kp-lite-editor-readonly" />;
}

/**
 * Read-only render for stored rich-text content. Handles both shapes it
 * might be in: a legacy `{text: string}` object (everything written
 * before this pass) or a real `Block[]` array (anything written by
 * `LiteEditor` going forward).
 *
 * The full BlockNote editor is mounted lazily: until the wrapper nears the
 * viewport, a plain-text placeholder is rendered instead. A 40-comment thread
 * would otherwise mount 40 ProseMirror editors up front.
 *
 * The editor remounts whenever `content` changes, keyed on `JSON.stringify(content)`
 * (see MountedRichText) — that is what keeps the view in sync after e.g. a comment
 * edit reloads page data with new content.
 */
export function RichTextView({ content, className }: { content: unknown; className?: string }) {
  const blocks = normalizeToBlocks(content);
  const hasBlocks = blocks !== undefined;
  const contentKey = useMemo(() => JSON.stringify(content ?? null), [content]);
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (visible || !hasBlocks) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasBlocks, visible]);

  if (!blocks) return null;
  return (
    // See LiteEditor's identical wrapper for why: BlockNoteView copies its
    // own `className` prop onto a second, normally-invisible internal
    // portal div, not just its real container — visual chrome belongs on
    // a wrapper, never passed straight through as BlockNoteView's own
    // className.
    <div ref={ref} className={cn("[&_.bn-container]:bg-transparent! [&_.bn-editor]:bg-transparent!", className)}>
      {visible ? (
        <MountedRichText blocks={blocks} contentKey={contentKey} />
      ) : (
        blockLines(blocks).map((line, i) => (
          <p key={i} className={cn("whitespace-pre-wrap text-[14px] leading-[1.55] text-text", i > 0 && "mt-1.5")}>
            {line}
          </p>
        ))
      )}
    </div>
  );
}
