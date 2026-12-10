#!/usr/bin/env node
// One-off, re-runnable: fills apps/web/src/changelog/releases.json with entries
// for GitHub releases that are missing from it, drafted by Claude Code from each
// release's raw notes. Writes after every release so progress survives failures.
//   node scripts/changelog-backfill.mjs              all missing releases
//   node scripts/changelog-backfill.mjs --only v0.19.0
import { execFileSync } from "node:child_process";
import { readReleases, writeReleases, validateReleases, generateWithClaude, STYLE_RULES } from "./lib/changelog.mjs";

const onlyIdx = process.argv.indexOf("--only");
const only = onlyIdx !== -1 ? process.argv[onlyIdx + 1]?.replace(/^v/, "") : null;
if (onlyIdx !== -1 && !only) {
  console.error("Usage: --only <tag>, e.g. --only v0.19.0");
  process.exit(1);
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

const tags = JSON.parse(gh(["release", "list", "--limit", "200", "--json", "tagName,publishedAt"]));
let releases = readReleases();
const known = new Set(releases.map((r) => r.version));

const todo = tags.filter((t) => {
  const version = t.tagName.replace(/^v/, "");
  if (only && version !== only) return false;
  return !known.has(version);
});

if (todo.length === 0) {
  console.log("Nothing to backfill.");
  process.exit(0);
}

console.log(`Backfilling ${todo.length} release(s): ${todo.map((t) => t.tagName).join(", ")}`);

for (const [i, tag] of todo.entries()) {
  const version = tag.tagName.replace(/^v/, "");
  console.log(`[${i + 1}/${todo.length}] ${tag.tagName}: reading GitHub release notes…`);
  const body = JSON.parse(gh(["release", "view", tag.tagName, "--json", "body"])).body ?? "";
  const prompt = `${STYLE_RULES}\n\nRelease ${tag.tagName}, raw GitHub release notes:\n${body}`;
  console.log(`[${i + 1}/${todo.length}] ${tag.tagName}: drafting with Claude…`);
  const result = await generateWithClaude(prompt);
  const entry = {
    version,
    date: tag.publishedAt.slice(0, 10),
    items: result.items,
    maintenance: result.maintenance,
  };

  releases = [...releases.filter((r) => r.version !== version), entry];
  releases.sort((a, b) => {
    const pa = a.version.split(".").map(Number);
    const pb = b.version.split(".").map(Number);
    for (let k = 0; k < 3; k++) if (pa[k] !== pb[k]) return pb[k] - pa[k];
    return 0;
  });

  const errors = validateReleases(releases);
  if (errors.length > 0) {
    console.error(`Validation failed after ${tag.tagName}; not written:\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  writeReleases(releases);
  console.log(`[${i + 1}/${todo.length}] ${tag.tagName}: written (${result.items.length} items, ${result.maintenance} maintenance)`);
}

console.log("Done.");
