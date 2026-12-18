import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import { updateRowNamed, withAuthorizedTenant } from "@kompast/core";
import { requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";

const updateRowSchema = z.object({
  /** Property name (or id) -> new value; null clears it. "Title" renames the row. */
  values: z.record(z.string(), z.unknown()),
});

export const Route = createFileRoute("/api/v1/databases/$databaseId/rows/$pageId")({
  server: {
    handlers: {
      PATCH: async ({ request, params }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:write", "api");
          const body = updateRowSchema.parse(await request.json());
          return withAuthorizedTenant(ctx, async (tx) =>
            jsonResponse(await updateRowNamed(tx, { rowPageId: params.pageId, databasePageId: params.databaseId, values: body.values, origin: ctx.origin, originClient: "api" }, ctx)),
          );
        }),
    },
  },
});
