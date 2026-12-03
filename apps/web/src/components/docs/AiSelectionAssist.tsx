import { useEffect, useRef, useState } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import { useBlockNoteEditor, useComponentsContext } from "@blocknote/react";
import { Sparkles } from "lucide-react";
import { Dialog } from "@kompast/ui/Dialog";
import { Button } from "@kompast/ui/Button";
import { TextArea } from "@kompast/ui/Input";
import { useTranslation } from "@kompast/i18n";
import { streamAiCompletion, type AiStreamRequestBody } from "@/lib/ai-stream-client";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the doc editor's custom schema; this file only uses schema-independent APIs.
type AnyEditor = BlockNoteEditor<any, any, any>;
type DocRequest = Extract<AiStreamRequestBody, { feature: "doc" }>;
type AssistAction = Exclude<DocRequest["action"], "continue" | "summarize">;

/**
 * What the user had selected when they clicked the AI button. Captured up
 * front because the formatting toolbar (and the editor's focus) is gone by
 * the time the dialog acts on it.
 *
 * - "inline": the selection sits inside one paragraph (or table cell). The
 *   model is asked for bare text, and Replace swaps exactly [from, to).
 * - "blocks": the selection spans blocks. The whole selected blocks are sent
 *   as Markdown and Replace swaps those blocks.
 */
export interface AiSelectionCapture {
  mode: "inline" | "blocks";
  from: number;
  to: number;
  text: string;
  blockIds: string[];
  /** The selection holds @mention / issue chips or other non-text inline content, which come back as plain text. */
  hasChips: boolean;
}

function captureSelection(editor: AnyEditor): AiSelectionCapture | null {
  const { selection, doc } = editor.prosemirrorState;
  const { from, to, $from, $to } = selection;
  if (from === to) return null;
  let hasChips = false;
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline && !node.isText && node.type.name !== "hardBreak") hasChips = true;
  });
  if ($from.sameParent($to) && $from.parent.isTextblock) {
    const text = doc.textBetween(from, to, "\n");
    if (!text.trim()) return null;
    return { mode: "inline", from, to, text, blockIds: [editor.getTextCursorPosition().block.id], hasChips };
  }
  const blocks = editor.getSelection()?.blocks ?? [];
  if (blocks.length === 0) return null;
  const text = editor.blocksToMarkdownLossy(blocks);
  if (!text.trim()) return null;
  return { mode: "blocks", from, to, text, blockIds: blocks.map((b) => b.id), hasChips };
}

/** True while the captured text is still exactly what's in the doc, so Replace can't overwrite a collaborator's edit. */
function selectionUnchanged(editor: AnyEditor, capture: AiSelectionCapture): boolean {
  if (capture.mode === "inline") {
    const { doc } = editor.prosemirrorState;
    if (capture.to > doc.content.size) return false;
    return doc.textBetween(capture.from, capture.to, "\n") === capture.text;
  }
  const blocks = capture.blockIds.map((id) => editor.getBlock(id));
  if (blocks.some((b) => !b)) return false;
  return editor.blocksToMarkdownLossy(blocks as NonNullable<(typeof blocks)[number]>[]) === capture.text;
}

/** The ✨ button in the selection toolbar. It only captures the selection; the dialog lives in the editor, which outlives the toolbar. */
export function AiToolbarButton({ onOpen }: { onOpen: (capture: AiSelectionCapture) => void }) {
  const { t } = useTranslation("docs");
  const editor = useBlockNoteEditor() as AnyEditor;
  const Components = useComponentsContext()!;
  return (
    <Components.FormattingToolbar.Button
      mainTooltip={t("aiAssist.button")}
      label={t("aiAssist.button")}
      icon={<Sparkles size={16} strokeWidth={1.9} />}
      onClick={() => {
        const capture = captureSelection(editor);
        if (capture) onOpen(capture);
      }}
    />
  );
}

const LANGUAGES = [
  { key: "translateEnglish", target: "English" },
  { key: "translateIndonesian", target: "Indonesian" },
  { key: "translateChinese", target: "Traditional Chinese (Taiwan)" },
] as const;

const ACTIONS: { action: AssistAction; key: string }[] = [
  { action: "fix_grammar", key: "fixGrammar" },
  { action: "improve", key: "improve" },
  { action: "suggest", key: "suggest" },
  { action: "shorten", key: "shorten" },
  { action: "expand", key: "expand" },
  { action: "formal", key: "formal" },
  { action: "casual", key: "casual" },
];

interface Run {
  action: AssistAction;
  targetLanguage?: string;
  instruction?: string;
  label: string;
}

