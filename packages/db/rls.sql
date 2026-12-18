-- Row-level security for every tenant-scoped table.
-- Applied by packages/db/src/migrate.ts on every deploy (idempotent — safe
-- to run repeatedly), AFTER bootstrap-roles.ts has created the restricted
-- app role. It must run after that, and the app must connect as that role:
-- Postgres unconditionally exempts superusers and table owners from RLS
-- regardless of policy content, so RLS is a no-op against the role that
-- owns these tables. FORCE ROW LEVEL SECURITY is defense in depth for the
-- (should-never-happen) case of the app accidentally connecting as the
-- owner; it does not help against a superuser, which is why the separate
-- restricted role is the actual control, not this file alone.
--
-- Enforcement point: packages/db/src/tenant.ts `withTenant()` sets
-- app.current_workspace via set_config() inside the same transaction as
-- every query. A query that bypasses withTenant() sees zero rows here,
-- not "someone else's rows" — fail closed, never fail open.

alter table project enable row level security;
alter table project force row level security;
alter table issue enable row level security;
alter table issue force row level security;
alter table issue_comment enable row level security;
alter table issue_comment force row level security;
alter table issue_comment_reaction enable row level security;
alter table issue_comment_reaction force row level security;
alter table issue_comment_revision enable row level security;
alter table issue_comment_revision force row level security;
alter table issue_attachment enable row level security;
alter table issue_attachment force row level security;
alter table worklog enable row level security;
alter table worklog force row level security;
alter table issue_checklist_item enable row level security;
alter table issue_checklist_item force row level security;
alter table issue_link enable row level security;
alter table issue_link force row level security;
alter table issue_history enable row level security;
alter table issue_history force row level security;
alter table audit_log enable row level security;
alter table audit_log force row level security;
alter table entra_group_map enable row level security;
alter table entra_group_map force row level security;
alter table page enable row level security;
alter table page force row level security;
alter table link enable row level security;
alter table link force row level security;
alter table page_version enable row level security;
alter table page_version force row level security;
alter table page_permission enable row level security;
alter table page_permission force row level security;
alter table page_comment enable row level security;
alter table page_comment force row level security;
alter table page_comment_revision enable row level security;
alter table page_comment_revision force row level security;
alter table page_favorite enable row level security;
alter table page_favorite force row level security;
alter table database_property enable row level security;
alter table database_property force row level security;
alter table page_property_value enable row level security;
alter table page_property_value force row level security;
alter table database_view enable row level security;
alter table database_view force row level security;
alter table database_view_personal enable row level security;
alter table database_view_personal force row level security;
alter table share_link enable row level security;
alter table share_link force row level security;
alter table ydoc_state enable row level security;
alter table ydoc_state force row level security;
alter table idempotency_key enable row level security;
alter table idempotency_key force row level security;
alter table sprint enable row level security;
alter table sprint force row level security;
alter table sprint_issue enable row level security;
alter table sprint_issue force row level security;
alter table sprint_snapshot enable row level security;
alter table sprint_snapshot force row level security;
alter table notification enable row level security;
alter table notification force row level security;
alter table notification_pref enable row level security;
alter table notification_pref force row level security;
alter table email_outbox enable row level security;
alter table email_outbox force row level security;
alter table automation_workflow enable row level security;
alter table automation_workflow force row level security;
alter table automation_node enable row level security;
alter table automation_node force row level security;
alter table automation_edge enable row level security;
alter table automation_edge force row level security;
alter table automation_workflow_event enable row level security;
alter table automation_workflow_event force row level security;
alter table automation_workflow_run enable row level security;
alter table automation_workflow_run force row level security;
alter table automation_workflow_run_step enable row level security;
alter table automation_workflow_run_step force row level security;
alter table ai_usage enable row level security;
alter table ai_usage force row level security;
alter table import_run enable row level security;
alter table import_run force row level security;
alter table external_ref enable row level security;
alter table external_ref force row level security;
alter table jira_migration enable row level security;
alter table jira_migration force row level security;
alter table notion_migration enable row level security;
alter table notion_migration force row level security;
alter table embedding enable row level security;
alter table embedding force row level security;
alter table embedding_index_queue enable row level security;
alter table embedding_index_queue force row level security;
alter table ai_thread enable row level security;
alter table ai_thread force row level security;
alter table ai_message enable row level security;
alter table ai_message force row level security;
alter table issue_property_definition enable row level security;
alter table issue_property_definition force row level security;
alter table priority_level enable row level security;
alter table priority_level force row level security;

