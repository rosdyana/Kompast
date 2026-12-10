#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execSync, execFileSync, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readReleases,
  writeReleases,
  validateReleases,
  validateItems,
  renderMarkdown,
  generateWithClaude,
  STYLE_RULES,
} from "./lib/changelog.mjs";

const USAGE =
  "Usage: pnpm release [patch|minor|major] [--yes] [--dry-run] [--notes-file <path.json>]  (default: patch)";

let bumpType = "patch";
let yes = false;
let dryRun = false;
let notesFile = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--yes") yes = true;
  else if (arg === "--dry-run") dryRun = true;
  else if (arg === "--notes-file") {
    notesFile = args[++i];
    if (!notesFile) {
      console.error(`--notes-file needs a path.\n${USAGE}`);
      process.exit(1);
    }
  } else if (["patch", "minor", "major"].includes(arg)) bumpType = arg;
  else {
    console.error(`Unknown argument "${arg}".\n${USAGE}`);
    process.exit(1);
  }
}

function run(cmd) {
  return execSync(cmd, { encoding: "utf8" }).trim();
}

/** Like run(), but returns null on failure and keeps stderr quiet. */
function tryRun(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** One readline interface per question, always closed before returning. */
async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function localDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

if (!dryRun) {
  const status = run("git status --porcelain");
  if (status) {
    console.error("Working tree is not clean — commit or stash changes before releasing.");
    process.exit(1);
  }
}

const branch = run("git rev-parse --abbrev-ref HEAD");
if (branch !== "main") {
  console.error(`Refusing to release from branch "${branch}" — switch to main first.`);
  process.exit(1);
}

if (!dryRun) {
  run("git fetch origin main --tags");
  const local = run("git rev-parse HEAD");
  const remote = run("git rev-parse origin/main");
  if (local !== remote) {
    console.error("Local main is not in sync with origin/main — pull or push first.");
    process.exit(1);
  }
}

const pkgPath = new URL("../package.json", import.meta.url);
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const match = pkg.version.match(/^(\d+)\.(\d+)\.(\d+)$/);
if (!match) {
  console.error(`Root package.json version "${pkg.version}" isn't a plain X.Y.Z semver — bump it manually.`);
  process.exit(1);
}
const [, majorStr, minorStr, patchStr] = match;
const major = Number(majorStr);
const minor = Number(minorStr);
const patch = Number(patchStr);

let next;
if (bumpType === "major") next = `${major + 1}.0.0`;
else if (bumpType === "minor") next = `${major}.${minor + 1}.0`;
else next = `${major}.${minor}.${patch + 1}`;

const tag = `v${next}`;
if (run(`git tag -l ${tag}`)) {
  console.error(`Tag ${tag} already exists.`);
  process.exit(1);
}

// Commits and PR context since the previous release tag.
const prev = tryRun('git describe --tags --abbrev=0 --match "v*"');
const logRange = prev ? `${prev}..HEAD` : "HEAD";
const commits = execFileSync("git", ["log", logRange, "--no-merges", "--format=%s%n%b%n---"], {
  encoding: "utf8",
}).trim();

const prNumbers = [...new Set([...commits.matchAll(/\(#(\d+)\)/g)].map((m) => m[1]))];
const prDetails = [];
for (const n of prNumbers) {
  try {
    const pr = JSON.parse(
      execFileSync("gh", ["pr", "view", n, "--json", "title,body"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    prDetails.push(`PR #${n}: ${pr.title}\n${(pr.body ?? "").slice(0, 2000)}`);
  } catch {
    // gh missing or PR not visible: the commit subjects still carry the context.
  }
}

const prompt =
  `${STYLE_RULES}\n\nRelease v${next}. Commits since ${prev ?? "the beginning of history"}:\n${commits}` +
  (prDetails.length > 0 ? `\n\nPull request details:\n\n${prDetails.join("\n\n")}` : "");

function printPreview(draft) {
  console.log(`\n--- Release notes preview (English) for ${tag} ---\n`);
  process.stdout.write(
    renderMarkdown({ version: next, date: localDate(), items: draft.items, maintenance: draft.maintenance }),
  );
  console.log("--- end preview ---\n");
}

let draft;
if (notesFile) {
  draft = JSON.parse(readFileSync(notesFile, "utf8"));
  const errors = validateItems(draft);
  if (errors.length > 0) {
    console.error(`--notes-file ${notesFile} is invalid:\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
} else {
  console.log("Drafting release notes with Claude…");
  draft = await generateWithClaude(prompt);
}
printPreview(draft);

if (!yes) {
  if (!process.stdin.isTTY) {
    console.error("Not an interactive terminal, so the release notes can't be reviewed. Pass --yes to accept them as drafted.");
    process.exit(1);
  }
  for (;;) {
    const answer = (await ask("[a]ccept, [e]dit, [r]egenerate, [q]uit: ")).toLowerCase();
    if (answer === "a") break;
    if (answer === "q") {
      console.log("Aborted. Nothing written.");
      process.exit(1);
    }
    if (answer === "r") {
      console.log("Drafting release notes with Claude…");
      draft = await generateWithClaude(prompt);
      printPreview(draft);
      continue;
    }
    if (answer === "e") {
      const dir = mkdtempSync(join(tmpdir(), "kompast-release-"));
      const file = join(dir, `release-${next}.json`);
      writeFileSync(file, `${JSON.stringify({ items: draft.items, maintenance: draft.maintenance }, null, 2)}\n`);
      const editor = process.env.VISUAL || process.env.EDITOR || "vi";
      spawnSync(`${editor} "${file}"`, { shell: true, stdio: "inherit" });
      let edited;
      try {
        edited = JSON.parse(readFileSync(file, "utf8"));
      } catch (err) {
        console.error(`Could not parse the edited file: ${err.message}`);
        continue;
      }
      const errors = validateItems(edited);
      if (errors.length > 0) {
        console.error(`The edited notes are invalid:\n  ${errors.join("\n  ")}`);
        continue;
      }
      draft = edited;
      printPreview(draft);
      continue;
    }
    console.log("Please answer a, e, r or q.");
  }
}

if (dryRun) {
  console.log("Dry run: nothing written.");
  process.exit(0);
}

const entry = { version: next, date: localDate(), items: draft.items, maintenance: draft.maintenance };
const releases = readReleases().filter((r) => r.version !== next);
releases.unshift(entry);
const releaseErrors = validateReleases(releases);
if (releaseErrors.length > 0) {
  console.error(`releases.json would be invalid; nothing written:\n  ${releaseErrors.join("\n  ")}`);
  process.exit(1);
}
writeReleases(releases);

pkg.version = next;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

run("git add package.json apps/web/src/changelog/releases.json");
execSync(`git commit -m "chore(release): ${tag}"`, { stdio: "inherit" });
const sha = run("git rev-parse HEAD");
execSync(`git tag -a ${tag} -m "${tag}" ${sha}`, { stdio: "inherit" });

const tagged = run(`git show "${tag}^{commit}:package.json"`);
if (!tagged.includes(`"version": "${next}"`)) {
  console.error(`Tag ${tag} does not contain version ${next} in package.json. Investigate before pushing.`);
  process.exit(1);
}

console.log(`\nBumped version to ${next}, wrote release notes, and created tag ${tag}.`);

let remoteUrl = "";
try {
  remoteUrl = run("git remote get-url origin");
} catch {
}
const repoSlug = remoteUrl.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/)?.[1];

let push = false;
if (process.stdin.isTTY && process.stdout.isTTY) {
  const answer = await ask("Push commit and tag to origin now? This triggers the GHCR image build. [y/N] ");
  push = answer.toLowerCase() === "y";
}

if (push) {
  execSync(`git push origin main ${tag}`, { stdio: "inherit" });
  console.log(repoSlug ? `\nPushed. Build: https://github.com/${repoSlug}/actions` : "\nPushed.");
} else {
  console.log(`\nNot pushed. When ready, run:\n  git push origin main ${tag}`);
}
