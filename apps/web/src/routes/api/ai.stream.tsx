import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import { runDocTextAction, generateIssueDescription, generateSprintSummary, isDeploymentAdmin, withAuthorizedTenant } from "@kompast/core";
import { db } from "@kompast/db";
import { ApiError, requireSessionAuth } from "@/lib/api-auth";
import { rateLimit, tooManyRequests } from "@/lib/rate-limit";
import { aiStreamErrorMessage } from "@/lib/ai-stream-error";

// Caps keep one request from sending a whole book to the model.
const bodySchema = z.discriminatedUnion("feature", [
  z.object({
    feature: z.literal("doc"),
    action: z.enum(["continue", "improve", "shorten", "expand", "summarize", "translate", "fix_grammar", "formal", "casual", "suggest", "custom"]),
    text: z.string().min(1).max(20_000),
    targetLanguage: z.string().max(64).optional(),
    instruction: z.string().max(1000).optional(),
    format: z.enum(["markdown", "inline"]).optional(),
  }),
  z.object({
    feature: z.literal("issue-description"),
    title: z.string().min(1).max(500),
    context: z.string().max(50_000).optional(),
  }),
  z.object({
    feature: z.literal("sprint-summary"),
    sprintId: z.string().max(128),
  }),
]);

/**
 * A UI-only AI streaming endpoint — session-cookie auth, not a REST/MCP
 * surface (no PAT support, no api-response.ts problem+json envelope). AI
 * features aren't exposed to REST/MCP this pass — see README's P7 section
 * for that scope cut. Emits `data: {delta}` frames as text arrives, then
 * one final `data: {done:true}` frame; a mid-stream failure (including
 * "AI not configured") emits `data: {error}` instead of an HTTP-level
 * error, since by the time any text has streamed the response's status
 * code is already committed.
 */
export const Route = createFileRoute("/api/ai/stream")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let ctx;
        try {
          ctx = await requireSessionAuth(request);
        } catch (err) {
          if (err instanceof ApiError) return err.toResponse();
          throw err;
        }

        const limit = await rateLimit(`ai:${ctx.userId}`, 30, 60);
        if (!limit.ok) return tooManyRequests(limit.retryAfter);

        const parsed = bodySchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) {
          return new ApiError(400, "Bad Request", parsed.error.message).toResponse();
        }
        const body = parsed.data;

        // Once per request, and never allowed to break the response: a failed lookup just means "not an admin".
        const isAdmin = await isDeploymentAdmin(db, ctx.userId).catch(() => false);

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (frame: Record<string, unknown>) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            try {
              await withAuthorizedTenant(ctx, async (tx) => {
                const onDelta = (delta: string) => send({ delta });
                if (body.feature === "doc") {
                  await runDocTextAction(tx, { organizationId: ctx.organizationId, userId: ctx.userId, action: body.action, text: body.text, targetLanguage: body.targetLanguage, instruction: body.instruction, format: body.format, onDelta });
                } else if (body.feature === "issue-description") {
                  await generateIssueDescription(tx, { organizationId: ctx.organizationId, userId: ctx.userId, title: body.title, context: body.context, onDelta });
                } else {
                  await generateSprintSummary(tx, { organizationId: ctx.organizationId, userId: ctx.userId, sprintId: body.sprintId, onDelta });
                }
              });
              send({ done: true });
            } catch (err) {
              send({ error: aiStreamErrorMessage(err, "The AI provider request failed", { isDeploymentAdmin: isAdmin }) });
            } finally {
              controller.close();
            }
          },
        });

        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      },

      GET: async () => new Response(null, { status: 405, headers: { Allow: "POST" } }),
    },
  },
});
