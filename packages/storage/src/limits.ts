/**
 * The per-file size limit for uploads and imported attachments. Admins can
 * change it in /settings (system_settings.max_upload_bytes, null = the default
 * here); packages/core's getMaxUploadBytes returns the effective value. It is
 * enforced by the signed upload URL (GCS content-length-range), the local-disk
 * upload route (Content-Length check plus a byte counter), the request that
 * asks for the URL, and the streaming writes the importers use.
 */
export const DEFAULT_MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
export const MIN_MAX_UPLOAD_BYTES = 1024 * 1024;
export const MAX_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

/** A file went over the per-file limit. `sizeBytes` is set when the size was known up front (a Content-Length). */
export class FileTooLargeError extends Error {
  readonly limitBytes: number;
  readonly sizeBytes: number | null;

  constructor(limitBytes: number, sizeBytes?: number | null) {
    super(`File is over the ${formatFileSize(limitBytes)} limit`);
    this.name = "FileTooLargeError";
    this.limitBytes = limitBytes;
    this.sizeBytes = sizeBytes ?? null;
  }
}

/** "150 MB", "2.5 MB", "1.5 GB". No decimals from 10 MB up. */
export function formatFileSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${Number((mb / 1024).toFixed(1))} GB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${Number(mb.toFixed(1))} MB`;
}
