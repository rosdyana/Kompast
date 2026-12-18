import "@blocknote/core/style.css";
import "@blocknote/shadcn/style.css";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import { filterSuggestionItems } from "@blocknote/core/extensions";
import {
  useCreateBlockNote,
  SuggestionMenuController,
  SideMenuController,
  getDefaultReactSlashMenuItems,
  FormattingToolbar,
  FormattingToolbarController,
  getFormattingToolbarItems,
} from "@blocknote/react";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteView } from "@blocknote/shadcn";
import { useBlockNoteDictionary } from "@/lib/blocknote-dictionary";
import { useTranslation } from "@kompast/i18n";
import { useTheme } from "@kompast/ui/theme";
import { VersionHistory } from "./VersionHistory";
import { PageIcon } from "./DocsTree";
import { kompastViewBlockSpec } from "./KompastViewBlock";
import { databaseViewBlockSpec, DatabaseViewPickerDialog } from "./DatabaseViewBlock";
import { DocEditorContext, KompastSideMenu } from "./TableConvertMenu";
import { createDatabaseFn } from "@/lib/server-fns/databases";
import { mermaidCodeBlockSpec } from "./mermaid-code-block";
import { mentionInlineSpec } from "./MentionInlineContent";
import { issueMentionInlineSpec } from "@/components/shared/IssueMentionInlineContent";
import { userMentionInlineSpec } from "@/components/shared/UserMentionInlineContent";
import { resolveIssueRefFn, searchWorkspaceFn } from "@/lib/server-fns/search";
import { parseIssueUrl } from "@/lib/issue-link";
import { handleImagePaste, reportingUpload, uploadPageImage } from "@/lib/editor-image-upload";
import { useToast } from "@kompast/ui/Toast";
import { listPageTreeFn, linkPageMentionFn, notifyPageMentionFn, createIssueFromDocLineFn } from "@/lib/server-fns/pages";
import { streamAiCompletion } from "@/lib/ai-stream-client";
import { AiSelectionDialog, AiToolbarButton, type AiSelectionCapture } from "./AiSelectionAssist";

type DocAiMode = "continue" | "improve" | "shorten" | "expand" | "summarize" | "translate";
type TFunction = ReturnType<typeof useTranslation>["t"];

/**
 * The slash-menu AI actions: always insert the result as new block(s) right
 * after the current one, never rewriting the user's text in place. The
 * in-place path is the selection toolbar's ✨ button (AiSelectionAssist.tsx),
 * which previews the result in a dialog and only replaces on an explicit click.
 */
async function runDocAiAction(editor: ReturnType<typeof useCreateBlockNote>, t: TFunction, mode: DocAiMode, targetLanguage?: string) {
  const currentBlock = editor.getTextCursorPosition().block;

  const sourceBlocks = mode === "continue" ? editor.document.slice(0, editor.document.findIndex((b: { id: string }) => b.id === currentBlock.id) + 1) : [currentBlock];
  const sourceText = editor.blocksToMarkdownLossy(sourceBlocks.length ? sourceBlocks : [currentBlock]);
  if (!sourceText.trim()) return;

  const [placeholder] = editor.insertBlocks([{ type: "paragraph", content: t("editor.aiWritingPlaceholder") }], currentBlock, "after");
  if (!placeholder) return;

  let accumulated = "";
  try {
    await streamAiCompletion({ feature: "doc", action: mode, text: sourceText, targetLanguage }, (delta) => {
      accumulated += delta;
    });
  } catch (err) {
    editor.updateBlock(placeholder.id, { content: t("editor.aiFailedPrefix", { message: err instanceof Error ? err.message : t("editor.unknownError") }) });
    return;
  }

  const resultBlocks = editor.tryParseMarkdownToBlocks(accumulated);
  editor.replaceBlocks([placeholder.id], resultBlocks.length ? resultBlocks : [{ type: "paragraph", content: accumulated }]);
}

