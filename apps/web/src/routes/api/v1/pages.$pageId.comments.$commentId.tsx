import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import { and, eq, schema } from "@kompast/db";
import { updatePageComment, withAuthorizedTenant, type Tx } from "@kompast/core";
import { ApiError, requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";
import { resolvePage } from "@/lib/api-resolvers";

const editCommentSchema = z.object({ text: z.string().min(1) });

export const Route = createFileRoute("/api/v1/pages/$pageId/comments/$commentId")({
  server: {
    handlers: {
      /** Replaces the body of the caller's own doc comment. 403 when the caller isn't the author. */
      PATCH: async ({ request, params }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:write", "api");
          const body = editCommentSchema.parse(await request.json());

          return withAuthorizedTenant(ctx, async (tx) => {
            await resolvePage(tx, ctx, params.pageId, "comment");
            await assertCommentOnPage(tx, params.commentId, params.pageId);
            const result = await updatePageComment(tx, {
              commentId: params.commentId,
              actorId: ctx.userId,
              bodyJson: { text: body.text },
              origin: ctx.origin,
              originClient: request.headers.get("user-agent") ?? undefined,
            });
            return jsonResponse({ id: params.commentId, edited: result.edited });
          });
        }),
    },
  },
});

/** The comment must actually belong to the page in the URL, otherwise a caller could edit a comment through any page they can comment on. */
async function assertCommentOnPage(tx: Tx, commentId: string, pageId: string) {
  const [row] = await tx
    .select({ id: schema.pageComment.id })
    .from(schema.pageComment)
    .where(and(eq(schema.pageComment.id, commentId), eq(schema.pageComment.pageId, pageId)));
  if (!row) throw new ApiError(404, "Not Found", `Comment ${commentId} not found on this page`);
}
