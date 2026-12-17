import { and, eq, inArray, isNull, max, sql, schema, type Json } from "@kompast/db";
import { loadEnv } from "@kompast/env";
import type { Tx } from "./types";
import { id } from "./ids";
import { rankBetween, spreadTiedRanks } from "./rank";
import { NotFoundError, UserFacingError } from "./errors";
import { notify, notifyMentionedUsers } from "./notification";
import { extractMentionedUserIds } from "./rich-text";
import { emitAutomationEvent, type AutomationContext } from "./automation-events";
import { enqueueReindex } from "./rag";

export interface CreateIssueInput {
  organizationId: string;
  projectId: string;
  typeId: string;
  statusId: string;
  title: string;
  reporterId: string;
  assigneeId?: string;
  priority?: string;
  descriptionJson?: Json;
  labels?: string[];
  storyPoints?: number;
  dueDate?: Date;
  /** The importer's start-date field target (a create writes it; the live UI sets it through updateIssue). */
  startDate?: Date;
  /** Subtask's parent issue id — see issueType.hierarchyLevel/isSubtask for what makes a type valid here. Not validated against hierarchy here; callers (UI/REST/MCP/import) are expected to only offer valid parents. */
  parentId?: string;
  estimateSeconds?: number;
  customFields?: Json;
  /** Backdates the issue row AND its "created" history row — for the importer, where an issue's real creation time must be preserved for burndown/cycle-time to stay honest. Omit for a real-time create (defaults to now). */
  createdAt?: Date;
  /**
   * The key number to keep (JIRA's ZTRD-123 → 123). Honoured only when origin is "import" (anything else throws).
   * If that number is already used in the project, the next free number is used instead, and the returned
   * keySeq is the one actually written.
   */
  keySeq?: number;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
  automationContext?: AutomationContext;
}

/**
 * Assigns the next per-project issue key (KPT-123) and inserts the issue.
 * Locks the project row first so concurrent creates in the same project
 * serialize on key assignment instead of racing — the alternative (a bare
 * `max(key_seq)+1` with no lock) can hand two concurrent inserts the same
 * key, which the unique index would then reject for one of them anyway,
 * just later and less clearly.
 */
export async function createIssue(tx: Tx, input: CreateIssueInput) {
  if (input.keySeq !== undefined) {
    if (input.origin !== "import") throw new Error("keySeq can only be set by an import");
    if (!Number.isSafeInteger(input.keySeq) || input.keySeq < 1) throw new Error(`keySeq must be a positive whole number (got ${input.keySeq})`);
  }

  await tx.execute(sql`select id from project where id = ${input.projectId} for update`);

  // A bare aggregate with no GROUP BY always returns exactly one row, even
  // over zero matching issues (nextSeq is then coalesce(null,0)+1 = 1).
  const [seqRow] = await tx
    .select({ nextSeq: sql<number>`coalesce(${max(schema.issue.keySeq)}, 0) + 1` })
    .from(schema.issue)
    .where(eq(schema.issue.projectId, input.projectId));
  let nextSeq = seqRow!.nextSeq;

  // The importer keeps JIRA's number when it's free. The project row lock above
  // serializes this against manual creates, and the unique index backs it up.
  if (input.keySeq !== undefined) {
    const [taken] = await tx
      .select({ id: schema.issue.id })
      .from(schema.issue)
      .where(and(eq(schema.issue.projectId, input.projectId), eq(schema.issue.keySeq, input.keySeq)))
      .limit(1);
    if (!taken) nextSeq = input.keySeq;
  }

  const [lastCard] = await tx
    .select({ rank: schema.issue.rank })
    .from(schema.issue)
    .where(and(eq(schema.issue.projectId, input.projectId), eq(schema.issue.statusId, input.statusId)))
    .orderBy(sql`${schema.issue.rank} desc`)
    .limit(1);

  const issueId = id("issue");
  await tx.insert(schema.issue).values({
    id: issueId,
    organizationId: input.organizationId,
    projectId: input.projectId,
    keySeq: nextSeq,
    typeId: input.typeId,
    statusId: input.statusId,
    title: input.title,
    descriptionJson: input.descriptionJson,
    reporterId: input.reporterId,
    assigneeId: input.assigneeId,
    priority: input.priority ?? "medium",
    labels: input.labels ?? [],
    storyPoints: input.storyPoints,
    dueDate: input.dueDate,
    startDate: input.startDate,
    parentId: input.parentId,
    estimateSeconds: input.estimateSeconds,
    customFields: input.customFields ?? {},
    rank: rankBetween(lastCard?.rank ?? null, null),
    origin: input.origin ?? "user",
    originClient: input.originClient,
    ...(input.createdAt ? { createdAt: input.createdAt, updatedAt: input.createdAt } : {}),
  });

  await tx.insert(schema.issueHistory).values({
    id: id("hist"),
    issueId,
    actorId: input.reporterId,
    origin: input.origin ?? "user",
    originClient: input.originClient,
    field: "created",
    toValue: input.title,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  });

  // Enqueued regardless of origin — an imported issue should be just as
  // findable through Ask Kompast as a live-created one, unlike
  // notifications/automation (which imports deliberately never fire).
  await enqueueReindex(tx, { organizationId: input.organizationId, entityType: "issue", entityId: issueId });

  // Historical bulk-loaded data (origin "import") never notifies or fires
  // automation — importing 5,000 old JIRA issues should not send 5,000
  // assignment emails or trigger rules meant for live workflow.
  if (input.origin !== "import" && input.assigneeId && input.assigneeId !== input.reporterId) {
    await notifyAssignment(tx, issueId, { organizationId: input.organizationId, projectId: input.projectId, keySeq: nextSeq, title: input.title }, input.assigneeId);
  }

  if (input.origin === "import") return { issueId, keySeq: nextSeq };

  await emitAutomationEvent(tx, {
    organizationId: input.organizationId,
    projectId: input.projectId,
    eventType: "issue.created",
    entityId: issueId,
    payload: {
      statusId: input.statusId,
      typeId: input.typeId,
      priority: input.priority ?? "medium",
      assigneeId: input.assigneeId ?? null,
      projectId: input.projectId,
      labels: input.labels ?? [],
      storyPoints: input.storyPoints ?? null,
    },
    automationContext: input.automationContext,
  });

  return { issueId, keySeq: nextSeq };
}