-- apps/collab (Yjs persistence) and the public /s/:token guest route both
-- connect via the admin connection instead of kompast_app, and so bypass
-- every policy below regardless (table ownership, same exemption RLS
-- itself warns about elsewhere in this file). That is deliberate, not an
-- oversight: neither has a workspace-scoped session to set
-- app.current_workspace from — collab authenticates a WS connection by a
-- signed per-page token (packages/core/collab-token.ts) and a guest has no
-- session at all (see plan §Auth, "Guests are not sessions") — so there is
-- no GUC these policies could check in either case. The policies here
-- exist for defense in depth against the kompast_app role specifically:
-- if app code ever queries ydoc_state or share_link directly instead of
-- going through collab/share-link.ts, it fails closed instead of leaking
-- cross-tenant rows.
--
-- apps/worker is a third such exception, for email_outbox,
-- automation_workflow_event/automation_workflow_run_step, and
-- embedding_index_queue: claiming pending rows
-- (packages/core/src/email.ts's claimPendingEmails,
-- packages/core/src/automation-engine.ts's claimPendingWorkflowEvents/
-- claimDueWorkflowSteps, packages/core/src/rag.ts's claimPendingReindexTasks)
-- is a system-wide scan across every workspace's queue in one process, not
-- one workspace's request — there is no single app.current_workspace to
-- set for that query, so all three also connect via the admin connection.
-- The policies above still guard these tables against the kompast_app
-- role for the same defense-in-depth reason.

-- ── Team-scoped visibility ─────────────────────────────────────────────
-- On top of workspace isolation, content is visible only to the
-- workspace's super admin or to members of the owning team (see
-- docs/superpowers/specs/2026-10-12-team-scoped-visibility-design.md).
-- `project` is the root: every project-owned table below filters through
-- `select id from project`, and Postgres applies project's own policy
-- inside that subquery, so they inherit team scoping without repeating it.
-- Same inheritance trick the issue_comment -> issue policies already used.
--
-- Both helpers read member/team_member, which have no RLS (Better Auth's
-- own tables), so plain SECURITY INVOKER is enough. Single-statement SQL
-- functions marked STABLE get inlined by the planner, and their bodies are
-- uncorrelated with the outer row, so they run once per statement, not
-- once per row.
create or replace function kompast_is_super_admin() returns boolean
  language sql stable as $$
    select exists (
      select 1 from member
      where organization_id = current_setting('app.current_workspace', true)
        and user_id = current_setting('app.current_user', true)
        and is_super_admin
    )
  $$;

create or replace function kompast_my_team_ids() returns setof text
  language sql stable as $$
    select tm.team_id from team_member tm
    join team t on t.id = tm.team_id
    where t.organization_id = current_setting('app.current_workspace', true)
      and tm.user_id = current_setting('app.current_user', true)
  $$;

drop policy if exists tenant_isolation_project on project;
-- team_id null (legacy "Unassigned" projects) matches neither branch of
-- the OR for a non-super-admin, so those are super-admin-only until
-- assigned to a team — deliberate, never visible-to-all.
create policy tenant_isolation_project on project
  using (
    organization_id = current_setting('app.current_workspace', true)
    and (kompast_is_super_admin() or team_id in (select kompast_my_team_ids()))
  );

drop policy if exists tenant_isolation_issue on issue;
create policy tenant_isolation_issue on issue
  using (
    organization_id = current_setting('app.current_workspace', true)
    and project_id in (select id from project)
  );

drop policy if exists tenant_isolation_audit_log on audit_log;
create policy tenant_isolation_audit_log on audit_log
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_entra_group_map on entra_group_map;
create policy tenant_isolation_entra_group_map on entra_group_map
  using (organization_id = current_setting('app.current_workspace', true));

