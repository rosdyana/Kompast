import type { NotionIcon, NotionPropertyValue, NotionRichText } from "./types";

// The id and URL parsing is shared with the zip importer and the relink pass (packages/core/src/notion-url.ts).
export { normalizeNotionId, notionIdFromUrl } from "@kompast/core/notion-url";

/** Plain text of a rich text array. */
export function richTextPlain(items: NotionRichText[] | null | undefined): string {
  if (!Array.isArray(items)) return "";
  return items.map((item) => item.plain_text ?? item.text?.content ?? "").join("");
}

/** A page's title: the value of its "title" property. */
export function titleOfProperties(properties: Record<string, NotionPropertyValue> | null | undefined): string {
  if (!properties) return "";
  for (const prop of Object.values(properties)) {
    if (prop.type === "title") return richTextPlain(prop.title as NotionRichText[] | undefined);
  }
  return "";
}

/**
 * The title a Kompast page gets for a Notion object: trimmed, and "Untitled
 * database" / "Untitled" when Notion has none (a row is a page, so it is "Untitled").
 */
export function displayTitle(kind: "page" | "database" | "row", raw: string | null | undefined): string {
  const title = (raw ?? "").trim();
  if (title) return title;
  return kind === "database" ? "Untitled database" : "Untitled";
}

/** The emoji of an icon, or null for any other kind of icon (external, file, custom emoji). */
export function emojiOf(icon: NotionIcon | null | undefined): string | null {
  return icon?.type === "emoji" && typeof icon.emoji === "string" && icon.emoji.length > 0 ? icon.emoji : null;
}
