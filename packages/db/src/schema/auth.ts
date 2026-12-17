import { pgTable, text, timestamp, boolean, integer, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Better Auth core + `organization` + `apiKey` + `jwt` plugin tables.
 *
 * Field names follow Better Auth's documented schema as of the version
 * pinned in apps/web/package.json. Before the first migration, run
 * `pnpm --filter @kompast/web exec better-auth generate` against the real
 * auth config (apps/web/src/lib/auth.ts) and diff it against this file —
 * plugin schemas occasionally gain columns across minor versions.
 *
 * `organization` in Better Auth IS our workspace (see plan: "Multi-workspace
 * from day one"). We never rename the table because Better Auth's plugin
 * code queries it by name internally.
 */

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  /**
   * Kompast-only, not Better Auth's: set on every sign-in by
   * apps/web/src/lib/auth.ts's databaseHooks.session.create.after (a new
   * session is a sign-in; refreshing one doesn't create a row). Kept on the
   * user rather than derived from max(session.created_at), because sign-out
   * and expiry delete session rows. Null = never signed in since this column
   * was added (the migration backfills from whatever sessions still exist).
   */
  lastLoginAt: timestamp("last_login_at"),
  /**
   * Kompast-only: when the user last made an authenticated request (session
   * cookie or PAT), written by apps/web/src/lib/last-seen.ts's touchLastSeen,
   * throttled to at most once per 5 minutes per user. Unlike lastLoginAt this
   * advances while a long-lived session stays valid — it's the "Last active"
   * shown on /settings → Members. Null = no activity recorded yet.
   */
  lastSeenAt: timestamp("last_seen_at"),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  activeOrganizationId: text("active_organization_id"),
  /** Required by Better Auth's organization plugin when teams are enabled (1.7.3+ schema check). Unused by Kompast itself. */
  activeTeamId: text("active_team_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  /**
   * Added (NOT NULL) for Better Auth 1.7.0–1.7.2's issuer-scoped account
   * identity; 1.7.3+ reverted that and never writes this column, so it is
   * nullable now (a NOT NULL here makes every account insert fail — Better
   * Auth's startup schema check reports it). Kept rather than dropped so
   * existing rows' values survive; see the 1.7 upgrade guide.
   */
  issuer: text("issuer"),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** = workspace. Do not rename — Better Auth's `organization` plugin owns this table. */
export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const member = pgTable(
  "member",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    /**
     * The workspace's single transferable super admin — distinct from role
     * "owner"/"admin" (packages/core/src/settings.ts's requireSystemAdmin
     * treats those as equivalent for /settings access; a workspace can have
     * several of those). At most one true per organizationId, enforced by
     * member_org_super_admin_uq below. Set for the founding owner by
     * apps/web/src/lib/auth.ts's databaseHooks.user.create.after; changed
     * afterwards only via packages/core/src/permissions.ts's
     * transferSuperAdmin (atomic unset-old/set-new swap, which also
     * promotes the new holder's role to at least "admin" if it wasn't —
     * required so Better Auth's own org+teams plugin endpoints, which check
     * member.role directly, keep working for the new super admin).
     */
    isSuperAdmin: boolean("is_super_admin").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // Postgres can't express "at most one true row per organizationId" any
    // other way short of a trigger. Checked per-statement (not deferred),
    // which is why transferSuperAdmin does two sequential UPDATEs (unset
    // old holder, then set new holder) inside one tx, never a single
    // UPDATE that could momentarily violate it.
    uniqueIndex("member_org_super_admin_uq")
      .on(t.organizationId)
      .where(sql`${t.isSuperAdmin} = true`),
    // The membership check runs on every request, by user within a workspace.
    index("member_org_user_idx").on(t.organizationId, t.userId),
  ],
);

export const team = pgTable("team", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /**
   * Denormalized member count. Was originally plugin-managed (Better Auth's
   * org+teams plugin bumps this on join/leave) but team_member rows are now
   * created/destroyed exclusively via packages/core/src/team.ts's
   * addTeamMember/removeTeamMember (not the plugin's own
   * auth.api.addTeamMember/removeTeamMember — see that file's doc comment
   * for why), which re-implements this same increment/decrement itself.
   * Those two functions are the only sanctioned writers — never write to
   * this directly anywhere else.
   */
  memberCount: integer("member_count").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at"),
});

export const teamMember = pgTable("team_member", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => team.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Plugin-managed uniqueness key preventing duplicate (team, user) rows — not app-facing. */
  membershipKey: text("membership_key").unique(),
  /**
   * Kompast-specific — Better Auth's organization+teams plugin has no
   * concept of a per-team role, only membership. Every row the plugin
   * itself creates (auth.api.addTeamMember) gets the default "member";
   * promoted to "admin" only via packages/core/src/team.ts's
   * setTeamMemberRole. Intended values "admin" | "member", same soft-enum
   * convention as project_member.role / page_permission.role elsewhere in
   * this schema — no DB check constraint, validated in TS.
   */
  role: text("role").notNull().default("member"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  // Backs rls.sql's kompast_my_team_ids(), evaluated on every
  // project/issue/page read — membership_key's unique index leads with
  // team_id, so it can't serve a lookup by user.
  index("team_member_user_idx").on(t.userId, t.teamId),
]);

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  teamId: text("team_id").references(() => team.id, { onDelete: "set null" }),
  /**
   * Kompast-specific, like team_member.role — the team role ("admin" |
   * "member") a team-scoped invitation grants on accept. The plugin never
   * reads or writes it; packages/core/src/team.ts's createTeamInvitation
   * sets it and acceptTeamInvitation applies it. Null on plain
   * workspace-level invitations.
   */
  teamRole: text("team_role"),
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  inviterId: text("inviter_id")
    .notNull()
    .references(() => user.id),
});

