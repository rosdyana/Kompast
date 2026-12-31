import { z } from "zod";

/**
 * Deliberately minimal: only what's needed to boot the process at all and
 * reach the point of talking to Postgres. Microsoft Entra ID, AI provider,
 * and mail vendor config are NOT here — they live in the `system_settings`
 * DB table, configured through the /setup wizard (Entra ID, gates first
 * login) and the admin /settings page (AI + mail), so a SaaS deploy only
 * ever needs infra-level secrets in .env, never per-vendor business config.
 * See packages/core/src/settings.ts.
 */
/** docker-compose.yml blanks some vars per service (`VAR: ""`); treat an empty string as not set. */
function blankAsUnset<T extends z.ZodType>(inner: T) {
  return z.preprocess((v) => (v === "" ? undefined : v), inner);
}

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  APP_URL: z.url(),
  PORT: z.coerce.number().int().positive().default(3000),

  // What the running app (web/worker/collab) connects as — a non-superuser
  // role with no table ownership, so RLS is enforced unconditionally.
  // Postgres always exempts superusers and table owners from RLS no matter
  // what the policies say, so pointing this at the same role that runs
  // migrations makes every RLS policy in rls.sql silently inert. Verified
  // by hand against the default `postgres` Docker image, whose POSTGRES_USER
  // is a real superuser (rolsuper=t, rolbypassrls=t).
  DATABASE_URL: z.url(),
  // Owner/superuser connection, used by packages/db/src/migrate.ts to run
  // schema migrations and to bootstrap the app and service roles. Optional
  // at runtime: docker-compose.yml blanks it for web/collab/worker so the
  // long-running containers never hold superuser credentials — they use
  // DATABASE_SERVICE_URL instead. migrate.ts requires it.
  DATABASE_ADMIN_URL: blankAsUnset(z.url().optional()),
  // The RLS-exempt connection the running app uses for the few deliberate
  // cross-tenant paths (packages/db's `adminDb`: collab persistence, guest
  // share links, the worker's queue claims, the JIRA migration runner): a
  // NON-superuser role with BYPASSRLS and data-only grants, created by
  // migrate.ts (bootstrapServiceRole). Unset = fall back to
  // DATABASE_ADMIN_URL (dev, tests, older installs).
  DATABASE_SERVICE_URL: blankAsUnset(z.url().optional()),

  REDIS_URL: z.url(),

  // Signs sessions AND derives the at-rest encryption key for secrets
  // stored in system_settings (packages/core/src/crypto.ts) — must exist
  // before ANY config UI can run, so it's the one secret that can never
  // move out of .env.
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),

  // Attachment storage. "local" (default) needs nothing else and writes to
  // a disk volume via apps/web's own signed-URL-emulating route — meant
  // for dev/CI, not a real multi-instance deploy. "gcs" is production:
  // still infra-level config even though it's vendor-shaped, because the
  // service-account JSON must be mounted into the container regardless, so
  // there's no real benefit to making it UI-configurable the way Entra/
  // AI/mail are (see packages/storage).
  STORAGE_DRIVER: z.enum(["local", "gcs"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./.data/attachments"),
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  GCS_BUCKET: z.string().optional(),
  GCS_PROJECT_ID: z.string().optional(),

  COLLAB_WS_URL: z.url(),
  COLLAB_INTERNAL_PORT: z.coerce.number().int().positive().default(1234),
  // Where apps/worker reaches apps/collab's internal HTTP route (the Notion relink edits a page's live document there).
  // Unset means the same host on COLLAB_INTERNAL_PORT, which fits `pnpm dev`; infra/docker-compose.yml points the worker
  // container at the collab service. See collabInternalUrl().
  COLLAB_INTERNAL_URL: blankAsUnset(z.url().optional()),

  // Dev-only Microsoft-Entra bypass (apps/web/src/lib/auth.ts) — a fixed
  // "dev-admin" account signed in with a password instead of a real Entra
  // tenant, for local debugging where no Entra app is registered. Gated by
  // BOTH this flag AND NODE_ENV !== "production" so a misconfigured/missing
  // NODE_ENV alone can never expose it. DEV_ADMIN_PASSWORD is required only
  // when this is actually turned on (enforced in auth.ts, not here, so this
  // schema stays true to its own "deliberately minimal" boot-time contract).
  ENABLE_DEV_LOGIN: z.enum(["true", "false"]).default("false"),
  DEV_ADMIN_PASSWORD: z.string().min(8).optional(),

  // Stakeholder-demo mode (apps/web/src/lib/demo.ts). Unlike dev login this
  // DOES work with NODE_ENV=production — a hosted demo runs the real
  // production images — so it is gated by an access code instead: seeded
  // demo personas' password IS the code, public sign-up stays disabled, and
  // only accounts in DEMO_PERSONAS are offered. Only ever enable it on a
  // deployment holding nothing but seeded demo data. DEMO_ACCESS_CODE is
  // required when on (enforced in demo.ts, same reasoning as above).
  DEMO_MODE: z.enum(["true", "false"]).default("false"),
  DEMO_ACCESS_CODE: z.string().min(8).optional(),
  // Comma-separated hostnames that user-chosen outbound requests (automation
  // webhooks, JIRA import/migration) may reach even though they resolve to a
  // private address — e.g. an on-prem JIRA on the internal network. Every
  // other private/loopback/link-local destination is refused; see
  // packages/core/src/net-guard.ts. Link-local (cloud metadata) is never exempt.
  OUTBOUND_ALLOW_PRIVATE_HOSTS: z.string().optional(),
  // Optional one-time secret for the unauthenticated /setup page. When set,
  // the first-run form must include it — so on a fresh deploy whoever
  // reaches the URL first can't pick the Entra tenant (whose first sign-in
  // becomes the founding super admin). infra/install.sh generates and
  // prints one. Unset = previous behavior (first submitter wins).
  SETUP_TOKEN: z.string().min(16).optional(),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

/**
 * ENABLE_DEV_LOGIN enables password sign-in for a fixed dev-admin account.
 * NODE_ENV defaults to "development" in the schema, so an unset NODE_ENV
 * must not be enough to turn it on: require NODE_ENV to be set explicitly
 * in the raw source. Checks the source object, not the defaulted value.
 */
export function assertDevLoginAllowed(source: NodeJS.ProcessEnv): void {
  if (source.ENABLE_DEV_LOGIN !== "true") return;
  if (source.NODE_ENV === "development" || source.NODE_ENV === "test") return;
  // Explicit production: dev login is already forced off there (apps/web's
  // getDevAdminConfig), so a leftover flag must not take the app down.
  if (source.NODE_ENV === "production") return;
  const actual = source.NODE_ENV === undefined ? "unset" : `"${source.NODE_ENV}"`;
  throw new Error(
    `Invalid environment configuration. Refusing to boot.\n` +
      `  - ENABLE_DEV_LOGIN: "true" requires NODE_ENV to be set explicitly to "development" or "test" (NODE_ENV is ${actual}). ` +
      `NODE_ENV is not defaulted for this check.`,
  );
}

/**
 * Validates process.env against the schema and throws with a readable,
 * field-by-field message on the first boot rather than failing deep inside
 * a request handler.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (cached) return cached;

  assertDevLoginAllowed(source);
  const parsed = schema.safeParse(source);
  if (parsed.success && parsed.data.STORAGE_DRIVER === "gcs") {
    const missing = (["GOOGLE_APPLICATION_CREDENTIALS", "GCS_BUCKET", "GCS_PROJECT_ID"] as const).filter(
      (key) => !parsed.data[key],
    );
    if (missing.length > 0) {
      throw new Error(
        `Invalid environment configuration. Refusing to boot.\n` +
          missing.map((k) => `  - ${k}: required when STORAGE_DRIVER=gcs`).join("\n"),
      );
    }
  }
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(
      `Invalid environment configuration. Refusing to boot.\n${issues}\n\nCopy .env.example to .env and fill in every value.`,
    );
  }

  cached = parsed.data;
  return cached;
}

/** The base URL apps/worker calls apps/collab's internal routes on (COLLAB_INTERNAL_URL, else 127.0.0.1 on COLLAB_INTERNAL_PORT). */
export function collabInternalUrl(env: Pick<Env, "COLLAB_INTERNAL_URL" | "COLLAB_INTERNAL_PORT">): string {
  return (env.COLLAB_INTERNAL_URL ?? `http://127.0.0.1:${env.COLLAB_INTERNAL_PORT}`).replace(/\/+$/, "");
}