export interface UpdateIssueInput {
  title?: string;
  typeId?: string;
  priority?: string;
  assigneeId?: string | null;
  storyPoints?: number | null;
  dueDate?: Date | null;
  startDate?: Date | null;
  epicId?: string | null;
  parentId?: string | null;
  estimateSeconds?: number | null;
  /** Column is NOT NULL (default 0) — unlike estimateSeconds, this can be set but never cleared to null. */
  spentSeconds?: number;
  labels?: string[];
  descriptionJson?: Json;
  customFields?: Json;
  actorId: string;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
  automationContext?: AutomationContext;
  /**
   * When the history rows this patch writes happened. Honoured only when origin is "import" (anything else throws).
   * Lets an import record a change that happened in JIRA's past (a parent link that existed since the child was
   * created) instead of stamping it with now.
   */
  historyAt?: Date;
  /** The history rows' actor, when it isn't actorId. Honoured only when origin is "import" (anything else throws). */
  historyActorId?: string;
  /**
   * Import-only. `false` writes no issue_history rows for this patch: a JIRA sync applies JIRA's current values and
   * records JIRA's changelog separately, so the same change is never recorded twice. Honoured only when origin is
   * "import" (anything else throws).
   */
  recordHistory?: boolean;
}

const UPDATE_ISSUE_HISTORY_FIELDS = [
  "title",
  "typeId",
  "priority",
  "assigneeId",
  "storyPoints",
  "dueDate",
  "startDate",
  "epicId",
  "parentId",
  "estimateSeconds",
  "spentSeconds",
] as const;

/**
 * Partial field update — every changed field (except labels/description,
 * which are set-valued/large and not meaningfully diffable into a single
 * from/to string) gets its own issue_history row, same as moveIssue's
 * status changes, so activity feed and future reports see it.
 */
