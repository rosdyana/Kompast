/**
 * Notion ids and the URLs that carry them, in one place for the importers
 * (API and zip) and the relink pass. Pure: no database, no yjs, so apps/collab
 * can import it through its own subpath without the core barrel.
 */

const HEX32 = /^[0-9a-f]{32}$/;

/**
 * A Notion id as the dashed lowercase UUID, whatever form it came in
 * (dashed or not, any case). Null when the string isn't an id.
 */
export function normalizeNotionId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const hex = raw.replace(/-/g, "").toLowerCase();
  if (!HEX32.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Whether a host is one Notion serves pages from: notion.so, notion.com (its
 * newer domain, including app.notion.com) and notion.site (public pages), with
 * any subdomain.
 */
export function isNotionHost(hostname: string): boolean {
  return /(^|\.)notion\.(so|com|site)$/i.test(hostname);
}

/**
 * The Notion page id a Notion URL points at, or null for any other URL.
 * `?p=<id>` (a page opened as a peek) wins; otherwise it is the last 32 hex
 * characters of the final path segment, which is how Notion writes
 * `/Some-Title-<id>` and `/<workspace>/<id>`. Only the final segment counts,
 * and it has to end in the id, so a title made of hex letters ("Facade")
 * can't shift it.
 */
export function notionIdFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!isNotionHost(parsed.hostname)) return null;
  const fromParam = normalizeNotionId(parsed.searchParams.get("p"));
  if (fromParam) return fromParam;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments.at(-1);
  if (!last) return null;
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    // A stray "%" in the slug: read it as written.
  }
  const hex = decoded.replace(/-/g, "").toLowerCase();
  const match = /([0-9a-f]{32})$/.exec(hex);
  return match ? normalizeNotionId(match[1]) : null;
}
