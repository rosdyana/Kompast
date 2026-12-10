// Release-notes data shared by scripts/release.mjs, scripts/changelog-notes.mjs,
// scripts/changelog-backfill.mjs and CI. Plain Node ESM, no dependencies, Node 20+.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

export const CHANGELOG_PATH = fileURLToPath(
  new URL("../../apps/web/src/changelog/releases.json", import.meta.url),
);

export const LOCALES = ["en", "id", "zh-Hant"];
export const KINDS = ["new", "improved", "fixed"];

const ITEMS_ARRAY_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    required: ["kind", "text"],
    additionalProperties: false,
    properties: {
      kind: { type: "string", enum: KINDS },
      text: {
        type: "object",
        required: LOCALES,
        additionalProperties: false,
        properties: Object.fromEntries(LOCALES.map((l) => [l, { type: "string", minLength: 1 }])),
      },
    },
  },
};

export const RELEASE_SCHEMA = {
  type: "object",
  required: ["version", "date", "items", "maintenance"],
  additionalProperties: false,
  properties: {
    version: { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+$" },
    date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    items: ITEMS_ARRAY_SCHEMA,
    maintenance: { type: "integer", minimum: 0 },
  },
};

export const ITEMS_SCHEMA = {
  type: "object",
  required: ["items", "maintenance"],
  additionalProperties: false,
  properties: {
    items: ITEMS_ARRAY_SCHEMA,
    maintenance: { type: "integer", minimum: 0 },
  },
};

export function readReleases() {
  return JSON.parse(readFileSync(CHANGELOG_PATH, "utf8"));
}

export function writeReleases(releases) {
  writeFileSync(CHANGELOG_PATH, `${JSON.stringify(releases, null, 2)}\n`);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Validates the generated part only: items + maintenance (what Claude returns). */
export function validateItems(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return ["entry must be an object with items and maintenance"];
  for (const key of Object.keys(obj)) {
    if (key !== "items" && key !== "maintenance") errors.push(`unexpected property "${key}"`);
  }
  if (!Array.isArray(obj.items)) {
    errors.push("items must be an array");
  } else {
    obj.items.forEach((item, i) => {
      const where = `items[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${where} must be an object`);
        return;
      }
      for (const key of Object.keys(item)) {
        if (key !== "kind" && key !== "text") errors.push(`${where}: unexpected property "${key}"`);
      }
      if (!KINDS.includes(item.kind)) errors.push(`${where}: kind must be one of ${KINDS.join(", ")}`);
      if (!isPlainObject(item.text)) {
        errors.push(`${where}: text must be an object`);
        return;
      }
      for (const key of Object.keys(item.text)) {
        if (!LOCALES.includes(key)) errors.push(`${where}.text: unexpected locale "${key}"`);
      }
      for (const locale of LOCALES) {
        const value = item.text[locale];
        if (typeof value !== "string" || value.trim() === "") {
          errors.push(`${where}.text.${locale} must be a non-empty string`);
        }
      }
    });
  }
  if (!Number.isInteger(obj.maintenance) || obj.maintenance < 0) {
    errors.push("maintenance must be an integer >= 0");
  }
  return errors;
}

/** Validates one full release entry against RELEASE_SCHEMA. Returns error strings. */
export function validateEntry(entry) {
  if (!isPlainObject(entry)) return ["entry must be an object"];
  const errors = [];
  for (const key of Object.keys(entry)) {
    if (!["version", "date", "items", "maintenance"].includes(key)) {
      errors.push(`unexpected property "${key}"`);
    }
  }
  if (typeof entry.version !== "string" || !/^\d+\.\d+\.\d+$/.test(entry.version)) {
    errors.push(`version "${entry.version}" must match X.Y.Z`);
  }
  if (typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
    errors.push(`date "${entry.date}" must match YYYY-MM-DD`);
  }
  errors.push(...validateItems({ items: entry.items, maintenance: entry.maintenance }));
  return errors;
}

