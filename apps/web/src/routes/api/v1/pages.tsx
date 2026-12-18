import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import { and, eq, isNull, schema } from "@kompast/db";
import { createPage, filterAccessiblePages, listPageTree, requireTeamMember, withAuthorizedTenant, withIdempotency } from "@kompast/core";
import { requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";
import { resolvePage, resolveProject } from "@/lib/api-resolvers";
import { seedPageContentFromMarkdown } from "@/lib/seed-page-content";

function serializePage(page: typeof schema.page.$inferSelect) {
  return {
    id: page.id,
    title: page.title,
    icon: page.icon,
    parentPageId: page.parentPageId,
    projectId: page.projectId,
    teamId: page.teamId,
    /** In the caller's own Private space. Only ever true for the caller's pages: RLS hides everyone else's. */
    private: page.privateOwnerId !== null,
    /** A private page its owner has invited specific people into (Notion's "Shared"). */
    shared: page.sharedWith.length > 0,
    type: page.type,
    createdAt: page.createdAt.toISOString(),
    updatedAt: page.updatedAt.toISOString(),
  };
}

const createPageSchema = z.object({
  title: z.string().min(1),
  parentPageId: z.string().nullable().optional(),
  projectKey: z.string().optional(),
  /** Team space. Mutually exclusive with projectKey; omit both for the shared Workspace space (or to inherit parentPageId's space). */
  teamId: z.string().optional(),
  /** The caller's own Private space (visible to them alone). Mutually exclusive with projectKey/teamId. */
  private: z.boolean().optional(),
  content: z.string().optional(),
});

export const Route = createFileRoute("/api/v1/pages")({
  server: {
    handlers: {
      GET: async ({ request }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:read", "api");
          const url = new URL(request.url);
          const projectKey = url.searchParams.get("projectKey");

          return withAuthorizedTenant(ctx, async (tx) => {
            const projectId = projectKey ? (await resolveProject(tx, ctx.organizationId, projectKey)).id : null;
            const pages =
              projectKey !== null
                ? await tx
                    .select()
                    .from(schema.page)
                    .where(and(eq(schema.page.organizationId, ctx.organizationId), isNull(schema.page.archivedAt), eq(schema.page.projectId, projectId!)))
                : await listPageTree(tx, ctx.organizationId, null);
            // Database rows are queried through /databases/{id}/query, not listed (listPageTree already leaves them out).
            const databaseIds = new Set(pages.filter((p) => p.type === "database").map((p) => p.id));
            const visible = await filterAccessiblePages(tx, pages.filter((p) => !p.parentPageId || !databaseIds.has(p.parentPageId)), ctx);
            return jsonResponse({ data: visible.map(serializePage) });
          });
        }),

      POST: async ({ request }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:write", "api");
          const body = createPageSchema.parse(await request.json());
          const idempotencyKey = request.headers.get("idempotency-key");

          return withAuthorizedTenant(ctx, async (tx) => {
            const run = async () => {
              // undefined (not null) when unspecified: under a parent, that means
              // "inherit the parent's space" rather than "force Workspace".
              const projectId = body.projectKey ? (await resolveProject(tx, ctx.organizationId, body.projectKey)).id : undefined;
              if (body.teamId) await requireTeamMember(tx, { ...ctx, teamId: body.teamId });
              // Same rule as the UI's createPageFn: adding a sub-page needs edit access to the parent.
              if (body.parentPageId) await resolvePage(tx, ctx, body.parentPageId, "edit");
              const page = await createPage(tx, {
                organizationId: ctx.organizationId,
                title: body.title,
                parentPageId: body.parentPageId,
                projectId,
                teamId: body.teamId,
                privateOwnerId: body.private ? ctx.userId : undefined,
                actorUserId: ctx.userId,
              });

              // Safe to write ydoc_state directly ONLY because this page was
              // just created — no live collab connection can possibly exist
              // for an id that didn't exist a moment ago, so there's nothing
              // to race with. This is NOT a pattern for updating an existing
              // page's content (see PATCH, deliberately not implemented for
              // that reason — see api-resolvers.ts / plan notes).
              if (body.content) {
                await seedPageContentFromMarkdown(tx, page.id, body.content, ctx.organizationId);
              }

              return serializePage(page);
            };

            if (!idempotencyKey) return jsonResponse(await run(), 201);
            const { replayed, response } = await withIdempotency(tx, ctx.organizationId, "create_page", idempotencyKey, run);
            return jsonResponse(response, replayed ? 200 : 201);
          });
        }),
    },
  },
});
