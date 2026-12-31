<div align="center">

# Kompast

**A self-hosted workspace for docs, projects and automation.**

Real-time collaborative docs, Jira-style boards and sprints, visual workflow automation and AI assistance, all in one Postgres-backed workspace.

[Features](#features) · [Screenshots](#screenshots) · [Quick start](#quick-start) · [Deployment](#deployment) · [API & MCP](#rest-api--mcp) · [Architecture](#architecture)

</div>

---

## Why Kompast

Most teams split their work across a docs tool and an issue tracker, then spend time keeping the two in sync. Kompast keeps both in one place: docs and issues share a workspace, link to each other, embed each other, and can be searched together. It runs on your own infrastructure, so your data stays with you.

- **Docs and issues together.** Live board embeds inside pages, doc↔issue links, backlinks and one search across both.
- **Self-hosted.** Docker Compose behind your own reverse proxy, with Postgres row-level security isolating every team's content.
- **One API surface.** The UI, the REST API and the MCP server all call the same domain layer, so they never disagree about what's allowed.
- **Configured in the app.** Single sign-on, AI provider, mail vendor and embeddings are set from the admin UI with no redeploy.

## Features

### Docs
- Real-time collaborative editing (BlockNote + Yjs) with a nested page tree, emoji icons, favorites and breadcrumbs.
- Spaces: shared **Workspace** docs, team and project docs, and a **Private** space visible only to you.
- Share a private page with specific people and it moves to **Shared**, sub-pages included.
- Per-page access lists, version history, templates, trash and restore, share links (sign-in required by default; public links only after a confirmation), `@mention` backlinks and live board embeds.
- Export a doc as PDF (browser print): the **Page actions** menu's "Export as PDF" opens the browser print dialog on the live page, so mermaid diagrams and images print as on screen. Sidebar, toolbar, comments and editor handles are left out, and the output is always light-themed.
- Paste or drag-drop an image file (PNG, JPEG, GIF, WebP) into a doc, a doc comment, an issue description or an issue comment: it uploads and shows inline. Doc images are stored with the page; issue images are stored as issue attachments.
- Mermaid diagrams: a code block in the `mermaid` language (or `/diagram`) renders as a live diagram under its source, in the editor and on guest share links.
- Edit your own issue and doc comments. An edited comment shows "(edited)"; clicking it lists every earlier version, and an issue's History tab records the edit. Editing works from the UI, REST (`PATCH …/comments/{id}`) and MCP (`edit_issue_comment`, `edit_page_comment`).
- `@mention` people in a doc body or a doc comment: they get a notification if they can see the page. Comments render the same rich text as issue comments.
- `@`-mention an issue in a doc body (by key or title), or paste an issue link from this instance, and it becomes an issue chip. The paste is resolved with the reader's own visibility, so an issue they can't see stays a plain link. Board cards, table and backlog rows, and embedded board views have a Copy link action.
- Team docs: any team member can write one; members can trash or delete only their own, team admins any.
- Every sidebar doc row has a **⋯** menu: rename (inline), add a page inside, **Move to…** (a searchable picker of spaces and other docs, so a page can become a sub-page), duplicate (sub-pages included), copy link, favorite, and move to trash with undo. Restoring a trashed page brings back the sub-pages trashed with it. Rows also drag and drop: drop on the middle of a row to nest, on its top or bottom edge to reorder, or on a section header to move to that space's top level (a drop that changes space asks for confirmation).
- The sidebar updates live: pages, projects and teams others create, rename, move or trash show up without a refresh.
- **Databases** (like Notion's): a database is a page whose rows are pages. Columns can be text, number, select, multi-select, date, person, checkbox or URL. Each database has several views (table or board), each with its own filters (AND/OR groups, one level deep), multi-level sort, visible columns and widths. Changing a view's filter or sort applies only to you until someone with edit access chooses **Save for everyone**. A database can be embedded in any doc as a linked view, and a table in a doc can be turned into a database from its block menu.

### Boards & sprints
- Backlog with sprint containers, drag-and-drop planning, inline quick-create and start/complete with carry-over. The backlog lists only open issues: an issue in a done status drops out of it, and stays on the board and table views. Lists can be sorted by key, title or status (remembered per project in the browser); drag reordering within the backlog needs Manual order.
- Kanban boards with configurable sprint cycles and assignee swimlanes.
- Stuck-card highlighting: set "stuck after N days" on a column and cards that have sat in that status longer get an amber badge.
- Sprint table with inline editing and multi-column sort.
- Sprint docs location: a project admin can pick a doc (Project settings → Sprint docs) under which new Sprint Action and Retrospective docs are created, instead of the project root; existing docs stay where they are.
- Per-issue checklists, worklogs, issue links and watchers. The issue page's "Linked work items" section lists links by relation (blocks / is blocked by, relates to, duplicates, clones) and adds or removes them.
- The inline "+ Add issue" on the board and backlog has an issue-type picker (defaults to Task), and assignee swimlanes show a card count in every status cell.
- Burndown and cumulative-flow reports, velocity history and an epic roadmap.

### Automation
- A visual node-graph workflow builder on each project.
- Triggers on issue events or cron schedules; if/else and switch conditions.
- Actions to set fields, label, comment, notify, link, create subtasks and call outbound webhooks.
- Loop over query results and pass data between steps with `{{…}}` expressions.
- Guardrails built in: chain-depth limits, per-workflow rate limits, dry-run mode and per-node run history.

### AI
- **Writing assist** in the editor: continue, improve, shorten, expand, summarize, translate from the `/` menu. Select text and click ✨ **Ask AI** in the selection toolbar to fix grammar, rewrite, get suggestions, change tone, translate, or give your own instruction; the result is previewed and only replaces the selection when you click Replace.
- AI-drafted issue descriptions and sprint summaries.
- **Ask Kompast**: a chat that answers questions from your issues, comments and docs. It uses pgvector semantic search plus read-only lookups (issues by status, assignee or sprint; issue details; sprint reports), and only ever sees what the person asking can see. It can also draft a new issue, a comment or a doc page for you to review: nothing is created until you click Apply on the card.
- Works with Anthropic, Claude on Azure AI Foundry, Azure OpenAI, or any OpenAI-compatible endpoint.

### Teams & access control
- One workspace split into teams. Members see only their own teams' projects, issues, sprints and docs, plus shared Workspace docs.
- A transferable super admin role, team admins who manage their own members, and invitations by email.
- Enforced by Postgres row-level security, so the UI, REST, MCP and AI chat all apply the same rules.
- Private pages left behind by departed members can be recovered by the super admin, and every recovery is audit-logged.

### Migration & import
- **JIRA Cloud migration wizard.** Map statuses, issue types, priorities, people and custom fields, then import in the background.
  - Issues keep their original keys and come with sprints, comments, history, worklogs, links, watchers and attachments.
  - Scheduled catch-up syncs pick up what changed in JIRA since the import.
  - A completeness check compares both sides before you finish.
- **JIRA importer** from the live API or an exported JSON file. It's idempotent and has a dry-run mode.
- **Notion importer**, two ways in. **Connect to Notion** (recommended): paste an internal integration token, pick the pages shared with it, choose where each one goes (Workspace if you're a workspace admin, Private, or a team you're an admin of), and Kompast copies them in the background, with progress and a report. Or **upload the export .zip** (HTML or Markdown & CSV). Both rebuild the page tree with formatting, tables, images and links between pages.
  - **Fix links to Notion** (in the same dialog) turns links that still point at Notion into links to the pages they were imported as, for a whole space at once, in the background. It only links to pages imported into the same space or into Workspace, updates pages people have open as it goes, and lists the links it left on Notion because the page isn't in Kompast yet. Every Connect to Notion run does this for the spaces it imported into when it finishes, and **Repair** on a finished import runs it again with the same pages: it adds sub-pages that are missing, leaves existing pages as they are, then fixes the links.
  - Files copied in by Connect to Notion are streamed to storage, not held in memory. The per-file size limit is set by a deployment admin in **Settings → Files** (default 500 MB, up to 2 GB) and also applies to issue attachments. A file over it is skipped and listed in the import report. A reverse proxy in front of Kompast may cap request bodies lower, which limits browser uploads with the local storage driver (see `infra/Caddyfile.example`).

### And more
- Per-user, per-event notification preferences (in-app and email).
- A ⌘K command palette, a global quick-create dialog and keyboard shortcuts.
- Light and dark themes.
- UI in English, Bahasa Indonesia and Traditional Chinese.
- Clicking the version number in the sidebar opens release notes for the current and past versions, in your language.
- Pluggable file storage: local disk, or Google Cloud Storage with direct browser uploads.

## Screenshots

![Home: assigned issues, the active sprint and recently updated pages](docs/screenshots/home.png)

| | |
|---|---|
| ![Kanban board for the active sprint](docs/screenshots/board.png) | ![Backlog with active and planned sprints](docs/screenshots/backlog.png) |
| **Board.** The active sprint, with epics, labels, estimates and assignees. | **Backlog.** Plan upcoming sprints, then start and complete them. |
| ![A collaborative doc in the Workspace space](docs/screenshots/doc.png) | ![Traditional Chinese UI in dark mode](docs/screenshots/board-zh-dark.png) |
| **Docs.** Real-time collaborative pages organized into spaces. | **Localized and themed.** Traditional Chinese, dark mode. |
| ![A private page in the Private space](docs/screenshots/private-page.png) | ![Sharing a private page with one person](docs/screenshots/shared-page.png) |
| **Private pages.** Visible only to their author. | **Sharing.** Invite specific people to a page and its sub-pages. |

## Quick start

### Try the demo

The demo seeds a sample workspace with six personas across two teams. It doesn't need SSO, AI or mail configuration.

```bash
pnpm install
pnpm demo        # http://localhost:3000 — access code: kompast-demo
```

See [`docs/DEMO.md`](docs/DEMO.md) for the personas, a suggested walkthrough and hosting the demo on a server.

### Local development

**Requirements:** Node.js 22+, pnpm 10+, PostgreSQL 17 with pgvector, and Redis 7.

```bash
pnpm install
cp infra/.env.example apps/web/.env    # fill in infrastructure values
pnpm db:migrate                        # apply migrations and RLS policies
pnpm dev                               # web app (:3000) + collaboration server
```

To have Postgres and Redis started in containers for you:

```bash
pnpm dev:docker      # start dev containers, then run the app
pnpm dev:services    # start only the containers
```

Notes:
- `pnpm dev` starts both the web app and the real-time collaboration server. Docs editing needs both running.
- Only infrastructure secrets (database, Redis, auth secret, storage) go in `.env`. The app validates them at startup and refuses to boot if one is missing.
- `pnpm build`, `pnpm typecheck` and `pnpm test` run across the whole workspace. Tests run against real Postgres and Redis instances.

## Deployment

Kompast ships as Docker images (`web`, `collab`, `worker`, `migrate`) published to GitHub Container Registry.

### Installer (recommended)

On a fresh Debian or Ubuntu VM (x86_64, e.g. a GCP Compute Engine instance), as root. No clone needed:

```bash
curl -fsSL https://github.com/rosdyana/kompast/releases/latest/download/install.sh | sudo bash
```

This installs the latest **release**: the installer downloads that release's runtime files, checks each one against its `SHA256SUMS`, and pins `IMAGE_TAG` to the release version. To check the installer itself before running it as root:

```bash
curl -fsSLO https://github.com/rosdyana/kompast/releases/latest/download/install.sh
curl -fsSLO https://github.com/rosdyana/kompast/releases/latest/download/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS && sudo bash install.sh
```

Pin a specific release with `KOMPAST_VERSION=v0.4.0` (use `sudo -E`). For a private fork, export a `GITHUB_TOKEN` with read access and fetch the release with the GitHub CLI:

```bash
export GITHUB_TOKEN=ghp_...
gh release download -R <owner>/<repo> -p install.sh -p SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS && sudo -E bash install.sh
```

Or from a clone, which copies its `infra/` files instead of downloading them:

```bash
git clone https://github.com/rosdyana/kompast.git && cd kompast
sudo ./infra/install.sh
```

- Preflight checks (OS, RAM, disk, ports, Docker versions, GCP metadata, GHCR). Nothing changes until they pass. `--check` runs only this.
- Installs Docker and Caddy (automatic HTTPS) if you agree, checks that port 80 actually reaches the VM, and writes `.env` (chmod 600) with generated secrets.
- Shows your answers for review before writing anything. `--reconfigure` changes domain, storage, proxy or backups later, keeping the secrets.
- Pulls the images, runs migrations, starts the stack and waits until the app answers. Re-running upgrades: it backs up the database first, records the previous `IMAGE_TAG`, and moves `IMAGE_TAG` to the release being installed. `kompast upgrade` fetches the latest release's `install.sh` and verifies it against `SHA256SUMS` before running it (`KOMPAST_VERSION=vX.Y.Z kompast upgrade` pins one).
- Installs the daily Postgres backup and the `kompast` command. Logs go to `/var/log/kompast-install.log`.

Files live in `/opt/kompast` by default (`KOMPAST_DIR`). For unattended runs (a GCE startup script), pre-answer with `KOMPAST_*` variables and `--yes`, for example `KOMPAST_DOMAIN=kompast.example.com KOMPAST_STORAGE=local sudo -E ./infra/install.sh --yes`. `sudo ./infra/install.sh --help` lists every variable.

Day-to-day, through the `kompast` command:

```bash
kompast status | logs [svc] | restart [svc]
kompast upgrade          # re-run the installer; backs up first, removes images older than the previous release
kompast reconfigure      # change domain, storage, proxy or backups
kompast version          # IMAGE_TAG and running image digests
kompast backup | backups | restore <file>
kompast cleanup          # remove old release images (keeps current + previous), show disk use
kompast sso-reset        # if nobody can sign in: a one-time code to reopen /setup (valid 30 minutes)
```

### Manual install

### Installer (recommended)

On a fresh Debian or Ubuntu VM (x86_64, e.g. a GCP Compute Engine instance), as root. No clone needed:

```bash
curl -fsSL https://github.com/rosdyana/kompast/releases/latest/download/install.sh | sudo bash
```

This installs the latest **release**: the installer downloads that release's runtime files, checks each one against its `SHA256SUMS`, and pins `IMAGE_TAG` to the release version. To check the installer itself before running it as root:

```bash
curl -fsSLO https://github.com/rosdyana/kompast/releases/latest/download/install.sh
curl -fsSLO https://github.com/rosdyana/kompast/releases/latest/download/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS && sudo bash install.sh
```

Pin a specific release with `KOMPAST_VERSION=v0.4.0` (use `sudo -E`). For a private fork, export a `GITHUB_TOKEN` with read access and fetch the release with the GitHub CLI:

```bash
export GITHUB_TOKEN=ghp_...
gh release download -R <owner>/<repo> -p install.sh -p SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS && sudo -E bash install.sh
```

Or from a clone, which copies its `infra/` files instead of downloading them:

```bash
git clone https://github.com/rosdyana/kompast.git && cd kompast
sudo ./infra/install.sh
```

- Preflight checks (OS, RAM, disk, ports, Docker versions, GCP metadata, GHCR). Nothing changes until they pass. `--check` runs only this.
- Installs Docker and Caddy (automatic HTTPS) if you agree, checks that port 80 actually reaches the VM, and writes `.env` (chmod 600) with generated secrets.
- Shows your answers for review before writing anything. `--reconfigure` changes domain, storage, proxy or backups later, keeping the secrets.
- Pulls the images, runs migrations, starts the stack and waits until the app answers. Re-running upgrades: it backs up the database first, records the previous `IMAGE_TAG`, and moves `IMAGE_TAG` to the release being installed. `kompast upgrade` fetches the latest release's `install.sh` and verifies it against `SHA256SUMS` before running it (`KOMPAST_VERSION=vX.Y.Z kompast upgrade` pins one).
- Installs the daily Postgres backup and the `kompast` command. Logs go to `/var/log/kompast-install.log`.

Files live in `/opt/kompast` by default (`KOMPAST_DIR`). For unattended runs (a GCE startup script), pre-answer with `KOMPAST_*` variables and `--yes`, for example `KOMPAST_DOMAIN=kompast.example.com KOMPAST_STORAGE=local sudo -E ./infra/install.sh --yes`. `sudo ./infra/install.sh --help` lists every variable.

Day-to-day, through the `kompast` command:

```bash
kompast status | logs [svc] | restart [svc]
kompast upgrade          # re-run the installer; backs up first, removes images older than the previous release
kompast reconfigure      # change domain, storage, proxy or backups
kompast version          # IMAGE_TAG and running image digests
kompast backup | backups | restore <file>
kompast cleanup          # remove old release images (keeps current + previous), show disk use
kompast sso-reset        # if nobody can sign in: a one-time code to reopen /setup (valid 30 minutes)
```

### Manual install

```bash
cd infra
cp .env.example .env   # fill in every value
docker compose pull
docker compose up -d
```

- **Reverse proxy.** Services bind to `127.0.0.1`; put a reverse proxy in front (see [`infra/Caddyfile.example`](infra/Caddyfile.example)). Route `/api/collab/*` to the `collab` service *before* the catch-all route to `web`, or the WebSocket upgrade fails.
- **Migrations.** The one-shot `migrate` service runs before `web` on every deploy. It applies schema migrations, provisions a restricted application role, then applies row-level security policies.
- **Database roles.** Three roles, each **its own user**:
  - `DATABASE_ADMIN_URL`: the owner/superuser. Only the `migrate` service gets it; compose blanks it for web, collab and worker.
  - `DATABASE_URL` (`kompast_app`): every normal request, subject to row-level security. Postgres exempts table owners from RLS, so it must not be the admin role.
  - `DATABASE_SERVICE_URL` (`kompast_service`): the few deliberate RLS-exempt paths (collab persistence, guest share links, worker queue claims). `BYPASSRLS` with data-only grants, not a superuser. `migrate` creates it.

  `kompast upgrade` adds `DATABASE_SERVICE_URL` to installs that predate it. On managed Postgres that can't grant `BYPASSRLS`, set `DATABASE_SERVICE_URL` to the admin URL; the app then falls back to the old behavior.
- **Backups.** `infra/backup.sh` runs a daily `pg_dump` at 02:30 (cron, installed by the installer) into `BACKUP_DIR` (default `/var/backups/kompast`), keeps `BACKUP_RETENTION_DAYS` (default 14) days of local dumps, and copies to `BACKUP_GCS_URI` when you choose `local+gcs`. `sudo ./infra/backup.sh restore <file>` restores one after you type the database name to confirm, then re-runs `migrate` to re-apply roles and RLS. Test a restore before you need one. Local-only backups die with the VM disk, so consider a GCE snapshot schedule (the installer prints the commands).

### First run

Until single sign-on is configured, every route redirects to `/setup`.

1. Register an app in **Microsoft Entra ID** with the redirect URI `https://<your-domain>/api/auth/callback/microsoft-entra-id`.
2. Open Kompast and enter the **Tenant ID**, **Client ID** and **Client Secret** on `/setup`. Changes apply immediately, with no restart.
3. **The first person to sign in becomes the workspace owner and super admin.** Everyone else joins by invitation from a workspace or team admin.

> [!IMPORTANT]
> Kompast checks the Tenant ID, Client ID and secret with Microsoft before it saves them, so a typo is refused on the form. If sign-in still breaks later (for example, an expired secret), run `kompast sso-reset` on the server and follow the printed link to `/setup`. The current settings stay in place until you save new ones.

### Admin settings

Workspace admins can change these at `/settings` without touching `.env`:

| Setting | Options |
|---|---|
| Single sign-on | Microsoft Entra ID |
| AI provider | Anthropic, Claude on Azure AI Foundry, Azure OpenAI, OpenAI-compatible |
| Embedding provider (Ask Kompast) | Azure OpenAI, OpenAI-compatible |
| Mail vendor | Brevo, Resend, SMTP |

Secrets are encrypted at rest and never sent back to the browser.

### Google Cloud Storage (optional)

1. Create a private bucket with uniform access, close to your host.
2. Create a service account with `roles/storage.objectAdmin` on that bucket only, and download its JSON key.
3. Mount the key read-only into the containers (see `docker-compose.yml`). Then set `GOOGLE_APPLICATION_CREDENTIALS`, `GCS_BUCKET` and `GCS_PROJECT_ID` in `.env`.
4. Allow direct browser uploads. Set your domain in `infra/gcs-cors.json`'s `origin` field first, then run:
   ```bash
   gcloud storage buckets update gs://<bucket> --cors-file=infra/gcs-cors.json
   ```

## REST API & MCP

The UI, the REST API (`/api/v1`) and the MCP server (`/mcp`) all call the same domain layer, so all three enforce the same permissions. Create a personal access token at `/tokens`. A token can grant a subset of your own permissions, never more than you have.

Connect an MCP client such as Claude Code:

```bash
claude mcp add --transport http kompast https://<your-domain>/mcp \
  --header "Authorization: Bearer kmp_…"
```

`/tokens` has copy-ready setup for Claude Code, Claude Desktop, Codex and Grok, plus starter prompts. Cloud-side clients (claude.ai and Claude Desktop Connectors, the xAI API) call Kompast from the vendor's servers, so Kompast must be reachable from the public internet for them.

MCP tools cover:
- Issues, including checklists, worklogs, links, watching and archive.
- Sprints and their reports.
- Docs: read as Markdown, search, move, duplicate, versions, comments and access.
- Databases: `get_database`, `query_database` (AND/OR filters and sorts by property name), `create_database`, `add_database_property`, `create_database_row`, `update_database_row`; REST: `GET /api/v1/databases/{id}`, `POST …/query`, `POST …/rows`, `PATCH …/rows/{pageId}`.
- Automation workflows and notifications.

## Architecture

| Layer | Technology |
|---|---|
| Web app | TanStack Start (React, SSR), Tailwind CSS v4 |
| Real-time docs | BlockNote + Hocuspocus (Yjs) |
| Auth | Better Auth: Microsoft Entra ID, organizations, API keys |
| Data | PostgreSQL 17 + pgvector, Drizzle ORM, row-level security |
| Jobs | Redis + BullMQ |
| Storage | Local disk or Google Cloud Storage |
| Tooling | pnpm workspaces, Turborepo, Vitest |

```
apps/
  web        UI, REST API, MCP server, guest share routes
  collab     Real-time collaboration server (Hocuspocus)
  worker     Background jobs: mail, automation, sync, reindexing
packages/
  core       Domain logic and permission checks; every mutation lives here
  db         Schema, migrations, row-level security policies
  ai         AI provider adapters
  mail       Mail vendor adapters
  storage    File storage adapters
  import     JIRA and Notion importers
  i18n       Translations
  ui         Design tokens and UI primitives
  env        Validated environment config
infra/       Dockerfiles, Docker Compose, Caddy example
```

For implementation details and design decisions, see [`docs/ENGINEERING-NOTES.md`](docs/ENGINEERING-NOTES.md).

## Roadmap

- Importers for more tools.
- Notification digests.
- Production hardening.

## License

[MIT](LICENSE) © 2026 Rosdyana Kusuma
