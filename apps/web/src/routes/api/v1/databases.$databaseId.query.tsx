import { createFileRoute } from "@tanstack/react-router";
import { queryDatabaseNamed, withAuthorizedTenant } from "@kompast/core";
import { requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";
import { queryBodySchema } from "@/lib/database-api";

export const Route = createFileRoute("/api/v1/databases/$databaseId/query")({
  server: {
    handlers: {
      /** A POST because the filter is a JSON document. Property and option names or ids are accepted; see the OpenAPI description. */
      POST: async ({ request, params }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:read", "api");
          const body = queryBodySchema.parse(await request.json().catch(() => ({})));
          return withAuthorizedTenant(ctx, async (tx) => jsonResponse(await queryDatabaseNamed(tx, { databasePageId: params.databaseId, ...body }, ctx)));
        }),
    },
  },
});
