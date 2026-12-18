import { describe, expect, it } from "vitest";
import { writeFile, stat, readFile, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { FileTooLargeError, formatFileSize } from "../limits";
import { createLocalDriver, verifyLocalStorageToken, signLocalStorageToken, resolveLocalPath, ensureLocalDir } from "../local";

describe("local storage driver", () => {
  const driver = createLocalDriver();

  it("issues an upload URL whose token verifies, and rejects a tampered signature", async () => {
    const { uploadUrl, key } = await driver.getUploadUrl("issue-attachments/test-key.png", {
      contentType: "image/png",
      maxBytes: 1024,
    });
    const url = new URL(uploadUrl);
    const expires = Number(url.searchParams.get("expires"));
    const signature = url.searchParams.get("signature")!;

    expect(verifyLocalStorageToken({ action: "upload", key, expires, signature })).toBe(true);
    expect(verifyLocalStorageToken({ action: "upload", key, expires, signature: signature + "x" })).toBe(false);
    // A signature minted for "upload" must not verify for "download" of the same key/expiry.
    expect(verifyLocalStorageToken({ action: "download", key, expires, signature })).toBe(false);
  });

  it("rejects an otherwise-correct signature once its expiry timestamp has passed", () => {
    const key = "issue-attachments/expired.png";
    const pastExpires = Date.now() - 1000;
    // A real signature for THIS exact (action, key, expires) triple — not a
    // mismatched one — isolates the expiry check from the signature check.
    const validSignatureForPastExpiry = signLocalStorageToken("upload", key, pastExpires);
    expect(
      verifyLocalStorageToken({ action: "upload", key, expires: pastExpires, signature: validSignatureForPastExpiry }),
    ).toBe(false);
  });

  it("resolveLocalPath refuses to escape STORAGE_LOCAL_DIR via path traversal", () => {
    expect(() => resolveLocalPath("../../etc/passwd")).toThrow();
    expect(() => resolveLocalPath("issue-attachments/../../../etc/passwd")).toThrow();
    expect(() => resolveLocalPath("issue-attachments/fine.png")).not.toThrow();
  });

  it("putObject writes bytes directly to disk, readable back exactly", async () => {
    const key = "issue-attachments/put-object-test.bin";
    const bytes = Buffer.from("real file bytes, not a signed URL round-trip");
    await driver.putObject(key, bytes, { contentType: "application/octet-stream" });

    const { readFile } = await import("node:fs/promises");
    const written = await readFile(resolveLocalPath(key));
    expect(written).toEqual(bytes);

    await driver.delete(key);
  });

  it("delete actually removes the file from disk", async () => {
    const key = "issue-attachments/delete-me.txt";
    const path = resolveLocalPath(key);
    await ensureLocalDir(path);
    await writeFile(path, "hello");
    await expect(stat(path)).resolves.toBeTruthy();

    await driver.delete(key);
    await expect(stat(path)).rejects.toThrow();
  });

  function webStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    let i = 0;
    return new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]!);
        else controller.close();
      },
    });
  }

  it("putObjectStream writes a web stream to disk in chunks and reports the byte count", async () => {
    const key = "page-assets/stream-test/ok.bin";
    const chunks = [new Uint8Array(1000).fill(1), new Uint8Array(500).fill(2)];
    const result = await driver.putObjectStream(key, webStream(chunks), { contentType: "application/octet-stream", maxBytes: 2000 });
    expect(result).toEqual({ bytes: 1500 });
    const written = await readFile(resolveLocalPath(key));
    expect(written.byteLength).toBe(1500);
    expect(written[0]).toBe(1);
    expect(written[1499]).toBe(2);
    // No temp file left beside it.
    expect((await readdir(dirname(resolveLocalPath(key)))).filter((n) => n.endsWith(".part"))).toEqual([]);
    await driver.delete(key);
  });

  it("putObjectStream accepts a Node stream and a body of exactly maxBytes", async () => {
    const { Readable } = await import("node:stream");
    const key = "page-assets/stream-test/node.bin";
    const result = await driver.putObjectStream(key, Readable.from([Buffer.alloc(64, 7)]), { contentType: "application/octet-stream", maxBytes: 64 });
    expect(result.bytes).toBe(64);
    await driver.delete(key);
  });

  it("putObjectStream stops past maxBytes with FileTooLargeError and leaves neither the file nor a temp file", async () => {
    const key = "page-assets/stream-test/too-big.bin";
    const chunks = [new Uint8Array(600), new Uint8Array(600), new Uint8Array(600)];
    const err = await driver.putObjectStream(key, webStream(chunks), { contentType: "application/octet-stream", maxBytes: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(FileTooLargeError);
    expect(err.limitBytes).toBe(1000);
    await expect(stat(resolveLocalPath(key))).rejects.toThrow();
    expect((await readdir(dirname(resolveLocalPath(key)))).filter((n) => n.includes("too-big"))).toEqual([]);
  });

  it("putObjectStream removes the partial file when the source stream fails midway", async () => {
    const key = "page-assets/stream-test/broken.bin";
    let sent = false;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array(100));
        } else controller.error(new Error("connection lost"));
      },
    });
    await expect(driver.putObjectStream(key, broken, { contentType: "application/octet-stream", maxBytes: 1000 })).rejects.toThrow("connection lost");
    await expect(stat(resolveLocalPath(key))).rejects.toThrow();
    expect((await readdir(dirname(resolveLocalPath(key)))).filter((n) => n.includes("broken"))).toEqual([]);
  });

  it("formatFileSize rounds to whole MB from 10 MB up", () => {
    const MB = 1024 * 1024;
    expect(formatFileSize(150 * MB)).toBe("150 MB");
    expect(formatFileSize(100 * MB)).toBe("100 MB");
    expect(formatFileSize(2.5 * MB)).toBe("2.5 MB");
    expect(formatFileSize(1536 * MB)).toBe("1.5 GB");
    expect(new FileTooLargeError(100 * MB, 150 * MB)).toMatchObject({ limitBytes: 100 * MB, sizeBytes: 150 * MB });
  });
});