/**
 * Personal access tokens — REST API + MCP auth both key off this table.
 * Owned by the `@better-auth/api-key` plugin (table name "apikey", no
 * underscore — do not rename). Field list matches its real `apiKeySchema`
 * as of 1.7.2; do not add columns here — the plugin does not know about
 * them. Kompast-specific scoping (organizationId, project allowlist) lives
 * in the plugin's own `metadata` jsonb column instead, so this table stays
 * exactly what the plugin expects on every version bump.
 */
export const apikey = pgTable("apikey", {
  id: text("id").primaryKey(),
  configId: text("config_id").notNull(),
  name: text("name"),
  start: text("start"),
  prefix: text("prefix"),
  /** Better Auth stores only a hash; the raw `kmp_…` value is shown once at creation. */
  key: text("key").notNull(),
  /** userId — configured via `references: "user"` in the apiKey() plugin options. */
  referenceId: text("reference_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  refillInterval: integer("refill_interval"),
  refillAmount: integer("refill_amount"),
  lastRefillAt: timestamp("last_refill_at"),
  enabled: boolean("enabled").notNull().default(true),
  rateLimitEnabled: boolean("rate_limit_enabled").notNull().default(true),
  rateLimitTimeWindow: integer("rate_limit_time_window"),
  rateLimitMax: integer("rate_limit_max"),
  requestCount: integer("request_count").notNull().default(0),
  remaining: integer("remaining"),
  lastRequest: timestamp("last_request"),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  /** { organizationId, projectAllowlist } — Kompast scoping, see plan §"REST API + MCP". */
  metadata: jsonb("metadata"),
  /** { "issues": ["read","write"], "pages": ["read"], ... } */
  permissions: jsonb("permissions"),
});

/** Kompast-specific: Entra AD group object-id -> workspace role / team, editable by workspace admins. */
export const entraGroupMap = pgTable("entra_group_map", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  entraGroupId: text("entra_group_id").notNull(),
  role: text("role").notNull().default("member"),
  teamId: text("team_id").references(() => team.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const auditLog = pgTable("audit_log", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  actorId: text("actor_id").references(() => user.id),
  /** 'user' | 'automation' | 'mcp' | 'api' — see plan §"REST API + MCP", attribution */
  origin: text("origin").notNull().default("user"),
  originClient: text("origin_client"),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
