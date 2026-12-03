import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import { and, eq, schema } from "@kompast/db";
import { updateComment, withAuthorizedTenant, type Tx } from "@kompast/core";
import { ApiError, requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";
import { resolveIssue } from "@/lib/api-resolvers";

const editCommentSchema = z.object({ text: z.string().min(1) });

export const Route = createFileRoute("/api/v1/issues/$issueKey/comments/$commentId")({
  server: {
    handlers: {
      /** Replaces the body of the caller's own comment. 403 when the caller isn't the author. */
      PATCH: async ({ request, params }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "issues:write", "api");
          const body = editCommentSchema.parse(await request.json());

          return withAuthorizedTenant(ctx, async (tx) => {
            const { issue } = await resolveIssue(tx, ctx.organizationId, params.issueKey);
            await assertCommentOnIssue(tx, params.commentId, issue.id);
            const result = await updateComment(tx, {
              commentId: params.commentId,
              actorId: ctx.userId,
              bodyJson: [{ type: "paragraph", content: [{ type: "text", text: body.text, styles: {} }] }],
              origin: ctx.origin,
              originClient: request.headers.get("user-agent") ?? undefined,
            });
            return jsonResponse({ id: params.commentId, edited: result.edited });
          });
        }),
    },
  },
});

/** The comment routes address a comment by id under an issue key, so the comment must actually belong to that issue. */
async function assertCommentOnIssue(tx: Tx, commentId: string, issueId: string) {
  const [row] = await tx
    .select({ id: schema.issueComment.id })
    .from(schema.issueComment)
    .where(and(eq(schema.issueComment.id, commentId), eq(schema.issueComment.issueId, issueId)));
  if (!row) throw new ApiError(404, "Not Found", `Comment ${commentId} not found on this issue`);
}