export async function updateIssue(tx: Tx, issueId: string, patch: UpdateIssueInput) {
  if ((patch.historyAt !== undefined || patch.historyActorId !== undefined) && patch.origin !== "import") {
    throw new Error("historyAt and historyActorId can only be set by an import");
  }
  if (patch.recordHistory === false && patch.origin !== "import") {
    throw new Error("recordHistory can only be turned off by an import");
  }
  const [current] = await tx.select().from(schema.issue).where(eq(schema.issue.id, issueId));
  if (!current) throw new Error(`Issue ${issueId} not found`);

  // A type change can only swap within the same hierarchy level (Story ↔
  // Task ↔ Bug). Crossing levels (e.g. into/out of Epic or Subtask) is
  // deliberately out of scope here — it would need to decide what happens
  // to other issues' epicId/parentId links into/out of this one, which the
  // roadmap tab's dedicated tools and explicit parent-unlinking already
  // handle instead of this generic field update.
  if (patch.typeId !== undefined && patch.typeId !== current.typeId) {
    const [[currentType], [newType]] = await Promise.all([
      tx
        .select({ hierarchyLevel: schema.issueType.hierarchyLevel })
        .from(schema.issueType)
        .where(eq(schema.issueType.id, current.typeId)),
      tx
        .select({ hierarchyLevel: schema.issueType.hierarchyLevel, projectId: schema.issueType.projectId })
        .from(schema.issueType)
        .where(eq(schema.issueType.id, patch.typeId)),
    ]);
    if (!newType || newType.projectId !== current.projectId) {
      throw new Error(`Issue type ${patch.typeId} not found in this project`);
    }
    if (!currentType || currentType.hierarchyLevel !== newType.hierarchyLevel) {
      throw new Error(
        "Can't change an issue's type across hierarchy levels (Epic / Story-Task-Bug / Subtask) this way — use the roadmap's epic tools, or unlink the parent/epic first.",
      );
    }
  }

  const updateValues: Partial<typeof schema.issue.$inferInsert> = { updatedAt: new Date() };
  if (patch.title !== undefined) updateValues.title = patch.title;
  if (patch.typeId !== undefined) updateValues.typeId = patch.typeId;
  if (patch.priority !== undefined) updateValues.priority = patch.priority;
  if (patch.assigneeId !== undefined) updateValues.assigneeId = patch.assigneeId;
  if (patch.storyPoints !== undefined) updateValues.storyPoints = patch.storyPoints;
  if (patch.dueDate !== undefined) updateValues.dueDate = patch.dueDate;
  if (patch.startDate !== undefined) updateValues.startDate = patch.startDate;
  if (patch.epicId !== undefined) updateValues.epicId = patch.epicId;
  if (patch.parentId !== undefined) updateValues.parentId = patch.parentId;
  if (patch.estimateSeconds !== undefined) updateValues.estimateSeconds = patch.estimateSeconds;
  if (patch.spentSeconds !== undefined) updateValues.spentSeconds = patch.spentSeconds;
  if (patch.labels !== undefined) updateValues.labels = patch.labels;
  if (patch.descriptionJson !== undefined) updateValues.descriptionJson = patch.descriptionJson;
  if (patch.customFields !== undefined) updateValues.customFields = patch.customFields;

  await tx.update(schema.issue).set(updateValues).where(eq(schema.issue.id, issueId));

  // Reindexed regardless of origin (see createIssue's identical
  // reasoning) — only when a field that actually feeds the indexed text
  // changed, not on every unrelated field update.
  if (patch.title !== undefined || patch.descriptionJson !== undefined) {
    await enqueueReindex(tx, { organizationId: current.organizationId, entityType: "issue", entityId: issueId });
  }

  interface HistoryRow {
    id: string;
    issueId: string;
    actorId: string;
    origin: "user" | "automation" | "mcp" | "api" | "import" | "ai";
    originClient: string | undefined;
    field: string;
    fromValue: string | null;
    toValue: string | null;
    createdAt?: Date;
  }

  // Import-only overrides (see UpdateIssueInput). Absent for every other caller, so their rows get now and actorId.
  const historyActorId = patch.historyActorId ?? patch.actorId;
  const historyCreatedAt = patch.historyAt;

  const historyRows: HistoryRow[] = UPDATE_ISSUE_HISTORY_FIELDS.filter(
    (field) => patch[field] !== undefined && patch[field] !== current[field],
  ).map((field) => ({
    id: id("hist"),
    issueId,
    actorId: historyActorId,
    origin: patch.origin ?? "user",
    originClient: patch.originClient,
    field,
    fromValue: current[field] == null ? null : String(current[field]),
    toValue: patch[field] == null ? null : String(patch[field]),
    ...(historyCreatedAt ? { createdAt: historyCreatedAt } : {}),
  }));

  // labels/descriptionJson are excluded from UPDATE_ISSUE_HISTORY_FIELDS
  // above (set-valued/large, and `!==` on an array or jsonb blob is a
  // reference comparison that would false-positive on every call that just
  // happens to pass the same content back) — diffed here by value instead,
  // logging that a change happened without trying to render a full jsonb
  // diff as a from/to string.
  if (patch.labels !== undefined) {
    const currentLabels = [...current.labels].sort();
    const nextLabels = [...patch.labels].sort();
    if (currentLabels.join(" ") !== nextLabels.join(" ")) {
      historyRows.push({
        id: id("hist"),
        issueId,
        actorId: historyActorId,
        origin: patch.origin ?? "user",
        originClient: patch.originClient,
        field: "labels",
        fromValue: current.labels.length > 0 ? current.labels.join(", ") : null,
        toValue: patch.labels.length > 0 ? patch.labels.join(", ") : null,
        ...(historyCreatedAt ? { createdAt: historyCreatedAt } : {}),
      });
    }
  }
  if (patch.descriptionJson !== undefined && JSON.stringify(patch.descriptionJson) !== JSON.stringify(current.descriptionJson)) {
    historyRows.push({
      id: id("hist"),
      issueId,
      actorId: historyActorId,
      origin: patch.origin ?? "user",
      originClient: patch.originClient,
      field: "description",
      fromValue: null,
      toValue: null,
      ...(historyCreatedAt ? { createdAt: historyCreatedAt } : {}),
    });
  }

  if (patch.recordHistory !== false && historyRows.length > 0) await tx.insert(schema.issueHistory).values(historyRows);

  const assigneeChanged = patch.assigneeId !== undefined && patch.assigneeId !== current.assigneeId;
  // See createIssue's identical origin==="import" gate — historical bulk
  // updates (e.g. backfilling parentId/epicId in a second import pass,
  // once every referenced issue is guaranteed to exist) never notify or
  // fire automation either.
  if (patch.origin !== "import" && assigneeChanged && patch.assigneeId && patch.assigneeId !== patch.actorId) {
    await notifyAssignment(tx, issueId, { ...current, title: patch.title ?? current.title }, patch.assigneeId);
  }

  // Only newly-added mentions notify — diffed against the description as
  // it was before this patch, so re-saving an unchanged description (or
  // editing other parts of it) never re-notifies someone already mentioned.
  if (patch.origin !== "import" && patch.descriptionJson !== undefined) {
    const previouslyMentioned = new Set(extractMentionedUserIds(current.descriptionJson));
    const newlyMentioned = extractMentionedUserIds(patch.descriptionJson).filter(
      (userId) => userId !== patch.actorId && !previouslyMentioned.has(userId),
    );
    if (newlyMentioned.length > 0) {
      await notifyDescriptionMentions(tx, issueId, { ...current, title: patch.title ?? current.title }, newlyMentioned);
    }
  }

  if (patch.origin !== "import" && (assigneeChanged || historyRows.length > 0)) {
    await emitAutomationEvent(tx, {
      organizationId: current.organizationId,
      projectId: current.projectId,
      eventType: assigneeChanged ? "issue.assigned" : "issue.updated",
      entityId: issueId,
      payload: {
        statusId: current.statusId,
        typeId: patch.typeId ?? current.typeId,
        priority: patch.priority ?? current.priority,
        assigneeId: patch.assigneeId !== undefined ? patch.assigneeId : current.assigneeId,
        projectId: current.projectId,
        labels: patch.labels ?? current.labels,
        storyPoints: patch.storyPoints !== undefined ? patch.storyPoints : current.storyPoints,
        changedFields: historyRows.map((h) => h.field),
      },
      automationContext: patch.automationContext,
    });
  }
}

