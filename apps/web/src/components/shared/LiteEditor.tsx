import "@blocknote/core/style.css";
import "@blocknote/shadcn/style.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs, type Block, type PartialBlock } from "@blocknote/core";
import { useCreateBlockNote, SuggestionMenuController } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/shadcn";
import { Smile } from "lucide-react";
import { Popover } from "@kompast/ui/Popover";
import { useTheme } from "@kompast/ui/theme";
import { EmojiPicker } from "@/components/shared/EmojiPicker";
import { issueMentionInlineSpec } from "@/components/shared/IssueMentionInlineContent";
import { userMentionInlineSpec } from "@/components/shared/UserMentionInlineContent";
import { searchWorkspaceFn } from "@/lib/server-fns/search";
import { useBlockNoteDictionary } from "@/lib/blocknote-dictionary";
import { handleImagePaste, reportingUpload } from "@/lib/editor-image-upload";
import { useToast } from "@kompast/ui/Toast";
import { useTranslation } from "@kompast/i18n";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see docs/Editor.tsx's identical cast: TS's
// structural check on mixed-shape inline content spec records rejects this merge even though it's exactly
// BlockNote's own documented pattern.
const schema = BlockNoteSchema.create({
  blockSpecs: defaultBlockSpecs,
  inlineContentSpecs: { ...defaultInlineContentSpecs, issueMention: issueMentionInlineSpec as any, userMention: userMentionInlineSpec as any },
});

export interface LiteEditorProps {
  initialContent?: PartialBlock[];
  onChange: (blocks: Block[]) => void;
  autoFocus?: boolean;
  className?: string;
  /** Shown as ghost text while the document is a single empty paragraph. */
  placeholder?: string;
  /** Shows the emoji button in the bottom-right corner. Pass false where it doesn't fit. Default true. */
  emojiButton?: boolean;
  /** Uploads a pasted/dropped image and returns its URL. Unset: images can't be added (the editor behaves as before). */
  uploadImage?: (file: File) => Promise<string>;
}

/**
 * A plain, non-collaborative BlockNote editor — no Yjs, no Hocuspocus,
 * unlike apps/web/src/components/docs/Editor.tsx's DocEditor. Used for
 * issue descriptions and comment/reply bodies, where a single field
 * doesn't need live multi-user collaboration.
 *
 * `placeholder` goes through the supported `dictionary` route (the
 * top-level `placeholders` option is `@deprecated, provide placeholders
 * via dictionary instead` in the installed `@blocknote/core` v0.54.0
 * source) rather than that deprecated prop — merged onto BlockNote's own
 * locale dictionary (see useBlockNoteDictionary) so slash-menu labels etc. stay at their defaults, only
 * `placeholders.default`/`emptyDocument` are overridden.
 */
