import { requestPageImageUploadFn } from "@/lib/server-fns/pages";
import { requestAttachmentUploadFn } from "@/lib/server-fns/attachments";

export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

export function isImageFile(file: File): boolean {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(file.type);
}

/** Direct PUT of the bytes to a presigned upload URL (local or GCS). */
export async function putFile(uploadUrl: string, headers: Record<string, string>, file: File): Promise<void> {
  const res = await fetch(uploadUrl, { method: "PUT", headers, body: file });
  if (!res.ok) throw new Error(`Image upload failed (${res.status})`);
}

/**
 * Uploads an image into a page (doc content or a page comment) and returns
 * the URL the image block should point at.
 */
export async function uploadPageImage(pageId: string, file: File, purpose: "content" | "comment"): Promise<string> {
  if (!isImageFile(file)) throw new Error("Only PNG, JPEG, GIF or WebP images can be added here.");
  const { uploadUrl, headers, url } = await requestPageImageUploadFn({
    data: { pageId, contentType: file.type as ImageMimeType, sizeBytes: file.size, purpose },
  });
  await putFile(uploadUrl, headers, file);
  return url;
}

/**
 * Uploads an image as an attachment of an issue (so it also appears in the
 * issue's Attachments list) and returns the stable attachment URL.
 */
export async function uploadIssueImage(issueId: string, file: File): Promise<string> {
  if (!isImageFile(file)) throw new Error("Only PNG, JPEG, GIF or WebP images can be added here.");
  const { attachmentId, uploadUrl, headers } = await requestAttachmentUploadFn({
    data: { issueId, fileName: file.name, contentType: file.type, sizeBytes: file.size },
  });
  await putFile(uploadUrl, headers, file);
  return `/api/issue-attachments/${attachmentId}`;
}

/**
 * Wraps an uploader so a failure reaches the user (a toast) before it is
 * rethrown. BlockNote's own drop/upload-tab path swallows a rejected
 * uploadFile silently, leaving an empty image block with no explanation.
 */
export function reportingUpload(upload: (file: File) => Promise<string>, onError: (err: unknown) => void): (file: File) => Promise<string> {
  return async (file) => {
    try {
      return await upload(file);
    } catch (err) {
      onError(err);
      throw err;
    }
  };
}

/**
 * Handles a paste whose clipboard carries an image file. BlockNote's own paste
 * priority checks text/html before Files, so "Copy image" (which also puts
 * HTML on the clipboard) would paste markup instead of the image; this runs
 * first, from the editor's pasteHandler.
 *
 * Returns false (let the default paste run) when there's no image file, or
 * when the clipboard has real text alongside the image (text is kept as text).
 * Otherwise it returns true synchronously and uploads in the background: each
 * image is inserted as an image block right away, then its URL is set once
 * `upload` resolves. A failed upload removes its block.
 *
 * `editor` is typed loosely on purpose: this runs against two editors with
 * different block schemas (the doc page's collaborative one and LiteEditor),
 * and BlockNote's generic editor types don't assign to one narrow interface.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function handleImagePaste(event: ClipboardEvent, editor: any, upload: (file: File) => Promise<string>, onError?: (err: unknown) => void): boolean {
  const data = event.clipboardData;
  if (!data) return false;
  const images = Array.from(data.files).filter(isImageFile);
  if (images.length === 0) return false;

  const text = data.getData("text/plain");
  if (text.trim() !== "") {
    // "Copy image" from a browser or chat app puts an <img> in text/html and
    // nothing else; anything else with text is real text, so let it paste.
    const html = data.getData("text/html");
    const htmlTextOutsideImages = html.replace(/<img\b[^>]*>/gi, "").replace(/<[^>]*>/g, "").trim();
    if (!/<img\b/i.test(html) || htmlTextOutsideImages !== "") return false;
  }

  event.preventDefault();

  const cursor = editor.getTextCursorPosition().block;
  // Mirrors BlockNote's own file-drop logic: an empty block is replaced, not
  // followed by a new one. Only the first image can take the cursor block.
  let replaceCursorBlock = Array.isArray(cursor.content) && cursor.content.length === 0;
  let afterId: string = cursor.id;

  for (const file of images) {
    let id: string;
    if (replaceCursorBlock) {
      editor.updateBlock(cursor.id, { type: "image", props: { name: file.name } });
      id = cursor.id;
      replaceCursorBlock = false;
    } else {
      const [inserted] = editor.insertBlocks([{ type: "image", props: { name: file.name } }], afterId, "after");
      id = inserted.id;
    }
    afterId = id;

    const blockId = id;
    upload(file)
      .then((url) => {
        editor.updateBlock(blockId, { props: { url } });
      })
      .catch((err: unknown) => {
        editor.removeBlocks([blockId]);
        if (onError) onError(err);
        else console.error("Image paste upload failed", err);
      });
  }
  return true;
}
