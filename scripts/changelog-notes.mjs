#!/usr/bin/env node
// Usage:
//   node scripts/changelog-notes.mjs --check       validate releases.json
//   node scripts/changelog-notes.mjs v0.20.0       print the English notes for one version
import { readReleases, validateReleases, renderMarkdown } from "./lib/changelog.mjs";

const arg = process.argv[2];

if (arg === "--check") {
  const releases = readReleases();
  const errors = validateReleases(releases);
  if (errors.length > 0) {
    console.error(`releases.json has ${errors.length} error(s):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`releases.json OK (${releases.length} releases)`);
  process.exit(0);
}

if (!arg) {
  console.error("Usage: node scripts/changelog-notes.mjs --check | <version>");
  process.exit(1);
}

const version = arg.replace(/^v/, "");
const entry = readReleases().find((r) => r.version === version);
if (entry) process.stdout.write(renderMarkdown(entry));
