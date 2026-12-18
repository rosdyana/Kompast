import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import { createRowNamed, withAuthorizedTenant } from "@kompast/core";
import { requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";

const createRowSchema = z.object({
  title: z.string().optional(),
  /** Property name (or id) -> value, e.g. {"Status":"Done","Owner":"me"}. */
  values: z.record(z.string(), z.unknown()).optional(),
});

export const Route = createFileRoute("/api/v1/databases/$databaseId/rows")({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:write", "api");
          const body = createRowSchema.parse(await request.json());
          return withAuthorizedTenant(ctx, async (tx) =>
            jsonResponse(await createRowNamed(tx, { databasePageId: params.databaseId, title: body.title, values: body.values, origin: ctx.origin, originClient: "api" }, ctx), 201),
          );
        }),
    },
  },
});
