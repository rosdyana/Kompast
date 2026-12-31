import { createHmac, timingSafeEqual } from "node:crypto";
import { loadEnv } from "@kompast/env";

export interface CollabTokenPayload {
  userId: string;
  organizationId: string;
  pageId: string;
  role: "view" | "comment" | "edit" | "full";
  exp: number;
}

/**
 * Short-lived, HMAC-signed proof that a specific user already passed a
 * page access check (packages/core/page-permission.ts) for a specific
 * page. apps/web mints one per editor mount; apps/collab verifies it in
 * onAuthenticate instead of querying Postgres for a workspace session it
 * has no way to derive a GUC from — same trust model the local storage
 * driver already uses for signed attachment URLs (see packages/storage).
 */
function getSecret(): string {
  return loadEnv().BETTER_AUTH_SECRET;
}

export function signCollabToken(payload: Omit<CollabTokenPayload, "exp">, ttlSeconds = 60): string {
  const full: CollabTokenPayload = { ...payload, exp: Date.now() + ttlSeconds * 1000 };
  const body = Buffer.from(JSON.stringify(full)).toString("base64url");
  const signature = createHmac("sha256", getSecret()).update(body).digest("base64url");
  return `${body}.${signature}`;
}

export function verifyCollabToken(token: string): CollabTokenPayload | null {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;

  const expected = createHmac("sha256", getSecret()).update(body).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let payload: CollabTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (payload.exp < Date.now()) return null;
  return payload;
}

/**
 * A server-to-server request to apps/collab (apps/worker asking it to edit a
 * page's live document). Signed with a key derived from the same secret for
 * this purpose only, so neither token can stand in for the other: a browser's
 * collab token is never accepted by an internal endpoint, nor the reverse.
 */
export interface InternalCollabTokenPayload {
  purpose: "notion-relink";
  /** The user the edit is made for: page history credits them, and the worker checked they may edit the page. */
  userId: string;
  organizationId: string;
  pageId: string;
  exp: number;
}

function internalKey(): Buffer {
  return createHmac("sha256", getSecret()).update("kompast:collab-internal:v1").digest();
}

export function signInternalCollabToken(payload: Omit<InternalCollabTokenPayload, "exp">, ttlSeconds = 60): string {
  const full: InternalCollabTokenPayload = { ...payload, exp: Date.now() + ttlSeconds * 1000 };
  const body = Buffer.from(JSON.stringify(full)).toString("base64url");
  const signature = createHmac("sha256", internalKey()).update(body).digest("base64url");
  return `${body}.${signature}`;
}

export function verifyInternalCollabToken(token: string, purpose: InternalCollabTokenPayload["purpose"]): InternalCollabTokenPayload | null {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = createHmac("sha256", internalKey()).update(body).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload: InternalCollabTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (payload.purpose !== purpose || typeof payload.pageId !== "string" || typeof payload.userId !== "string") return null;
  if (typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
  return payload;
}
