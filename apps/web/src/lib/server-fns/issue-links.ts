import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { linkIssues, unlinkIssue, withAuthorizedTenant } from "@kompast/core";
import { requireAuthContext } from "../session";

export const linkIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ fromIssueId: z.string().min(1), toIssueId: z.string().min(1), type: z.enum(["blocks", "relates", "duplicates", "clones"]) }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => linkIssues(tx, data));
  });

export const unlinkIssueFn = createServerFn({ method: "POST" })
  .validator(z.object({ linkId: z.string().min(1) }))
  .handler(async ({ data }) => {
    const ctx = await requireAuthContext();
    return withAuthorizedTenant(ctx, (tx) => unlinkIssue(tx, data.linkId));
  });