export interface UpdateIssueCustomFieldMeta {
  actorId: string;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
  automationContext?: AutomationContext;
}

/**
 * Merges exactly one key into issue.customFields, never replacing the
 * whole object — unlike UpdateIssueInput.customFields, which is a full
 * replace (used only where a caller already has the complete merged
 * object in hand, e.g. an importer). Extracted from
 * apps/web/src/lib/server-fns/issue-detail.ts's updateIssueCustomFieldFn,
 * which now calls this instead of duplicating the merge — the new
 * automation engine's action_set_property dispatch table needs the exact
 * same behavior for a custom-field property.
 */
export async function updateIssueCustomField(tx: Tx, issueId: string, key: string, value: Json, meta: UpdateIssueCustomFieldMeta): Promise<void> {
  const [current] = await tx.select({ customFields: schema.issue.customFields }).from(schema.issue).where(eq(schema.issue.id, issueId));
  if (!current) throw new Error(`Issue ${issueId} not found`);
  const merged = { ...(current.customFields as Record<string, Json> | null), [key]: value } as Json;
  await updateIssue(tx, issueId, { customFields: merged, ...meta });
}

/** Never notifies the person who did the assigning about their own action (checked by the caller). */
async function notifyAssignment(
  tx: Tx,
  issueId: string,
  issue: { organizationId: string; projectId: string; keySeq: number; title: string },
  assigneeId: string,
) {
  const [project] = await tx.select({ key: schema.project.key, teamId: schema.project.teamId }).from(schema.project).where(eq(schema.project.id, issue.projectId));
  const [user] = await tx.select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, assigneeId));
  if (!project || !user) return;

  const issueKey = `${project.key}-${issue.keySeq}`;
  await notify(tx, {
    organizationId: issue.organizationId,
    userId: assigneeId,
    eventType: "issue.assigned",
    entityType: "issue",
    entityId: issueId,
    title: `You were assigned to ${issueKey}`,
    body: issue.title,
    email: { to: user.email, actionUrl: `${loadEnv().APP_URL}/issues/${project.teamId ?? "none"}/${project.key}/${issue.keySeq}`, actionLabel: "View issue" },
  });
}

