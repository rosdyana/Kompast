/** Pure cell parsers shared by the table converter and the text -> date/number property type change. No I/O. */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "1,234.5" / "12%" / "-3" -> number, else null. A percent sign is dropped (12% -> 12). */
export function parseNumberCell(raw: string): number | null {
  const s = raw.trim();
  if (!/^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?%?$/.test(s) && !/^[-+]?\.\d+%?$/.test(s)) return null;
  const n = Number(s.replace(/,/g, "").replace(/%$/, ""));
  return Number.isFinite(n) ? n : null;
}

function ymd(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** Order of the two leading parts in a "a/b/YYYY" date. */
export type SlashDateOrder = "dmy" | "mdy";

/**
 * Picks the slash-date order for a whole column: any value whose first part is > 12 means DD/MM, any whose
 * second part is > 12 means MM/DD; when every value is ambiguous (or both occur) DD/MM wins, the Indonesian
 * convention. Dotted dates (17.12.2026) are always day first.
 */
export function detectSlashOrder(cells: string[]): SlashDateOrder {
  let dmy = false;
  let mdy = false;
  for (const raw of cells) {
    const m = /^(\d{1,2})\/(\d{1,2})\/\d{4}$/.exec(raw.trim());
    if (!m) continue;
    if (+m[1]! > 12) dmy = true;
    else if (+m[2]! > 12) mdy = true;
  }
  return mdy && !dmy ? "mdy" : "dmy";
}

/**
 * YYYY-MM-DD (optional time part is ignored), DD/MM/YYYY or MM/DD/YYYY (per `order`, default day first),
 * "Dec 17, 2026" and "17 Dec 2026" -> YYYY-MM-DD, else null.
 */
export function parseDateCell(raw: string, order: SlashDateOrder = "dmy"): string | null {
  const s = raw.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (m) return ymd(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return order === "mdy" ? ymd(+m[3]!, +m[1]!, +m[2]!) : ymd(+m[3]!, +m[2]!, +m[1]!);
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (m) return ymd(+m[3]!, +m[2]!, +m[1]!);
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(s);
  if (m) {
    const mi = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    return mi >= 0 ? ymd(+m[3]!, mi + 1, +m[2]!) : null;
  }
  m = /^(\d{1,2}) ([A-Za-z]{3,9})\.?,? (\d{4})$/.exec(s);
  if (m) {
    const mi = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase());
    return mi >= 0 ? ymd(+m[3]!, mi + 1, +m[1]!) : null;
  }
  return null;
}

const TRUE_WORDS = new Set(["yes", "true", "✓", "✔", "x", "y", "ya"]);
const FALSE_WORDS = new Set(["no", "false", "✗", "✘", "n", "tidak"]);

/** yes/y/ya/true/✓/✔/x -> true, no/n/tidak/false/✗/✘ -> false, else null. */
export function parseCheckboxCell(raw: string): boolean | null {
  const s = raw.trim().toLowerCase();
  return TRUE_WORDS.has(s) ? true : FALSE_WORDS.has(s) ? false : null;
}

/**
 * Text -> date for a type change: the day of `parseDateCell`, or (when the new property keeps the time and the text is
 * an ISO date with a time) that moment. Null when it isn't a date.
 */
export function parseDateForProperty(raw: string, order: SlashDateOrder, includeTime: boolean): { start: Date } | null {
  const day = parseDateCell(raw, order);
  if (!day) return null;
  const s = raw.trim();
  if (includeTime && /^\d{4}-\d{1,2}-\d{1,2}[T ]\d{1,2}:\d{2}/.test(s)) {
    const t = new Date(s.replace(" ", "T"));
    if (!Number.isNaN(t.getTime())) return { start: t };
  }
  return { start: new Date(`${day}T00:00:00Z`) };
}
