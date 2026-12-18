import { createFileRoute } from "@tanstack/react-router";
import { describeDatabase, withAuthorizedTenant } from "@kompast/core";
import { requireApiAuth } from "@/lib/api-auth";
import { jsonResponse, handleApiRoute } from "@/lib/api-response";

export const Route = createFileRoute("/api/v1/databases/$databaseId")({
  server: {
    handlers: {
      /** Schema (properties, types, option names, operators) and views (filter/sorts by name). Not found when the caller can't open the database. */
      GET: async ({ request, params }) =>
        handleApiRoute(async () => {
          const ctx = await requireApiAuth(request, "pages:read", "api");
          return withAuthorizedTenant(ctx, async (tx) => jsonResponse(await describeDatabase(tx, params.databaseId, ctx)));
        }),
    },
  },
});