function aiSlashItems(t: TFunction): { title: string; mode: DocAiMode; targetLanguage?: string; aliases: string[] }[] {
  return [
    { title: t("editor.aiContinue"), mode: "continue", aliases: ["ai", "continue", "lanjutkan"] },
    { title: t("editor.aiImprove"), mode: "improve", aliases: ["ai", "improve", "perbaiki"] },
    { title: t("editor.aiShorten"), mode: "shorten", aliases: ["ai", "shorten", "perpendek"] },
    { title: t("editor.aiExpand"), mode: "expand", aliases: ["ai", "expand", "perpanjang"] },
    { title: t("editor.aiSummarize"), mode: "summarize", aliases: ["ai", "summarize", "ringkas"] },
    { title: t("editor.aiTranslateToEnglish"), mode: "translate", targetLanguage: "English", aliases: ["ai", "translate", "terjemah", "inggris"] },
    { title: t("editor.aiTranslateToIndonesian"), mode: "translate", targetLanguage: "Indonesian", aliases: ["ai", "translate", "terjemah", "indonesia"] },
    { title: t("editor.aiTranslateToTraditionalChinese"), mode: "translate", targetLanguage: "Traditional Chinese (Taiwan)", aliases: ["ai", "translate", "terjemah", "tionghoa", "mandarin", "chinese"] },
  ];
}

// Collaborator cursor colors: distinct from each other but muted to sit with
// the low-chroma palette (eye-comfort rule), not neon.
const CURSOR_COLORS = ["#d27a6e", "#cf9551", "#bba55a", "#6ea878", "#56a39b", "#6b93d4", "#9280cf", "#c77ba6"];

function colorForUser(userId: string) {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  return CURSOR_COLORS[Math.abs(hash) % CURSOR_COLORS.length]!;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see KompastViewBlock.tsx: TS's structural check on
// mixed-shape BlockSpecs records rejects this merge even though it's exactly BlockNote's own documented pattern.
const schema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, codeBlock: mermaidCodeBlockSpec as any, kompastView: kompastViewBlockSpec() as any, databaseView: databaseViewBlockSpec() as any },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mention: mentionInlineSpec as any,
    issueMention: issueMentionInlineSpec as any,
    userMention: userMentionInlineSpec as any,
  },
});

/** The slice of the BlockNote editor the doc page drives directly. */
export interface DocEditorHandle {
  document: unknown[];
  replaceBlocks(blocksToRemove: unknown[], blocksToInsert: unknown[]): void;
  focus(): void;
  setTextCursorPosition?(block: unknown, placement?: "start" | "end"): void;
}

function blockPlainText(block: { content?: unknown }): string {
  const content = Array.isArray(block.content) ? block.content : [];
  return content.map((c: any) => (c.type === "text" ? c.text : "")).join("").trim();
}

type DocEditorProps = {
  pageId: string;
  collabToken: string;
  collabWsUrl: string;
  canEdit: boolean;
  userId: string;
  userName: string;
  /** Render the inline "History" button above the editor (embedded uses). The full doc page puts history in its ⋯ menu instead. */
  historyButton?: boolean;
  /** Hands the live editor to the page (title Enter → focus, version restore from the ⋯ menu). */
  onEditorReady?: (editor: DocEditorHandle) => void;
  /** A short editor (a database's description) instead of the full-page 40vh minimum. */
  compact?: boolean;
};

/**
 * Owns the Hocuspocus connection's lifecycle in an effect (create on
 * mount/page change, destroy in cleanup) and only then mounts the editor.
 * It used to live in a useMemo destroyed by an effect cleanup: any effect
 * re-run (dev StrictMode double-invoke, HMR) destroyed the provider while
 * the memo kept handing back the dead instance, so edits silently never
 * reached apps/collab. It was also keyed on the collab token, which is
 * re-signed on every loader run — every router.invalidate() (a comment, a
 * favorite, a title save) tore down and reconnected the Yjs session,
 * dropping the caret and undo history. Now the provider lives for the
 * page and the freshest token is assigned onto its configuration, used on
 * the next (re)authentication. It must stay a plain string: the
 * function-form `token` option did not authenticate against apps/collab
 * (verified: edits were never stored).
 */