export function LiteEditor({ initialContent, onChange, autoFocus, className, placeholder, emojiButton = true, uploadImage }: LiteEditorProps) {
  const { theme } = useTheme();
  const { t } = useTranslation("common");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const emojiButtonRef = useRef<HTMLButtonElement>(null);
  const { locale, dictionary: base } = useBlockNoteDictionary();
  const dictionary = useMemo(
    () => (placeholder ? { ...base, placeholders: { ...base.placeholders, default: placeholder, emptyDocument: placeholder } } : base),
    [base, placeholder],
  );
  const toast = useToast();
  const upload = uploadImage
    ? reportingUpload(uploadImage, (err) => toast.show({ tone: "error", title: t("imageUploadFailed"), description: err instanceof Error ? err.message : undefined }))
    : undefined;
  const editor = useCreateBlockNote(
    {
      schema,
      initialContent: initialContent && initialContent.length > 0 ? initialContent : undefined,
      dictionary,
      ...(upload
        ? {
            uploadFile: upload,
            pasteHandler: ({ event, editor: ed, defaultPasteHandler }: { event: ClipboardEvent; editor: unknown; defaultPasteHandler: () => boolean | undefined }) =>
              handleImagePaste(event, ed, upload) || defaultPasteHandler(),
          }
        : {}),
    },
    [locale],
  );

  // BlockNoteView's own autoFocus doesn't reliably land when the editor
  // mounts after a click (e.g. an expanding comment box) — without this,
  // focus stays on <body> and the first keystrokes hit global shortcuts.
  useEffect(() => {
    if (!autoFocus) return;
    const id = requestAnimationFrame(() => editor.focus());
    return () => cancelAnimationFrame(id);
  }, [editor, autoFocus]);

  useEffect(() => {
    // ed.document is typed against this file's own (issueMention/userMention-extended)
    // schema, which isn't structurally assignable to the generic default `Block[]` the
    // onChange prop is typed with — safe to bridge through `unknown` since every caller
    // only ever treats these as plain JSON to store/serialize, never by BlockNote type.
    const unsubscribe = editor.onChange((ed) => onChange(ed.document as unknown as Block[]));
    return unsubscribe;
  }, [editor, onChange]);

  return (
    // `className` carries visual chrome (border/background/padding/
    // min-height), not just layout, so it can't be forwarded straight into
    // BlockNoteView's own `className` prop: BlockNoteView copies that exact
    // string onto TWO elements — its real container and a separate,
    // normally-invisible "portal" div it mounts floating menus into
    // (`editor.portalElement.className = mergeCSSClasses(..., className ||
    // "")` in @blocknote/react's BlockNoteView.tsx) — so the portal div
    // rendered as a second, empty, bordered/padded box sitting right next
    // to the real editor. Wrapping it here instead keeps that chrome on
    // one element; BlockNoteView itself only ever gets the bare
    // "kp-lite-editor" marker class both copies already share harmlessly.
    <div className={`relative ${className ?? ""}`}>
      <BlockNoteView
        editor={editor}
        editable
        theme={theme}
        autoFocus={autoFocus}
        className={`kp-lite-editor [&_.bn-editor]:bg-transparent!${emojiButton ? " [&_.bn-editor]:pr-7!" : ""}`}
      >
        <SuggestionMenuController
          triggerCharacter="@"
          getItems={async (query) => {
            if (query.trim().length < 2) return [];
            const { people, issues } = await searchWorkspaceFn({ data: query });
            return [
              ...people.map((p) => ({
                title: p.name,
                subtext: p.email,
                group: t("mentionGroupPeople"),
                onItemClick: () => editor.insertInlineContent([{ type: "userMention", props: { userId: p.id, name: p.name } }, " "] as any),
              })),
              ...issues.map((i) => ({
                title: `${i.projectKey}-${i.keySeq}`,
                subtext: i.title,
                group: t("mentionGroupIssues"),
                onItemClick: () =>
                  editor.insertInlineContent(
                    [{ type: "issueMention", props: { issueId: i.id, projectKey: i.projectKey, keySeq: String(i.keySeq), teamId: i.teamId ?? "", title: i.title } }, " "] as any,
                  ),
              })),
            ];
          }}
        />
      </BlockNoteView>
      {emojiButton && (
        <>
          <button
            ref={emojiButtonRef}
            type="button"
            onClick={() => setEmojiOpen((open) => !open)}
            aria-label={t("insertEmoji")}
            title={t("insertEmoji")}
            className="absolute right-1.5 bottom-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[6px] text-text-3 hover:bg-surface-3 hover:text-text"
          >
            <Smile size={15} />
          </button>
          <Popover
            open={emojiOpen}
            onClose={() => setEmojiOpen(false)}
            anchorRef={emojiButtonRef}
            placement="bottom-end"
            width={320}
            ariaLabel={t("insertEmoji")}
          >
            <EmojiPicker
              onClose={() => setEmojiOpen(false)}
              onSelect={(emoji) => {
                setEmojiOpen(false);
                // ProseMirror keeps the last selection, so this lands at the cursor.
                editor.focus();
                editor.insertInlineContent([emoji] as any);
              }}
            />
          </Popover>
        </>
      )}
    </div>
  );
}
