import {
  pgTable,
  text,
  boolean,
  integer,
  timestamp,
  jsonb,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth";
import { project } from "./project";
import { issueType, workflowStatus } from "./workflow";
import { rank, type Json } from "./_shared";

export const issue = pgTable(
  "issue",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    /** Sequential per-project counter backing the human-facing KPT-123 key. */
    keySeq: integer("key_seq").notNull(),
    typeId: text("type_id")
      .notNull()
      .references(() => issueType.id),
    statusId: text("status_id")
      .notNull()
      .references(() => workflowStatus.id),
    parentId: text("parent_id"),
    epicId: text("epic_id"),
    title: text("title").notNull(),
    /** Rich text document: either a legacy { text: string } shape (all content written before this pass) or a real BlockNote Block[] JSON array (this pass onward). See packages/core/src/rich-text.ts's toPlainText for a shape-agnostic reader. */
    descriptionJson: jsonb("description_json").$type<Json | null>(),
    assigneeId: text("assignee_id").references(() => user.id),
    reporterId: text("reporter_id")
      .notNull()
      .references(() => user.id),
    priority: text("priority").notNull().default("medium"),
    storyPoints: integer("story_points"),
    estimateSeconds: integer("estimate_seconds"),
    spentSeconds: integer("spent_seconds").notNull().default(0),
    startDate: timestamp("start_date"),
    dueDate: timestamp("due_date"),
    rank: rank("rank").notNull(),
    sprintId: text("sprint_id"),
    labels: text("labels").array().notNull().default([]),
    customFields: jsonb("custom_fields").$type<Json>().notNull().default({}),
    /** 'user' | 'automation' | 'mcp' | 'api' | 'import' | 'ai' — see plan §"REST API + MCP" attribution. */
    origin: text("origin").notNull().default("user"),
    originClient: text("origin_client"),
    archivedAt: timestamp("archived_at"),
    /**
     * When the issue was resolved (JIRA's resolutiondate). Written by the JIRA importer only, for now: live
     * workflow transitions don't set it yet, so it's import-only until a later phase wires it in.
     */
    resolvedAt: timestamp("resolved_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("issue_project_key_uq").on(t.projectId, t.keySeq),
    index("issue_status_idx").on(t.statusId),
    index("issue_assignee_idx").on(t.assigneeId),
    index("issue_sprint_idx").on(t.sprintId),
    index("issue_custom_fields_gin").using("gin", t.customFields),
    index("issue_epic_idx").on(t.epicId).where(sql`${t.epicId} is not null`),
    index("issue_parent_idx").on(t.parentId).where(sql`${t.parentId} is not null`),
  ],
);

export const issueLink = pgTable(
  "issue_link",
  {
    id: text("id").primaryKey(),
    fromIssueId: text("from_issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    toIssueId: text("to_issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    type: text("type", { enum: ["blocks", "relates", "duplicates", "clones"] }).notNull(),
  },
  (t) => [index("issue_link_from_idx").on(t.fromIssueId), index("issue_link_to_idx").on(t.toIssueId)],
);

export const issueWatcher = pgTable(
  "issue_watcher",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [uniqueIndex("issue_watcher_uq").on(t.issueId, t.userId)],
);

export const issueComment = pgTable(
  "issue_comment",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id),
    parentCommentId: text("parent_comment_id"),
    bodyJson: jsonb("body_json").$type<Json>().notNull(),
    depth: integer("depth").notNull().default(0),
    origin: text("origin").notNull().default("user"),
    originClient: text("origin_client"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    /** Set when the author last edited the body; null for a never-edited comment. Prior bodies live in issue_comment_revision. */
    editedAt: timestamp("edited_at"),
  },
  (t) => [index("issue_comment_issue_idx").on(t.issueId)],
);

/**
 * One row per superseded body of an issue comment: the body as it was just
 * before an edit, plus who made that edit. The comment row always holds the
 * current body; this table is the edit history.
 */
export const issueCommentRevision = pgTable(
  "issue_comment_revision",
  {
    id: text("id").primaryKey(),
    commentId: text("comment_id")
      .notNull()
      .references(() => issueComment.id, { onDelete: "cascade" }),
    /** The body BEFORE the edit this row records. */
    bodyJson: jsonb("body_json").$type<Json>().notNull(),
    editedById: text("edited_by_id")
      .notNull()
      .references(() => user.id),
    origin: text("origin").notNull().default("user"),
    originClient: text("origin_client"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("issue_comment_revision_comment_idx").on(t.commentId)],
);

/**
 * One row per (comment, user, emoji). Visibility is inherited from the
 * comment (and so from the issue's team) through rls.sql; there's no UPDATE
 * policy, so a reaction is only ever added or removed by its own user.
 */
export const issueCommentReaction = pgTable(
  "issue_comment_reaction",
  {
    id: text("id").primaryKey(),
    commentId: text("comment_id")
      .notNull()
      .references(() => issueComment.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    /** 'user' | 'automation' | 'mcp' | 'api' | 'import' | 'ai' — same attribution as issue_comment. */
    origin: text("origin").notNull().default("user"),
    originClient: text("origin_client"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("issue_comment_reaction_uq").on(t.commentId, t.userId, t.emoji),
    index("issue_comment_reaction_comment_idx").on(t.commentId),
  ],
);

export const issueAttachment = pgTable(
  "issue_attachment",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    uploaderId: text("uploader_id")
      .notNull()
      .references(() => user.id),
    /** Storage object key (packages/storage). Null until the bytes are stored: a JIRA migration placeholder has no copy yet. */
    storageKey: text("storage_key"),
    /**
     * stored: the bytes are in storage (every row before the JIRA migration's attachments phase, and every stored copy since).
     * pending: a JIRA migration placeholder whose bytes are still to be copied. not_migrated: a placeholder the migration won't copy (over the size limit).
     * failed: the copy failed for good (see error). Only stored rows have a storage_key.
     */
    status: text("status", { enum: ["stored", "pending", "not_migrated", "failed"] })
      .notNull()
      .default("stored"),
    /** The user-facing JIRA link for a file that isn't stored here (works for anyone signed in to JIRA). Set on JIRA migration rows only. */
    sourceUrl: text("source_url"),
    /** The last copy failure's message. Cleared when the copy succeeds. */
    error: text("error"),
    /** Failed copy attempts so far. The row fails for good after 3. */
    attempts: integer("attempts").notNull().default(0),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("issue_attachment_issue_idx").on(t.issueId)],
);

export const worklog = pgTable(
  "worklog",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    seconds: integer("seconds").notNull(),
    note: text("note"),
    loggedAt: timestamp("logged_at").notNull().defaultNow(),
  },
  (t) => [index("worklog_issue_idx").on(t.issueId)],
);

/**
 * To-do checklist items on an issue (Jira "checklist" plugin style) —
 * lightweight, ordered, check-off-able lines that are deliberately NOT
 * sub-issues: no status/assignee/history. Isolated indirectly through
 * issue_id (see rls.sql), same shape as worklog.
 */
export const issueChecklistItem = pgTable(
  "issue_checklist_item",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    done: boolean("done").notNull().default(false),
    rank: rank("rank").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("issue_checklist_item_issue_idx").on(t.issueId)],
);

/**
 * Field-level change log. Written in the same transaction as the mutation
 * that caused it — this table drives both the activity feed and every
 * report (burndown, cycle time), so it cannot be reconstructed after the
 * fact from `issue`'s current row alone.
 */
export const issueHistory = pgTable(
  "issue_history",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    actorId: text("actor_id").references(() => user.id),
    origin: text("origin").notNull().default("user"),
    originClient: text("origin_client"),
    field: text("field").notNull(),
    fromValue: text("from_value"),
    toValue: text("to_value"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("issue_history_issue_idx").on(t.issueId)],
);
