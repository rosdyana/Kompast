/**
 * Pure helpers for "Convert to database": flatten a BlockNote `table` block's rich cells to plain text rows
 * (header row first), the shape convertTableToDatabaseFn expects. No React, no editor instance.
 */

type Inline = { type?: string; text?: string; content?: unknown; props?: Record<string, unknown> } | string;

/** Plain text of one inline item: text as typed, links by their label, chips by what they display. */
function inlineText(item: Inline): string {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  switch (item.type) {
    case "text":
      return item.text ?? "";
    case "link":
      return flattenInline(item.content);
    case "mention":
      return String(item.props?.title ?? "");
    case "userMention":
      return item.props?.name ? `@${String(item.props.name)}` : "";
    case "issueMention":
      return item.props?.projectKey ? `${String(item.props.projectKey)}-${String(item.props.keySeq ?? "")}` : "";
    default:
      return typeof item.text === "string" ? item.text : flattenInline(item.content);
  }
}

export function flattenInline(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => inlineText(c as Inline)).join("");
}

/** A cell is either an inline-content array (older shape) or a `{ type: "tableCell", content }` object. */
export function flattenCell(cell: unknown): string {
  const content = cell && typeof cell === "object" && !Array.isArray(cell) ? (cell as { content?: unknown }).content : cell;
  return flattenInline(content).replace(/\s*\n\s*/g, " ").trim();
}

/** Rows of plain-text cells for a table block, or null when it is not a table with at least a header row. Rows are padded to the widest row. */
export function tableBlockToRows(block: { type?: string; content?: unknown }): string[][] | null {
  if (block.type !== "table") return null;
  const content = block.content as { rows?: { cells?: unknown[] }[] } | undefined;
  const rows = (content?.rows ?? []).map((r) => (r.cells ?? []).map(flattenCell));
  if (rows.length === 0) return null;
  const width = Math.max(...rows.map((r) => r.length));
  if (width === 0) return null;
  return rows.map((r) => [...r, ...Array.from({ length: width - r.length }, () => "")]);
}