-- The apikey table (owned by @better-auth/api-key) deliberately has NO
-- RLS — confirmed by hand (P3): Better Auth's own plugin endpoints
-- (createApiKey/listApiKeys/deleteApiKey/verifyApiKey) write through the
-- drizzle adapter directly, never through withTenant(), so there is no
-- app.current_user GUC set when they run — an RLS policy checking it
-- rejects the plugin's OWN inserts with "new row violates row-level
-- security policy". A previous version of this file had exactly that
-- policy; it silently made every api-key create/list/delete call fail.
-- Security here comes from the plugin's own logic instead, same as
-- system_settings (see packages/db/src/schema/settings.ts): list/update
-- /delete are scoped to the calling session's own user internally, and
-- verifyApiKey looks up by the raw key value, which nothing can spoof
-- without possessing the token. Workspace binding (which org a token
-- acts in) lives in the jsonb `metadata` column and is checked explicitly
-- in apps/web/src/lib/api-auth.ts, not by a GUC-based policy. A future
-- workspace-admin "view/revoke org-wide" screen queries this table
-- through adminDb with an explicit metadata->>'organizationId' filter,
-- gated by requireSystemAdmin in application code — never a blanket RLS
-- bypass and never the restricted kompast_app role.
alter table apikey disable row level security;
drop policy if exists tenant_isolation_apikey on apikey;

-- invitation is the same shape of exception as apikey directly above: the
-- organization plugin's own invitation endpoints (createInvitation/
-- acceptInvitation/rejectInvitation/cancelInvitation/listInvitations, all
-- wired through auth.api.* in apps/web/src/lib/server-fns/{members,
-- invitations}.ts) write through the drizzle adapter directly, never
-- through withAuthorizedTenant() — there is no app.current_workspace GUC
-- set when they run, so a policy checking it would reject the plugin's
-- OWN inserts (createInvitation's INSERT would violate its own
-- organization_id = current_setting(...) check). Security here is the
-- plugin's own session-based logic instead (acceptInvitation checks the
-- accepting session's email against invitation.email; listInvitations/
-- cancelInvitation are additionally gated by requireSystemAdmin in
-- apps/web before this app ever calls them) — same treatment as
-- system_settings and apikey, never a blanket RLS bypass elsewhere.
alter table invitation disable row level security;
drop policy if exists tenant_isolation_invitation on invitation;

-- Tables scoped only indirectly (via issue_id -> issue.organization_id)
-- join through issue, so they inherit isolation from the issue policy
-- above as long as every read/write goes through withTenant()'s tx.
--
-- These use a correlated EXISTS, not `issue_id in (select id from issue ...)`.
-- The uncorrelated IN is not hashed for a single-row check, so Postgres
-- re-scans the whole issue table on every insert into these tables (every
-- issue in every workspace), which made JIRA imports quadratic. EXISTS looks
-- the one issue up by primary key. The issue policy still applies inside the
-- subquery, so the rows visible are the same.
drop policy if exists tenant_isolation_issue_comment on issue_comment;
create policy tenant_isolation_issue_comment on issue_comment
  using (
    exists (
      select 1 from issue i
      where i.id = issue_comment.issue_id
        and i.organization_id = current_setting('app.current_workspace', true)
    )
  );