/** Numeric semver compare of X.Y.Z strings: negative if a < b, positive if a > b. */
export function compareSemver(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Checks every entry, unique versions, and newest-first ordering. Returns error strings. */
export function validateReleases(releases) {
  if (!Array.isArray(releases)) return ["releases.json must be an array"];
  const errors = [];
  const seen = new Set();
  releases.forEach((entry, i) => {
    const label = `[${i}] ${isPlainObject(entry) ? entry.version : "?"}`;
    for (const err of validateEntry(entry)) errors.push(`${label}: ${err}`);
    if (isPlainObject(entry)) {
      if (seen.has(entry.version)) errors.push(`${label}: duplicate version`);
      seen.add(entry.version);
    }
    if (i > 0 && isPlainObject(entry) && isPlainObject(releases[i - 1])) {
      const prev = releases[i - 1].version;
      if (typeof prev === "string" && typeof entry.version === "string" && compareSemver(prev, entry.version) <= 0) {
        errors.push(`${label}: must be sorted newest first (${prev} should come after ${entry.version})`);
      }
    }
  });
  return errors;
}

/** English-only markdown for one release entry. Ends with a newline. */
export function renderMarkdown(entry) {
  const sections = [];
  const titles = { new: "New", improved: "Improved", fixed: "Fixed" };
  for (const kind of KINDS) {
    const items = entry.items.filter((item) => item.kind === kind);
    if (items.length === 0) continue;
    sections.push(`## ${titles[kind]}\n\n${items.map((item) => `- ${item.text.en}`).join("\n")}`);
  }
  if (entry.maintenance > 0) {
    const n = entry.maintenance;
    sections.push(`_${n} dependency and maintenance update${n === 1 ? "" : "s"}_`);
  }
  return `${sections.join("\n\n")}\n`;
}

export const STYLE_RULES = [
  "You write release notes for Kompast, a self-hosted workspace used across an internal business unit.",
  "The readers include non-technical staff, so use plain language.",
  "Rules:",
  "- Write one sentence per item. Describe the user-visible effect, not the implementation.",
  "- Never include PR numbers, commit prefixes (feat:, fix:, chore:), author names, or links.",
  "- Kinds: new = a capability that did not exist before; improved = an existing feature works better or differently; fixed = something that was broken now works.",
  "- Fold dependency bumps, chores, CI changes, refactors and test-only changes into the maintenance count instead of items. Count each such change once.",
  "- Infra-only changes that matter to self-hosting admins may be an item, worded for an admin.",
  "- Merge duplicates. Use at most about 8 items, most important first.",
  "- Write natural (not literal) translations of the same items into Indonesian (id) and Traditional Chinese (zh-Hant, Taiwan usage).",
  "- Keep product names (Kompast, JIRA, Notion, Redis) untranslated.",
  "Return only the structured result: items (each with kind and text in en, id and zh-Hant) and maintenance (an integer).",
].join("\n");

/**
 * Asks Claude Code for the items of one release. Uses the headless CLI with a
 * JSON schema for structured output and tools disabled (`--tools ""`).
 */
export function generateWithClaude(prompt) {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(ITEMS_SCHEMA),
    "--tools",
    "",
  ];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        reject(new Error("Claude Code CLI (`claude`) not found — install it or pass --notes-file <json>"));
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => {
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        reject(new Error(`Claude returned non-JSON output (exit ${code}): ${stdout.trim() || stderr.trim()}`));
        return;
      }
      if (parsed.is_error) {
        reject(new Error(`Claude reported an error: ${parsed.result ?? stderr.trim()}`));
        return;
      }
      let result = parsed.structured_output;
      if (result === undefined || result === null) {
        try {
          result = JSON.parse(parsed.result);
        } catch {
          reject(new Error(`Could not parse Claude's result as JSON: ${String(parsed.result ?? stderr).trim()}`));
          return;
        }
      }
      const errors = validateItems(result);
      if (errors.length > 0) {
        reject(new Error(`Claude's result failed validation:\n${errors.join("\n")}`));
        return;
      }
      resolve({ items: result.items, maintenance: result.maintenance });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}
