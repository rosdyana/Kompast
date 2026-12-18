import { createFileRoute } from "@tanstack/react-router";
import { mcpHandlers } from "@/lib/mcp-route";

/** Canonical MCP endpoint (`https://<domain>/mcp`). Server handlers only — no component. */
export const Route = createFileRoute("/mcp")({
  server: { handlers: mcpHandlers },
});