/** Caller has already filtered out the actor and anyone previously mentioned — see updateIssue's call site. */
async function notifyDescriptionMentions(
  tx: Tx,
  issueId: string,
  issue: { organizationId: string; projectId: string; keySeq: number; title: string },
  mentionedUserIds: string[],
) {
  const [project] = await tx.select({ key: schema.project.key, teamId: schema.project.teamId }).from(schema.project).where(eq(schema.project.id, issue.projectId));
  if (!project) return;

  const issueKey = `${project.key}-${issue.keySeq}`;
  await notifyMentionedUsers(tx, {
    organizationId: issue.organizationId,
    entityId: issueId,
    mentionedUserIds,
    title: `You were mentioned in ${issueKey}'s description`,
    body: issue.title,
    actionUrl: `${loadEnv().APP_URL}/issues/${project.teamId ?? "none"}/${project.key}/${issue.keySeq}`,
  });
}

export interface MoveIssueInput {
  issueId: string;
  toStatusId: string;
  beforeIssueId?: string;
  afterIssueId?: string;
  /** Set only for a swimlane-grouped drag (see BoardView's handleDragEnd): the assignee to
   * match the lane the card was dropped into. undefined = untouched (plain column drag or
   * every other caller); null = dropped into the Unassigned lane. */
  assigneeId?: string | null;
  actorId: string;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
  automationContext?: AutomationContext;
}

/**
 * Moves a card: status change + rerank, both written in the same
 * transaction as the issue_history rows that make burndown/CFD/activity
 * feed possible. `beforeIssueId`/`afterIssueId` are the cards it's being
 * dropped between on the client — never trust a client-supplied literal
 * rank string, always recompute from real neighbor ranks server-side.
 */
