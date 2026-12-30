import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { resolveIssueRef, searchIssues, searchPages, searchPeople, searchWorkspace, withAuthorizedTenant } from "@kompast/core";
import { requireAuthContext } from "../session";

export const searchWorkspaceFn = createServerFn({ method: "GET" })
  .validator((query: string) => query)
  .handler(async ({ data: query }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => searchWorkspace(tx, ctx.organizationId, query));
  });

const mentionQuerySchema = z.object({
  query: z.string().trim().min(1).max(100),
  limit: z.number().int().positive().max(20).optional(),
});

/*
 * The @-mention picker's three lookups, kept as separate requests so a slow
 * issue or page search never holds back the people list (one tx is one
 * connection: queries inside it run one after another).
 */
export const searchPeopleFn = createServerFn({ method: "GET" })
  .validator(mentionQuerySchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => searchPeople(tx, ctx.organizationId, data.query, data.limit));
  });

export const searchIssuesFn = createServerFn({ method: "GET" })
  .validator(mentionQuerySchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => searchIssues(tx, ctx.organizationId, data.query, data.limit));
  });

export const searchPagesFn = createServerFn({ method: "GET" })
  .validator(mentionQuerySchema.extend({ excludePageId: z.string().min(1).max(200).optional() }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => searchPages(tx, ctx, data.query, { limit: data.limit, excludePageId: data.excludePageId }));
  });

const resolveIssueRefSchema = z.object({
  /** "none" is the URL form of a project with no team. */
  teamId: z.string().min(1).max(200),
  projectKey: z.string().min(1).max(50),
  keySeq: z.number().int().positive(),
});

/** Backs the doc editor's paste-a-link-to-get-a-chip: null when the issue isn't there or isn't visible to the caller. */
export const resolveIssueRefFn = createServerFn({ method: "GET" })
  .validator(resolveIssueRefSchema)
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) =>
      resolveIssueRef(tx, {
        organizationId: ctx.organizationId,
        teamId: data.teamId === "none" ? null : data.teamId,
        projectKey: data.projectKey,
        keySeq: data.keySeq,
      }),
    );
  });
