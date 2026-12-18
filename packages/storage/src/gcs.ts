import { Storage } from "@google-cloud/storage";
import { loadEnv } from "@kompast/env";
import type { StorageDriver, UploadUrlResult } from "./types";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FileTooLargeError } from "./limits";

const UPLOAD_URL_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_URL_TTL_MS = 60 * 1000;

export function createGcsDriver(): StorageDriver {
  const env = loadEnv();
  if (!env.GCS_BUCKET) throw new Error("GCS_BUCKET is required when STORAGE_DRIVER=gcs");
  const storage = new Storage({ projectId: env.GCS_PROJECT_ID });
  const bucket = storage.bucket(env.GCS_BUCKET);

  return {
    async getUploadUrl(key, { contentType, maxBytes }): Promise<UploadUrlResult> {
      // Signed into the URL, so GCS rejects an over-size PUT even if the client skips the app-side check.
      const sizeHeader = { "x-goog-content-length-range": `0,${maxBytes}` };
      const [uploadUrl] = await bucket.file(key).getSignedUrl({
        version: "v4",
        action: "write",
        expires: Date.now() + UPLOAD_URL_TTL_MS,
        contentType,
        extensionHeaders: sizeHeader,
      });
      // contentType is bound into the signature — the browser's PUT must
      // send this exact header or GCS rejects the request with a 403.
      // The size header is bound the same way, so the browser has to send it back too.
      return { uploadUrl, headers: { "Content-Type": contentType, ...sizeHeader }, key };
    },

    async getDownloadUrl(key) {
      const [downloadUrl] = await bucket.file(key).getSignedUrl({
        version: "v4",
        action: "read",
        expires: Date.now() + DOWNLOAD_URL_TTL_MS,
      });
      return downloadUrl;
    },

    async delete(key) {
      await bucket.file(key).delete({ ignoreNotFound: true });
    },

    async putObject(key, data, { contentType }) {
      await bucket.file(key).save(data, { contentType, resumable: false });
    },

    async putObjectStream(key, body, { contentType, maxBytes }) {
      const file = bucket.file(key);
      let bytes = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > maxBytes) callback(new FileTooLargeError(maxBytes));
          else callback(null, chunk);
        },
      });
      const source = body instanceof ReadableStream ? Readable.fromWeb(body as never) : (body as NodeJS.ReadableStream);
      try {
        await pipeline(source, counter, file.createWriteStream({ resumable: true, contentType }));
      } catch (err) {
        // A failed or aborted resumable upload never finalizes an object, but delete in case one was.
        await file.delete({ ignoreNotFound: true }).catch(() => {});
        throw err;
      }
      return { bytes };
    },
  };
}