-- Reactions inherit visibility from their comment (and so from the issue's
-- team). Per-user rows, so the write policies also pin user_id to the caller:
-- a user can only add or remove their own reactions. There is deliberately
-- no UPDATE policy, so a reaction row is never edited in place.
-- Earlier versions of an edited issue comment inherit visibility from the
-- comment (and so from the issue's team). Who may edit is checked in core
-- (updateComment: author only), not here.
drop policy if exists tenant_isolation_issue_comment_revision on issue_comment_revision;
create policy tenant_isolation_issue_comment_revision on issue_comment_revision
  using (
    exists (select 1 from issue_comment c where c.id = issue_comment_revision.comment_id)
  );

drop policy if exists tenant_isolation_issue_comment_reaction_select on issue_comment_reaction;
create policy tenant_isolation_issue_comment_reaction_select on issue_comment_reaction
  for select
  using (comment_id in (select id from issue_comment));

drop policy if exists tenant_isolation_issue_comment_reaction_insert on issue_comment_reaction;
create policy tenant_isolation_issue_comment_reaction_insert on issue_comment_reaction
  for insert
  with check (
    comment_id in (select id from issue_comment)
    and user_id = current_setting('app.current_user', true)
  );

drop policy if exists tenant_isolation_issue_comment_reaction_delete on issue_comment_reaction;
create policy tenant_isolation_issue_comment_reaction_delete on issue_comment_reaction
  for delete
  using (
    comment_id in (select id from issue_comment)
    and user_id = current_setting('app.current_user', true)
  );

drop policy if exists tenant_isolation_worklog on worklog;
create policy tenant_isolation_worklog on worklog
  using (
    exists (
      select 1 from issue i
      where i.id = worklog.issue_id
        and i.organization_id = current_setting('app.current_workspace', true)
    )
  );

drop policy if exists tenant_isolation_issue_checklist_item on issue_checklist_item;
create policy tenant_isolation_issue_checklist_item on issue_checklist_item
  using (
    exists (
      select 1 from issue i
      where i.id = issue_checklist_item.issue_id
        and i.organization_id = current_setting('app.current_workspace', true)
    )
  );

drop policy if exists tenant_isolation_issue_link on issue_link;
create policy tenant_isolation_issue_link on issue_link
  using (
    exists (
      select 1 from issue i
      where i.id = issue_link.from_issue_id
        and i.organization_id = current_setting('app.current_workspace', true)
    )
  );

drop policy if exists tenant_isolation_issue_attachment on issue_attachment;
create policy tenant_isolation_issue_attachment on issue_attachment
  using (
    exists (
      select 1 from issue i
      where i.id = issue_attachment.issue_id
        and i.organization_id = current_setting('app.current_workspace', true)
    )
  );

-- issue_property_definition joins through project instead of issue (it's a
-- project-level field-schema definition, not an issue row) — otherwise the
-- same indirect-isolation shape as the issue_comment/worklog/issue_link/
-- issue_attachment policies above. Unlike board/board_column/workflow_status
-- (which predate this and have no RLS at all — a known, pre-existing gap),
-- this is a brand-new table, so it gets real RLS from day one.
drop policy if exists tenant_isolation_issue_property_definition on issue_property_definition;
create policy tenant_isolation_issue_property_definition on issue_property_definition
  using (project_id in (select id from project));

-- priority_level joins through project instead of issue (it's a
-- project-level configuration table, not an issue row) — same indirect-
-- isolation shape as issue_property_definition. A brand-new table, so it
-- gets real RLS from day one.
drop policy if exists tenant_isolation_priority_level on priority_level;
create policy tenant_isolation_priority_level on priority_level
  using (project_id in (select id from project));

drop policy if exists tenant_isolation_issue_history on issue_history;
create policy tenant_isolation_issue_history on issue_history
  using (
    exists (
      select 1 from issue i
      where i.id = issue_history.issue_id
        and i.organization_id = current_setting('app.current_workspace', true)
    )
  );

drop policy if exists tenant_isolation_page on page;
-- A page's space: project (project_id set — visible iff the project is),
-- team (team_id set — visible to that team and the super admin), or the
-- shared Workspace space (all null — every member), or a user's Private
-- space (private_owner_id set — that user only). page_single_space_ck
-- guarantees at most one of the three is set.
--
-- Private has no blanket kompast_is_super_admin() branch: Notion's Private
-- section "can't be seen by the people in your workspace", owners included.
-- Because USING doubles as WITH CHECK, the same clause also stops anyone
-- creating or moving a page into another user's Private space.
--
-- Two narrower ways in:
--  * shared_with (Notion's "Shared" section): people the owner invited.
--    A denormalized list on the page itself, because reading
--    page_permission here would recurse (its policy reads page).
--  * the super admin, only for pages whose owner is no longer a member of
--    this workspace, so a departed person's notes can be recovered
--    (packages/core/src/page-recovery.ts). A current member's private pages
--    stay invisible to them.
create policy tenant_isolation_page on page
  using (
    organization_id = current_setting('app.current_workspace', true)
    and (project_id is null or project_id in (select id from project))
    and (team_id is null or kompast_is_super_admin() or team_id in (select kompast_my_team_ids()))
    and (
      private_owner_id is null
      or private_owner_id = current_setting('app.current_user', true)
      or shared_with @> array[current_setting('app.current_user', true)]
      or (
        kompast_is_super_admin()
        and private_owner_id not in (
          select user_id from member where organization_id = current_setting('app.current_workspace', true)
        )
      )
    )
  );

drop policy if exists tenant_isolation_link on link;
create policy tenant_isolation_link on link
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_page_version on page_version;
create policy tenant_isolation_page_version on page_version
  using (page_id in (select id from page));

drop policy if exists tenant_isolation_page_permission on page_permission;
create policy tenant_isolation_page_permission on page_permission
  using (page_id in (select id from page));

drop policy if exists tenant_isolation_page_comment on page_comment;
create policy tenant_isolation_page_comment on page_comment
  using (page_id in (select id from page));

-- Earlier versions of an edited doc comment inherit visibility from the
-- comment (and so from the page).
drop policy if exists tenant_isolation_page_comment_revision on page_comment_revision;
create policy tenant_isolation_page_comment_revision on page_comment_revision
  using (comment_id in (select id from page_comment));

drop policy if exists tenant_isolation_page_favorite on page_favorite;
create policy tenant_isolation_page_favorite on page_favorite
  using (page_id in (select id from page));

-- Databases (Notion-style): schema, values and views inherit visibility from the
-- database/row page, like page_version. A personal view config is also private
-- to its user. Written as a correlated EXISTS rather than `page_id in (select id
-- from page)`: the IN form is a hashed subplan that scans (and RLS-filters) the
-- whole page table once per statement, ~40 ms at a few thousand pages even to
-- read 100 rows; EXISTS is an index lookup per row touched. Same visibility.
drop policy if exists tenant_isolation_database_property on database_property;
create policy tenant_isolation_database_property on database_property
  using (exists (select 1 from page where page.id = database_property.database_page_id));

drop policy if exists tenant_isolation_page_property_value on page_property_value;
create policy tenant_isolation_page_property_value on page_property_value
  using (exists (select 1 from page where page.id = page_property_value.page_id));

drop policy if exists tenant_isolation_database_view on database_view;
create policy tenant_isolation_database_view on database_view
  using (exists (select 1 from page where page.id = database_view.database_page_id));

drop policy if exists tenant_isolation_database_view_personal on database_view_personal;
create policy tenant_isolation_database_view_personal on database_view_personal
  using (
    user_id = current_setting('app.current_user', true)
    and view_id in (select id from database_view)
  );

drop policy if exists tenant_isolation_share_link on share_link;
create policy tenant_isolation_share_link on share_link
  using (page_id in (select id from page));

drop policy if exists tenant_isolation_ydoc_state on ydoc_state;
create policy tenant_isolation_ydoc_state on ydoc_state
  using (page_id in (select id from page));

drop policy if exists tenant_isolation_idempotency_key on idempotency_key;
create policy tenant_isolation_idempotency_key on idempotency_key
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_sprint on sprint;
-- board has no RLS of its own (pre-existing gap, see
-- issue_property_definition's comment), so this reaches project through it.
create policy tenant_isolation_sprint on sprint
  using (
    organization_id = current_setting('app.current_workspace', true)
    and board_id in (select id from board where project_id in (select id from project))
  );

drop policy if exists tenant_isolation_sprint_issue on sprint_issue;
create policy tenant_isolation_sprint_issue on sprint_issue
  using (
    sprint_id in (
      select id from sprint
      where organization_id = current_setting('app.current_workspace', true)
    )
  );

drop policy if exists tenant_isolation_sprint_snapshot on sprint_snapshot;
create policy tenant_isolation_sprint_snapshot on sprint_snapshot
  using (
    sprint_id in (
      select id from sprint
      where organization_id = current_setting('app.current_workspace', true)
    )
  );

drop policy if exists tenant_isolation_notification on notification;
create policy tenant_isolation_notification on notification
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_notification_pref on notification_pref;
create policy tenant_isolation_notification_pref on notification_pref
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_email_outbox on email_outbox;
create policy tenant_isolation_email_outbox on email_outbox
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_automation_workflow on automation_workflow;
create policy tenant_isolation_automation_workflow on automation_workflow
  using (
    organization_id = current_setting('app.current_workspace', true)
    and project_id in (select id from project)
  );

drop policy if exists tenant_isolation_automation_node on automation_node;
create policy tenant_isolation_automation_node on automation_node
  using (workflow_id in (select id from automation_workflow where organization_id = current_setting('app.current_workspace', true)));

drop policy if exists tenant_isolation_automation_edge on automation_edge;
create policy tenant_isolation_automation_edge on automation_edge
  using (workflow_id in (select id from automation_workflow where organization_id = current_setting('app.current_workspace', true)));

drop policy if exists tenant_isolation_automation_workflow_event on automation_workflow_event;
create policy tenant_isolation_automation_workflow_event on automation_workflow_event
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_automation_workflow_run on automation_workflow_run;
create policy tenant_isolation_automation_workflow_run on automation_workflow_run
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_automation_workflow_run_step on automation_workflow_run_step;
create policy tenant_isolation_automation_workflow_run_step on automation_workflow_run_step
  using (run_id in (select id from automation_workflow_run where organization_id = current_setting('app.current_workspace', true)));

drop policy if exists tenant_isolation_ai_usage on ai_usage;
create policy tenant_isolation_ai_usage on ai_usage
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_import_run on import_run;
-- Project imports (JIRA) follow their project. Page imports (Notion) have
-- no project, so only the member who started one sees it: a Private-space
-- import's report lists page titles nobody else may see.
create policy tenant_isolation_import_run on import_run
  using (
    organization_id = current_setting('app.current_workspace', true)
    and (
      project_id in (select id from project)
      or (project_id is null and created_by = current_setting('app.current_user', true))
    )
  );

-- A JIRA migration is project-owned, so it follows the project's visibility
-- exactly like import_run's project branch: only people who can see the
-- project see its migration row (which holds the discovery snapshot and the
-- mapping). The encrypted token column is never read by app queries — see
-- packages/core/src/jira-migration.ts.
drop policy if exists tenant_isolation_jira_migration on jira_migration;
create policy tenant_isolation_jira_migration on jira_migration
  using (
    organization_id = current_setting('app.current_workspace', true)
    and project_id in (select id from project)
  );

-- A Notion migration belongs to no project, so it can't inherit a project's
-- visibility. Only the member who connected the Notion workspace sees it:
-- its discovery lists page titles from a workspace nobody else connected.
-- The token column is never read by app queries (packages/core/src/notion-migration.ts).
drop policy if exists tenant_isolation_notion_migration on notion_migration;
create policy tenant_isolation_notion_migration on notion_migration
  using (
    organization_id = current_setting('app.current_workspace', true)
    and created_by = current_setting('app.current_user', true)
  );

drop policy if exists tenant_isolation_external_ref on external_ref;
create policy tenant_isolation_external_ref on external_ref
  using (organization_id = current_setting('app.current_workspace', true));

drop policy if exists tenant_isolation_embedding on embedding;
-- Ask Kompast retrieval runs as the asking user, so this is what keeps
-- another team's issue/comment/page text out of their answers. It also
-- gates writes (USING doubles as WITH CHECK, and DELETE/UPDATE apply it to
-- their WHERE clause), which is fine: indexing only ever runs in
-- apps/worker on the admin connection, which bypasses RLS entirely.
drop policy if exists tenant_isolation_embedding_insert on embedding;
drop policy if exists tenant_isolation_embedding_update on embedding;
drop policy if exists tenant_isolation_embedding_delete on embedding;
create policy tenant_isolation_embedding on embedding
  using (
    organization_id = current_setting('app.current_workspace', true)
    and (
      (entity_type = 'issue' and entity_id in (select id from issue))
      or (entity_type = 'comment' and entity_id in (select id from issue_comment))
      or (entity_type = 'page' and entity_id in (select id from page))
    )
  );

drop policy if exists tenant_isolation_embedding_index_queue on embedding_index_queue;
create policy tenant_isolation_embedding_index_queue on embedding_index_queue
  using (organization_id = current_setting('app.current_workspace', true));

-- Owner-only, not just workspace-scoped: a thread's history quotes whatever
-- its owner's team could see, so letting another member read (or append to)
-- it by id would bypass team scoping. ai_message inherits this below.
drop policy if exists tenant_isolation_ai_thread on ai_thread;
create policy tenant_isolation_ai_thread on ai_thread
  using (
    organization_id = current_setting('app.current_workspace', true)
    and user_id = current_setting('app.current_user', true)
  );

-- Indirectly scoped (via thread_id -> ai_thread.organization_id), same
-- pattern as issue_comment -> issue above.
drop policy if exists tenant_isolation_ai_message on ai_message;
create policy tenant_isolation_ai_message on ai_message
  using (
    thread_id in (
      select id from ai_thread
      where organization_id = current_setting('app.current_workspace', true)
    )
  );
