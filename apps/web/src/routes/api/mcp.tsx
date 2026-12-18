import { createFileRoute } from "@tanstack/react-router";
import { mcpHandlers } from "@/lib/mcp-route";

/** Legacy alias of `/mcp` (the canonical URL, see routes/mcp.tsx); kept so existing client configs keep working. */
export const Route = createFileRoute("/api/mcp")({
  server: { handlers: mcpHandlers },
});