export function AiSelectionDialog({ editor, capture, onClose }: { editor: AnyEditor; capture: AiSelectionCapture | null; onClose: () => void }) {
  const { t } = useTranslation("docs");
  const [run, setRun] = useState<Run | null>(null);
  const [result, setResult] = useState("");
  const [status, setStatus] = useState<"idle" | "streaming" | "done" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [copied, setCopied] = useState(false);
  // Bumped per request and on close, so a late stream from an abandoned request never writes into the dialog.
  const runIdRef = useRef(0);

  useEffect(() => {
    runIdRef.current++;
    setRun(null);
    setResult("");
    setStatus("idle");
    setError(null);
    setInstruction("");
    setCopied(false);
  }, [capture]);

  if (!capture) return null;
  const cap = capture;

  async function start(next: Run) {
    const id = ++runIdRef.current;
    setRun(next);
    setResult("");
    setError(null);
    setCopied(false);
    setStatus("streaming");
    let text = "";
    try {
      await streamAiCompletion(
        {
          feature: "doc",
          action: next.action,
          text: cap.text,
          targetLanguage: next.targetLanguage,
          instruction: next.instruction,
          format: cap.mode === "inline" ? "inline" : "markdown",
        },
        (delta) => {
          if (runIdRef.current !== id) return;
          text += delta;
          setResult(text);
        },
      );
      if (runIdRef.current === id) setStatus("done");
    } catch (err) {
      if (runIdRef.current !== id) return;
      setError(err instanceof Error ? err.message : t("editor.unknownError"));
      setStatus("error");
    }
  }

  function close() {
    runIdRef.current++;
    onClose();
  }

  const output = result.trim();
  // "suggest" is coaching feedback, not a drop-in replacement for the selection.
  const replaceable = run?.action !== "suggest";
  const unchanged = status === "done" ? selectionUnchanged(editor, cap) : true;

  function toBlocks(markdown: string) {
    const blocks = editor.tryParseMarkdownToBlocks(markdown);
    return blocks.length ? blocks : [{ type: "paragraph" as const, content: markdown }];
  }

  function replace() {
    if (cap.mode === "inline") {
      const inline = output.replace(/\s*\n+\s*/g, " ");
      editor.transact((tr) => tr.insertText(inline, cap.from, cap.to));
    } else {
      editor.replaceBlocks(cap.blockIds, toBlocks(output) as never);
    }
    close();
  }

  function insertBelow() {
    editor.insertBlocks(toBlocks(output) as never, cap.blockIds[cap.blockIds.length - 1]!, "after");
    close();
  }

  async function copy() {
    await navigator.clipboard.writeText(output);
    setCopied(true);
  }

  const showActions = status === "idle";
  const footer = showActions ? (
    <Button variant="ghost" size="sm" onClick={close}>
      {t("aiAssist.cancel")}
    </Button>
  ) : (
    <div className="flex w-full flex-wrap items-center gap-2">
      <Button variant="ghost" size="sm" onClick={() => setStatus("idle")} disabled={status === "streaming"}>
        {t("aiAssist.back")}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => run && start(run)} disabled={status === "streaming" || !run}>
        {t("aiAssist.retry")}
      </Button>
      <span className="flex-1" />
      <Button variant="outline" size="sm" onClick={copy} disabled={status !== "done" || !output}>
        {copied ? t("aiAssist.copied") : t("aiAssist.copy")}
      </Button>
      <Button variant={replaceable && unchanged ? "outline" : "primary"} size="sm" onClick={insertBelow} disabled={status !== "done" || !output}>
        {t("aiAssist.insertBelow")}
      </Button>
      {replaceable && (
        <Button variant="primary" size="sm" onClick={replace} disabled={status !== "done" || !output || !unchanged}>
          {t("aiAssist.replace")}
        </Button>
      )}
    </div>
  );

  return (
    <Dialog open onClose={close} title={t("aiAssist.title")} size="md" footer={footer}>
      <div className="flex flex-col gap-3">
        <div>
          <div className="mb-1 text-[12px] font-medium text-text-3">{t("aiAssist.selectedText")}</div>
          <blockquote className="max-h-28 overflow-auto whitespace-pre-wrap rounded-[6px] border-l-2 border-border bg-surface-2 px-3 py-2 text-[13.5px] text-text-2">
            {cap.text}
          </blockquote>
          {cap.hasChips && <p className="mt-1 text-[12px] text-text-3">{t("aiAssist.chipsWarning")}</p>}
        </div>

        {showActions ? (
          <>
            <div className="flex flex-wrap gap-1.5">
              {ACTIONS.map((a) => (
                <Button key={a.action} variant="outline" size="sm" onClick={() => start({ action: a.action, label: t(`aiAssist.${a.key}`) })}>
                  {t(`aiAssist.${a.key}`)}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {LANGUAGES.map((l) => (
                <Button
                  key={l.key}
                  variant="outline"
                  size="sm"
                  onClick={() => start({ action: "translate", targetLanguage: l.target, label: t(`aiAssist.${l.key}`) })}
                >
                  {t(`aiAssist.${l.key}`)}
                </Button>
              ))}
            </div>
            <form
              className="flex flex-col gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                const text = instruction.trim();
                if (text) start({ action: "custom", instruction: text, label: text });
              }}
            >
              <label className="text-[12px] font-medium text-text-3" htmlFor="ai-assist-instruction">
                {t("aiAssist.customLabel")}
              </label>
              <div className="flex items-start gap-2">
                <TextArea
                  id="ai-assist-instruction"
                  rows={2}
                  maxLength={1000}
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                  placeholder={t("aiAssist.customPlaceholder")}
                  className="flex-1"
                />
                <Button type="submit" variant="primary" size="sm" disabled={!instruction.trim()}>
                  {t("aiAssist.ask")}
                </Button>
              </div>
            </form>
          </>
        ) : (
          <div>
            <div className="mb-1 text-[12px] font-medium text-text-3">{run?.label}</div>
            {status === "error" ? (
              <p className="rounded-[6px] bg-danger-soft px-3 py-2 text-[13px] text-danger">{t("aiAssist.failed", { message: error })}</p>
            ) : (
              <div className="max-h-[45vh] min-h-16 overflow-auto whitespace-pre-wrap rounded-[6px] border border-border px-3 py-2 text-[14px] text-text">
                {result || <span className="text-text-3">{t("editor.aiWritingPlaceholder")}</span>}
              </div>
            )}
            {status === "done" && replaceable && !unchanged && <p className="mt-1 text-[12px] text-text-3">{t("aiAssist.selectionChanged")}</p>}
          </div>
        )}
      </div>
    </Dialog>
  );
}