export async function moveIssue(tx: Tx, input: MoveIssueInput) {
  const [current] = await tx
    .select({
      organizationId: schema.issue.organizationId,
      projectId: schema.issue.projectId,
      statusId: schema.issue.statusId,
      rank: schema.issue.rank,
      assigneeId: schema.issue.assigneeId,
      title: schema.issue.title,
      keySeq: schema.issue.keySeq,
    })
    .from(schema.issue)
    .where(eq(schema.issue.id, input.issueId))
    .limit(1);
  if (!current) throw new Error(`Issue ${input.issueId} not found`);

  const [beforeRow, afterRow] = await Promise.all([
    input.beforeIssueId
      ? tx.select({ rank: schema.issue.rank }).from(schema.issue).where(eq(schema.issue.id, input.beforeIssueId))
      : Promise.resolve([]),
    input.afterIssueId
      ? tx.select({ rank: schema.issue.rank }).from(schema.issue).where(eq(schema.issue.id, input.afterIssueId))
      : Promise.resolve([]),
  ]);

  let beforeRank = beforeRow[0]?.rank ?? null;
  let afterRank = afterRow[0]?.rank ?? null;
  if (beforeRank !== null && beforeRank === afterRank) {
    const cards = await tx
      .select({ id: schema.issue.id, rank: schema.issue.rank, keySeq: schema.issue.keySeq })
      .from(schema.issue)
      .where(and(eq(schema.issue.projectId, current.projectId), isNull(schema.issue.archivedAt)));
    const spread = spreadTiedRanks(cards, beforeRank);
    if (spread.size > 0) {
      const rows = sql.join([...spread].map(([issueId, rank]) => sql`(${issueId}, ${rank})`), sql`, `);
      await tx.execute(sql`update issue set rank = v.rank from (values ${rows}) as v(id, rank) where issue.id = v.id`);
    }
    beforeRank = spread.get(input.beforeIssueId!) ?? beforeRank;
    afterRank = spread.get(input.afterIssueId!) ?? afterRank;
  }
  const newRank = rankBetween(beforeRank, afterRank);
  const assigneeChanged = input.assigneeId !== undefined && input.assigneeId !== current.assigneeId;

  await tx
    .update(schema.issue)
    .set({
      statusId: input.toStatusId,
      rank: newRank,
      updatedAt: new Date(),
      ...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
    })
    .where(eq(schema.issue.id, input.issueId));

  if (current.statusId !== input.toStatusId) {
    await tx.insert(schema.issueHistory).values({
      id: id("hist"),
      issueId: input.issueId,
      actorId: input.actorId,
      origin: input.origin ?? "user",
      originClient: input.originClient,
      field: "status",
      fromValue: current.statusId,
      toValue: input.toStatusId,
    });

    await emitAutomationEvent(tx, {
      organizationId: current.organizationId,
      projectId: current.projectId,
      eventType: "issue.transitioned",
      entityId: input.issueId,
      payload: { statusId: input.toStatusId, fromStatusId: current.statusId, toStatusId: input.toStatusId, projectId: current.projectId },
      automationContext: input.automationContext,
    });
  }

  if (assigneeChanged) {
    await tx.insert(schema.issueHistory).values({
      id: id("hist"),
      issueId: input.issueId,
      actorId: input.actorId,
      origin: input.origin ?? "user",
      originClient: input.originClient,
      field: "assigneeId",
      fromValue: current.assigneeId,
      toValue: input.assigneeId ?? null,
    });

    // Same notification/automation-event shape as updateIssue's own
    // assigneeChanged branch — a drag-based reassignment is functionally
    // identical to any other reassignment from the assignee's point of
    // view, so it needs the same "you've got new work" signal.
    if (input.origin !== "import" && input.assigneeId && input.assigneeId !== input.actorId) {
      await notifyAssignment(tx, input.issueId, { organizationId: current.organizationId, projectId: current.projectId, keySeq: current.keySeq, title: current.title }, input.assigneeId);
    }

    if (input.origin !== "import") {
      await emitAutomationEvent(tx, {
        organizationId: current.organizationId,
        projectId: current.projectId,
        eventType: "issue.assigned",
        entityId: input.issueId,
        payload: { statusId: input.toStatusId, assigneeId: input.assigneeId ?? null, projectId: current.projectId },
        automationContext: input.automationContext,
      });
    }
  }
}

export interface MoveIssuesInput {
  issueIds: string[];
  toStatusId: string;
  /** Where the moved cards land in the target column. */
  position: "top" | "bottom";
  /** Bottom: the column's current last card (predecessor). Top: its current first card (successor). Omit when the column is empty. */
  edgeIssueId?: string;
  actorId: string;
  origin?: MoveIssueInput["origin"];
  originClient?: string;
}

export const MAX_BULK_MOVE = 200;

/**
 * Bulk "Move to column": moves several cards into one status, placed as a
 * contiguous run at the column's top or bottom, in the order given. Each card
 * goes through moveIssue, so history and automation events are written per card.
 */
