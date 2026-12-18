import { getStorageDriver } from "./index";
import { contentTypeFor } from "./content-type";

function assetName(fileName: string): string {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
  return `${crypto.randomUUID().slice(0, 8)}-${safeName}`;
}

/**
 * Stores a page's file (an imported image or attachment) and returns the
 * URL the doc should point at. /api/page-assets checks the reader can see
 * the page before handing out a short-lived storage URL, so the asset is
 * exactly as private as the page.
 *
 * Lives behind the `@kompast/storage/page-assets` subpath rather than the
 * index: it calls getStorageDriver through the index, and a re-export from
 * the index would make that a cycle.
 */
export async function putPageAsset(pageId: string, fileName: string, data: Uint8Array, contentType?: string): Promise<string> {
  const name = assetName(fileName);
  await getStorageDriver().putObject(`page-assets/${pageId}/${name}`, Buffer.from(data), { contentType: contentType ?? contentTypeFor(name) });
  return `/api/page-assets/${pageId}/${encodeURIComponent(name)}`;
}

/**
 * putPageAsset for a file too big to hold in memory (a Notion attachment of
 * hundreds of MB): streams `body` to storage and throws FileTooLargeError, with
 * nothing stored, past `maxBytes`.
 */
export async function putPageAssetStream(
  pageId: string,
  fileName: string,
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  opts: { maxBytes: number; contentType?: string },
): Promise<string> {
  const name = assetName(fileName);
  await getStorageDriver().putObjectStream(`page-assets/${pageId}/${name}`, body, {
    contentType: opts.contentType ?? contentTypeFor(name),
    maxBytes: opts.maxBytes,
  });
  return `/api/page-assets/${pageId}/${encodeURIComponent(name)}`;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * A direct-to-storage upload for an image pasted or dropped into a doc or a
 * page comment. The extension comes from the MIME type here, never from the
 * client's file name, so the stored key can't carry an arbitrary extension.
 * The caller PUTs the bytes to `uploadUrl` with `headers`, then stores `url`
 * in the document; the asset is then served under the page's own visibility
 * by /api/page-assets.
 */
export async function requestPageAssetUpload(pageId: string, contentType: string, maxBytes: number): Promise<{ uploadUrl: string; headers: Record<string, string>; url: string }> {
  const ext = IMAGE_EXTENSIONS[contentType];
  if (!ext) throw new Error(`Unsupported page image type: ${contentType}`);
  const name = `${crypto.randomUUID().slice(0, 8)}-image.${ext}`;
  const key = `page-assets/${pageId}/${name}`;
  const { uploadUrl, headers } = await getStorageDriver().getUploadUrl(key, { contentType, maxBytes });
  return { uploadUrl, headers, url: `/api/page-assets/${pageId}/${encodeURIComponent(name)}` };
}
