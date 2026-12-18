import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROPERTY_TYPES, RELATIVE_DATES, SELECT_OPTION_COLORS, VIRTUAL_PROPERTY_IDS, operatorsFor } from "@kompast/core/database-view-config";

/**
 * The app's `t` is loosely typed (packages/i18n/src/react.tsx), so tsc can't catch a missing key. This does: every key
 * the database components use exists in en, id and zh-Hant, and the three files have the same shape.
 */
const here = dirname(fileURLToPath(import.meta.url));
const componentsDir = join(here, "..");
const localesDir = join(here, "../../../../../../packages/i18n/src/locales");

type Tree = { [k: string]: string | Tree };
const load = (locale: string): Tree => JSON.parse(readFileSync(join(localesDir, locale, "database.json"), "utf8"));
const flatten = (tree: Tree, prefix = ""): string[] =>
  Object.entries(tree).flatMap(([k, v]) => (typeof v === "string" ? [prefix + k] : flatten(v, `${prefix}${k}.`)));
/** Plural forms collapse to their base key. */
const base = (key: string) => key.replace(/_(zero|one|two|few|many|other)$/, "");

const ALL_OPERATORS = new Set([...PROPERTY_TYPES, ...VIRTUAL_PROPERTY_IDS].flatMap((t) => operatorsFor(t)));
const TEMPLATE_SETS: Record<string, readonly string[]> = {
  "types.": PROPERTY_TYPES,
  "colors.": SELECT_OPTION_COLORS,
  "virtual.": VIRTUAL_PROPERTY_IDS,
  "filter.op.": [...ALL_OPERATORS],
  "filter.relative.": RELATIVE_DATES,
};

function usedKeys(): { file: string; key: string }[] {
  const out: { file: string; key: string }[] = [];
  for (const file of readdirSync(componentsDir).filter((f) => /\.(ts|tsx)$/.test(f))) {
    const src = readFileSync(join(componentsDir, file), "utf8");
    for (const m of src.matchAll(/\bt\(\s*(["'`])([^"'`]+?)\1/g)) {
      const key = m[2]!;
      if (!key.includes("${")) {
        out.push({ file, key });
        continue;
      }
      const prefix = key.slice(0, key.indexOf("${"));
      const set = TEMPLATE_SETS[prefix];
      if (!set) throw new Error(`${file}: dynamic key "${key}" has no known value set; add it to TEMPLATE_SETS`);
      for (const v of set) out.push({ file, key: prefix + v });
    }
  }
  return out;
}

describe("database i18n", () => {
  const locales = { en: load("en"), id: load("id"), "zh-Hant": load("zh-Hant") };

  it("has the same keys (ignoring plural forms) in every locale", () => {
    const shape = (tree: Tree) => new Set(flatten(tree).map(base));
    const en = shape(locales.en);
    for (const [name, tree] of Object.entries(locales)) {
      const keys = shape(tree);
      expect({ locale: name, missing: [...en].filter((k) => !keys.has(k)) }).toEqual({ locale: name, missing: [] });
      expect({ locale: name, extra: [...keys].filter((k) => !en.has(k)) }).toEqual({ locale: name, extra: [] });
    }
  });

  it("defines every key the components use, in every locale", () => {
    const used = usedKeys();
    expect(used.length).toBeGreaterThan(100);
    for (const [name, tree] of Object.entries(locales)) {
      const have = new Set(flatten(tree).map(base));
      const missing = used.filter((u) => !have.has(u.key)).map((u) => `${u.file}: ${u.key}`);
      expect({ locale: name, missing }).toEqual({ locale: name, missing: [] });
    }
  });

  it("has plural forms where English needs them", () => {
    const en = new Set(flatten(locales.en));
    for (const key of en) {
      if (!key.endsWith("_one")) continue;
      expect(en.has(`${base(key)}_other`)).toBe(true);
      expect(new Set(flatten(locales.id)).has(`${base(key)}_other`)).toBe(true);
      expect(new Set(flatten(locales["zh-Hant"])).has(`${base(key)}_other`)).toBe(true);
    }
  });

  it("uses the same interpolation variables in every locale", () => {
    const vars = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
    const get = (tree: Tree, key: string): string | undefined => {
      let node: string | Tree | undefined = tree;
      for (const part of key.split(".")) node = typeof node === "object" ? node[part] : undefined;
      return typeof node === "string" ? node : undefined;
    };
    for (const key of flatten(locales.en)) {
      const k = base(key) === key ? key : key.replace(/_one$/, "_other");
      const enVars = vars(get(locales.en, key.endsWith("_one") ? key.replace(/_one$/, "_other") : key) ?? "");
      for (const tree of [locales.id, locales["zh-Hant"]]) {
        const v = get(tree, k);
        if (v !== undefined) expect({ key, vars: vars(v) }).toEqual({ key, vars: enVars });
      }
    }
  });
});