export async function moveIssues(tx: Tx, input: MoveIssuesInput): Promise<{ moved: number }> {
  const ids = [...new Set(input.issueIds)];
  if (ids.length === 0) return { moved: 0 };
  if (ids.length > MAX_BULK_MOVE) throw new UserFacingError(`You can move at most ${MAX_BULK_MOVE} cards at once`);

  const [status] = await tx
    .select({ projectId: schema.workflowStatus.projectId })
    .from(schema.workflowStatus)
    .where(eq(schema.workflowStatus.id, input.toStatusId))
    .limit(1);
  if (!status) throw new NotFoundError(`Status ${input.toStatusId} not found`);

  // RLS hides issues the caller cannot see, so a short count means at least one id is invisible or missing.
  const rows = await tx
    .select({ id: schema.issue.id, projectId: schema.issue.projectId })
    .from(schema.issue)
    .where(inArray(schema.issue.id, ids));
  if (rows.length < ids.length) throw new NotFoundError("One or more cards were not found");
  if (rows.some((r) => r.projectId !== status.projectId)) {
    throw new UserFacingError("All cards must belong to the target board's project");
  }

  const edgeIssueId = input.edgeIssueId && ids.includes(input.edgeIssueId) ? undefined : input.edgeIssueId;
  const base = { toStatusId: input.toStatusId, actorId: input.actorId, origin: input.origin, originClient: input.originClient };

  if (input.position === "bottom") {
    let prev = edgeIssueId;
    for (const issueId of ids) {
      await moveIssue(tx, { ...base, issueId, beforeIssueId: prev });
      prev = issueId;
    }
  } else {
    let next = edgeIssueId;
    for (const issueId of [...ids].reverse()) {
      await moveIssue(tx, { ...base, issueId, afterIssueId: next });
      next = issueId;
    }
  }
  return { moved: ids.length };
}

export interface SetIssuesEpicInput {
  issueIds: string[];
  /** null takes the issues out of their epic. */
  epicId: string | null;
  actorId: string;
  origin?: UpdateIssueInput["origin"];
  originClient?: string;
}

/**
 * Bulk "Set epic": files several issues under one epic (or clears it). Epics
 * in the selection are skipped, since an epic can't sit under another epic.
 * Each change goes through updateIssue, so history and automation events are
 * written per issue, exactly as when the epic is set on one card.
 */
export async function setIssuesEpic(tx: Tx, input: SetIssuesEpicInput): Promise<{ updated: number; skipped: number }> {
  const ids = [...new Set(input.issueIds)];
  if (ids.length === 0) return { updated: 0, skipped: 0 };
  if (ids.length > MAX_BULK_MOVE) throw new UserFacingError(`You can update at most ${MAX_BULK_MOVE} issues at once`);

  // RLS hides issues the caller cannot see, so a short count means at least one id is invisible or missing.
  const rows = await tx
    .select({ id: schema.issue.id, projectId: schema.issue.projectId, epicId: schema.issue.epicId, hierarchyLevel: schema.issueType.hierarchyLevel })
    .from(schema.issue)
    .innerJoin(schema.issueType, eq(schema.issueType.id, schema.issue.typeId))
    .where(inArray(schema.issue.id, ids));
  if (rows.length < ids.length) throw new NotFoundError("One or more issues were not found");
  const projectId = rows[0]!.projectId;
  if (rows.some((r) => r.projectId !== projectId)) throw new UserFacingError("All issues must belong to the same project");

  if (input.epicId) {
    const [epic] = await tx
      .select({ projectId: schema.issue.projectId, archivedAt: schema.issue.archivedAt, hierarchyLevel: schema.issueType.hierarchyLevel })
      .from(schema.issue)
      .innerJoin(schema.issueType, eq(schema.issueType.id, schema.issue.typeId))
      .where(eq(schema.issue.id, input.epicId));
    if (!epic || epic.archivedAt) throw new NotFoundError("Epic not found");
    if (epic.hierarchyLevel !== 0) throw new UserFacingError("That issue is not an epic");
    if (epic.projectId !== projectId) throw new UserFacingError("The epic must belong to the same project as the issues");
  }

  const eligible = rows.filter((r) => r.hierarchyLevel !== 0);
  let updated = 0;
  for (const row of eligible) {
    if (row.epicId === input.epicId) continue;
    await updateIssue(tx, row.id, { epicId: input.epicId, actorId: input.actorId, origin: input.origin, originClient: input.originClient });
    updated++;
  }
  return { updated, skipped: rows.length - eligible.length };
}

export interface ArchiveIssueMeta {
  actorId: string;
  origin?: "user" | "automation" | "mcp" | "api" | "import" | "ai";
  originClient?: string;
}