export function DocEditor(props: DocEditorProps) {
  const { pageId, collabToken, collabWsUrl } = props;
  const tokenRef = useRef(collabToken);
  tokenRef.current = collabToken;
  const [provider, setProvider] = useState<HocuspocusProvider | null>(null);

  useEffect(() => {
    const p = new HocuspocusProvider({ url: collabWsUrl, name: pageId, document: new Y.Doc(), token: tokenRef.current });
    setProvider(p);
    return () => {
      setProvider(null);
      p.destroy();
    };
  }, [pageId, collabWsUrl]);

  useEffect(() => {
    // Assign, don't call setConfiguration(): without a websocketProvider
    // argument that method builds a second, misconfigured socket.
    if (provider) provider.configuration.token = collabToken;
  }, [provider, collabToken]);

  if (!provider) return <div className={props.compact ? "kp-doc min-h-[3rem]" : "kp-doc min-h-[40vh]"} />;
  return <CollabEditor key={`${pageId}`} provider={provider} {...props} />;
}

function CollabEditor({
  provider,
  pageId,
  canEdit,
  userId,
  userName,
  historyButton = true,
  onEditorReady,
  compact = false,
}: DocEditorProps & { provider: HocuspocusProvider }) {
  const { t } = useTranslation("docs");
  const { t: tCommon } = useTranslation("common");
  const { theme } = useTheme();
  const { locale, dictionary } = useBlockNoteDictionary();
  const toast = useToast();
  const router = useRouter();
  const [aiCapture, setAiCapture] = useState<AiSelectionCapture | null>(null);
  // The block a "Database view" slash command was issued from; the picker inserts after it.
  const [dbPickerAnchor, setDbPickerAnchor] = useState<string | null>(null);
  const uploadContentImage = reportingUpload(
    (file) => uploadPageImage(pageId, file, "content"),
    (err) => toast.show({ tone: "error", title: tCommon("imageUploadFailed"), description: err instanceof Error ? err.message : undefined }),
  );

  const editor = useCreateBlockNote(
    withCollaboration({
      dictionary,
      // File drop and the file panel's Upload tab go through BlockNote's uploadFile; this is the paste path.
      ...(canEdit ? { uploadFile: uploadContentImage } : {}),
      pasteHandler: ({ event, editor: ed, defaultPasteHandler }) => {
        // A pasted image file uploads into the page. Checked first: "Copy image" also carries text/html, which BlockNote would paste instead.
        if (handleImagePaste(event, ed, uploadContentImage)) return true;
        // A pasted link to one of this instance's issues becomes an issue chip. Anything else pastes normally.
        const text = event.clipboardData?.getData("text/plain") ?? "";
        const ref = parseIssueUrl(text, window.location.origin);
        if (!ref) return defaultPasteHandler();
        const href = text.trim();
        // Resolved on the server under the reader's own visibility: an issue they can't see stays a plain link.
        resolveIssueRefFn({ data: ref })
          .then((issue) => {
            ed.insertInlineContent(
              (issue
                ? [{ type: "issueMention", props: { issueId: issue.issueId, projectKey: issue.projectKey, keySeq: String(issue.keySeq), teamId: issue.teamId ?? "", title: issue.title } }, " "]
                : [{ type: "link", href, content: href }]) as any,
            );
          })
          .catch(() => ed.insertInlineContent([{ type: "link", href, content: href }] as any));
        return true;
      },
      // Cast: see the note above `schema` — same dual-instance friction, this
      // time between BlockNoteSchema and the CustomBlockNoteSchema type
      // withCollaboration's own resolved @blocknote/core copy expects.
      schema: schema as any,
      collaboration: {
        provider: { awareness: provider.awareness ?? undefined },
        fragment: provider.document.getXmlFragment("document-store"),
        user: { id: userId, name: userName, color: colorForUser(userId) },
      },
    }),
    [provider, locale],
  );

  useEffect(() => {
    onEditorReady?.(editor as unknown as DocEditorHandle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  async function insertInlineDatabase() {
    const currentBlock = editor.getTextCursorPosition().block;
    try {
      const created = await createDatabaseFn({ data: { parentPageId: pageId } });
      editor.insertBlocks([{ type: "databaseView", props: { databasePageId: created.pageId, viewId: created.viewId } }] as any, currentBlock, "after");
      void router.invalidate(); // the new database is a child page: refresh the sidebar tree
    } catch (err) {
      toast.show({ tone: "error", title: t("databaseBlock.createFailed"), description: err instanceof Error ? err.message : undefined });
    }
  }

  return (
    <DocEditorContext.Provider value={{ pageId, canEdit }}>
    <div className="kp-doc">
      {canEdit && historyButton && (
        <div className="mb-2 flex justify-end">
          <VersionHistory pageId={pageId} editor={editor} />
        </div>
      )}
      <BlockNoteView editor={editor} editable={canEdit} theme={theme} slashMenu={false} sideMenu={false} formattingToolbar={false} className={compact ? "min-h-[3rem] pb-2 pt-1" : "min-h-[40vh] pb-8 pt-1"}>
        <FormattingToolbarController
          formattingToolbar={() => (
            <FormattingToolbar>
              {canEdit && <AiToolbarButton key="ai" onOpen={setAiCapture} />}
              {getFormattingToolbarItems()}
            </FormattingToolbar>
          )}
        />
        {canEdit && <SideMenuController sideMenu={KompastSideMenu} />}
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) =>
            filterSuggestionItems(
              [
                ...getDefaultReactSlashMenuItems(editor),
                {
                  title: t("editor.kanbanTableSlashItem"),
                  onItemClick: () => {
                    const currentBlock = editor.getTextCursorPosition().block;
                    editor.insertBlocks([{ type: "kompastView" }], currentBlock, "after");
                  },
                  aliases: ["kanban", "board", "tabel", "table", "view"],
                  group: "Kompast",
                },
                {
                  title: t("databaseBlock.slashItem"),
                  onItemClick: () => setDbPickerAnchor(editor.getTextCursorPosition().block.id),
                  aliases: ["database", "db", "view", "tabel", "table", "filter"],
                  group: "Kompast",
                },
                {
                  title: t("databaseBlock.newInlineSlashItem"),
                  onItemClick: () => void insertInlineDatabase(),
                  aliases: ["database", "db", "inline", "new", "baru", "table", "tabel"],
                  group: "Kompast",
                },
                {
                  title: t("editor.diagramSlashItem"),
                  onItemClick: () => {
                    const currentBlock = editor.getTextCursorPosition().block;
                    editor.insertBlocks(
                      [{ type: "codeBlock", props: { language: "mermaid" }, content: "flowchart TD\n  A[Start] --> B[Done]" }] as any,
                      currentBlock,
                      "after",
                    );
                  },
                  aliases: ["diagram", "mermaid", "flowchart", "chart", "sequence", "bagan"],
                  group: "Kompast",
                },
                {
                  title: t("editor.createIssueSlashItem"),
                  onItemClick: async () => {
                    const currentBlock = editor.getTextCursorPosition().block;
                    const title = blockPlainText(currentBlock);
                    if (!title) return;
                    const originalContent = currentBlock.content;
                    editor.updateBlock(currentBlock.id, { content: t("editor.creatingIssueEllipsis") } as any);
                    try {
                      const created = await createIssueFromDocLineFn({ data: { pageId, title } });
                      editor.updateBlock(currentBlock.id, {
                        content: [{ type: "issueMention", props: { issueId: created.issueId, projectKey: created.projectKey, keySeq: created.keySeq, teamId: created.teamId ?? "", title } }],
                      } as any);
                    } catch (err) {
                      editor.updateBlock(currentBlock.id, { content: originalContent } as any);
                      editor.insertBlocks(
                        [{ type: "paragraph", content: t("editor.createIssueFailedPrefix", { message: err instanceof Error ? err.message : t("editor.unknownError") }) }] as any,
                        currentBlock,
                        "after",
                      );
                    }
                  },
                  aliases: ["issue", "task", "tugas", "buatissue"],
                  group: "Kompast",
                },
                ...aiSlashItems(t).map((item) => ({
                  title: item.title,
                  onItemClick: () => runDocAiAction(editor, t, item.mode, item.targetLanguage),
                  aliases: item.aliases,
                  group: "AI",
                })),
              ],
              query,
            )
          }
        />
        <SuggestionMenuController
          triggerCharacter="@"
          getItems={async (query) => {
            // People and issues first (once the query is 2+ characters, like LiteEditor), then pages.
            const found = query.trim().length >= 2 ? await searchWorkspaceFn({ data: query }) : { people: [], issues: [] };
            const people = found.people.map((p) => ({
                    title: p.name,
                    subtext: p.email,
                    group: tCommon("mentionGroupPeople"),
                    onItemClick: () => {
                      editor.insertInlineContent([{ type: "userMention", props: { userId: p.id, name: p.name } }, " "] as any);
                      // Fire-and-forget: a failed notification must not block typing. Core re-checks visibility.
                      notifyPageMentionFn({ data: { pageId, userId: p.id } }).catch(() => {});
                    },
                  }));
            const issues = found.issues.map((i) => ({
              title: `${i.projectKey}-${i.keySeq}`,
              subtext: i.title,
              group: tCommon("mentionGroupIssues"),
              onItemClick: () => {
                editor.insertInlineContent(
                  [{ type: "issueMention", props: { issueId: i.id, projectKey: i.projectKey, keySeq: String(i.keySeq), teamId: i.teamId ?? "", title: i.title } }, " "] as any,
                );
              },
            }));

            const { pages } = await listPageTreeFn();
            const lower = query.toLowerCase();
            const pageItems = pages
              .filter((p) => p.id !== pageId && (p.title || t("untitled")).toLowerCase().includes(lower))
              .slice(0, 8)
              .map((p) => ({
                title: p.title || t("untitled"),
                subtext: undefined,
                icon: <PageIcon icon={p.icon} size={16} type={p.type} />,
                group: tCommon("mentionGroupPages"),
                onItemClick: () => {
                  editor.insertInlineContent([
                    { type: "mention", props: { pageId: p.id, title: p.title || t("untitled"), icon: p.icon ?? "" } },
                    " ",
                  ] as any);
                  linkPageMentionFn({ data: { fromPageId: pageId, toPageId: p.id } });
                },
              }));
            return [...people, ...issues, ...pageItems];
          }}
        />
      </BlockNoteView>
      <AiSelectionDialog editor={editor as never} capture={aiCapture} onClose={() => setAiCapture(null)} />
      <DatabaseViewPickerDialog
        open={dbPickerAnchor !== null}
        onClose={() => setDbPickerAnchor(null)}
        onPick={(databasePageId, viewId) => {
          const anchor = dbPickerAnchor && editor.getBlock(dbPickerAnchor);
          const block = { type: "databaseView", props: { databasePageId, viewId } };
          if (anchor) editor.insertBlocks([block] as any, anchor, "after");
          else editor.insertBlocks([block] as any, editor.document[editor.document.length - 1]!, "after");
        }}
      />
    </div>
    </DocEditorContext.Provider>
  );
}