/**
 * Soft delete: hides the card from board/backlog/table/roadmap (see
 * getBoard/listCandidateEpics/getEpicRoadmap's archivedAt filters) without
 * removing the row — recoverable via restoreIssue. No automation event,
 * notification, or reindex: there's no existing trigger vocabulary for an
 * "archived" event, and archiving doesn't change indexed text or need
 * live-workflow side effects. Idempotent no-op if already archived.
 */
export async function archiveIssue(tx: Tx, issueId: string, meta: ArchiveIssueMeta): Promise<void> {
  const [current] = await tx.select({ archivedAt: schema.issue.archivedAt }).from(schema.issue).where(eq(schema.issue.id, issueId));
  if (!current) throw new Error(`Issue ${issueId} not found`);
  if (current.archivedAt) return;

  const now = new Date();
  await tx.update(schema.issue).set({ archivedAt: now, updatedAt: now }).where(eq(schema.issue.id, issueId));
  await tx.insert(schema.issueHistory).values({
    id: id("hist"),
    issueId,
    actorId: meta.actorId,
    origin: meta.origin ?? "user",
    originClient: meta.originClient,
    field: "archived",
    fromValue: null,
    toValue: now.toISOString(),
  });
}

/** Symmetric restore — clears archivedAt. Idempotent no-op if not archived. */
export async function restoreIssue(tx: Tx, issueId: string, meta: ArchiveIssueMeta): Promise<void> {
  const [current] = await tx.select({ archivedAt: schema.issue.archivedAt }).from(schema.issue).where(eq(schema.issue.id, issueId));
  if (!current) throw new Error(`Issue ${issueId} not found`);
  if (!current.archivedAt) return;

  await tx.update(schema.issue).set({ archivedAt: null, updatedAt: new Date() }).where(eq(schema.issue.id, issueId));
  await tx.insert(schema.issueHistory).values({
    id: id("hist"),
    issueId,
    actorId: meta.actorId,
    origin: meta.origin ?? "user",
    originClient: meta.originClient,
    field: "archived",
    fromValue: current.archivedAt.toISOString(),
    toValue: null,
  });
}

export interface RecordHistoricalStatusChangeInput {
  issueId: string;
  actorId: string;
  fromStatusId: string | null;
  toStatusId: string;
  createdAt: Date;
  originClient?: string;
}

/**
 * Writes ONE issue_history "status" row with a caller-given timestamp and
 * no other side effect — no rank/current-status update, no notification,
 * no automation event. Exists solely for the importer replaying a JIRA
 * changelog: "Changelog history -> issue_history so imported issues have
 * honest burndown/cycle-time" (see plan). Deliberately not moveIssue()
 * with a backdated clock — moveIssue also mutates the issue's CURRENT
 * status/rank and can fire automation, neither of which a historical
 * replay of an already-resolved-to-its-final-state issue should do.
 */
export async function recordHistoricalStatusChange(tx: Tx, input: RecordHistoricalStatusChangeInput) {
  await tx.insert(schema.issueHistory).values({
    id: id("hist"),
    issueId: input.issueId,
    actorId: input.actorId,
    origin: "import",
    originClient: input.originClient,
    field: "status",
    fromValue: input.fromStatusId,
    toValue: input.toStatusId,
    createdAt: input.createdAt,
  });
}

export interface RecordHistoricalFieldChangeInput {
  issueId: string;
  actorId: string;
  /** Field names follow updateIssue's (title, assigneeId, priority, dueDate, storyPoints, labels, parentId, sprint ...), or jira.<field> where Kompast has no native name. */
  field: string;
  fromValue: string | null;
  toValue: string | null;
  createdAt: Date;
  originClient?: string;
}

/**
 * The field-level counterpart to recordHistoricalStatusChange: one issue_history
 * row with a caller-given timestamp, origin "import", and no other side effect
 * (no current-value update, no notification, no automation event). Used by the
 * importer to replay JIRA's changelog for fields other than status.
 */
export async function recordHistoricalFieldChange(tx: Tx, input: RecordHistoricalFieldChangeInput) {
  await tx.insert(schema.issueHistory).values({
    id: id("hist"),
    issueId: input.issueId,
    actorId: input.actorId,
    origin: "import",
    originClient: input.originClient,
    field: input.field,
    fromValue: input.fromValue,
    toValue: input.toValue,
    createdAt: input.createdAt,
  });
}
