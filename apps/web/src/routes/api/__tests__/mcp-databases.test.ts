import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema, eq, adminDb as admin } from "@kompast/db";
import { createDatabaseNamed, withAuthorizedTenant } from "@kompast/core";
import { id } from "@kompast/core/ids";
import { getAuth } from "../../../lib/auth";
import { Route as McpRoute } from "../mcp";

type Handler = (opts: { request: Request; params: Record<string, string> }) => Promise<Response>;
const mcp = McpRoute.options.server!.handlers as { POST: Handler };

async function rpc(token: string, method: string, params: unknown) {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` });
  const res = await mcp.POST({ request: new Request("http://x/api/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), params: {} });
  return res.json();
}
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const body = await rpc(token, "tools/call", { name, arguments: args });
  return body.result as { isError?: boolean; content: { text: string }[] };
}
async function ok(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await call(token, name, args);
  if (r.isError) throw new Error(`${name} failed: ${r.content[0]!.text}`);
  return JSON.parse(r.content[0]!.text);
}

describe("MCP database tools", () => {
  const orgId = "test-mcp-db-org";
  const teamId = "test-mcp-db-team";
  const alice = "test-mcp-db-alice";
  const dave = "test-mcp-db-dave";
  let token: string;
  let readToken: string;
  let daveToken: string;
  let dbId: string;

  async function cleanup() {
    await admin.delete(schema.page).where(eq(schema.page.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    for (const u of [alice, dave]) await admin.delete(schema.apikey).where(eq(schema.apikey.referenceId, u));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    for (const u of [alice, dave]) await admin.delete(schema.user).where(eq(schema.user.id, u));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  beforeAll(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "MCP DB Org", slug: orgId });
    await admin.insert(schema.user).values([
      { id: alice, name: "Alice", email: `${alice}@example.com` },
      { id: dave, name: "Dave", email: `${dave}@example.com` },
    ]);
    await admin.insert(schema.member).values([alice, dave].map((userId) => ({ id: id("mem"), organizationId: orgId, userId, role: "member" })));
    await admin.insert(schema.team).values({ id: teamId, organizationId: orgId, name: "Team" });
    await admin.insert(schema.teamMember).values({ id: `tmem-${teamId}-${alice}`, teamId, userId: alice, membershipKey: `${teamId}:${alice}` });
    const auth = await getAuth();
    const key = (userId: string, pages: string[]) => auth.api.createApiKey({ body: { userId, permissions: { pages }, metadata: { organizationId: orgId } } }).then((k) => k.key);
    token = await key(alice, ["read", "write"]);
    readToken = await key(alice, ["read"]);
    daveToken = await key(dave, ["read", "write"]);
    const ctx = { userId: alice, organizationId: orgId };
    dbId = (
      await withAuthorizedTenant(ctx, (tx) =>
        createDatabaseNamed(tx, { title: "Tasks", teamId, origin: "mcp", properties: [{ name: "Priority", type: "select", options: ["Low", "High"] }, { name: "Owner", type: "person" }] }, ctx),
      )
    ).id;
  });

  afterAll(cleanup);

  it("lists the database tools with the filter shape taught in query_database", async () => {
    const body = await rpc(token, "tools/list", {});
    const tools = body.result.tools as { name: string; description: string }[];
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_database", "query_database", "create_database", "add_database_property", "create_database_row", "update_database_row"]));
    const q = tools.find((t) => t.name === "query_database")!;
    expect(q.description).toContain("has_any");
    expect(q.description).toContain('"op":"or"');
    expect(q.description).toContain("date_between");
  });

  it("creates rows, queries with an AND/OR filter by names, updates and clears", async () => {
    const mk = (title: string, values: Record<string, unknown>) => ok(token, "create_database_row", { databaseId: dbId, title, values });
    const a = await mk("A", { Status: "Done", Owner: "me", Priority: "Low" });
    await mk("B", { Status: "Done", Priority: "High" });
    await mk("C", { Status: "Done", Priority: "Low" });
    await mk("D", { Status: "In progress", Owner: "me", Priority: "High" });
    expect(a.properties).toMatchObject({ Status: "Done", Owner: ["Alice"], Priority: "Low" });

    const res = await ok(token, "query_database", {
      databaseId: dbId,
      filter: {
        op: "and",
        children: [
          { property: "Status", operator: "is", value: "Done" },
          { op: "or", children: [{ property: "Owner", operator: "has_any", value: ["me"] }, { property: "Priority", operator: "is", value: "High" }] },
        ],
      },
      sorts: [{ property: "Title" }],
    });
    expect(res.rows.map((r: { title: string }) => r.title)).toEqual(["A", "B"]);
    expect(res.total).toBe(2);

    const upd = await ok(token, "update_database_row", { rowPageId: a.id, values: { Status: "Not started", Owner: null } });
    expect(upd.properties.Status).toBe("Not started");
    expect(upd.properties.Owner).toBeUndefined();

    const page = await ok(token, "get_page", { pageId: a.id });
    expect(page.content).toContain("- Status: Not started");
    const list = await ok(token, "list_pages", {});
    expect(JSON.stringify(list)).not.toContain(a.id);
    const found = await ok(token, "search_pages", { query: "Tasks" });
    expect(found.data.find((p: { id: string }) => p.id === dbId)).toMatchObject({ type: "database" });
  });

  it("get_database shows schema and views by name; create_database and add_database_property work", async () => {
    const db = await ok(token, "get_database", { databaseId: dbId });
    expect(db.properties.find((p: { name: string }) => p.name === "Priority").options.map((o: { name: string }) => o.name)).toEqual(["Low", "High"]);
    expect(db.views[0].config.visibleProperties).toContain("Priority");

    const created = await ok(token, "create_database", { title: "Bugs", teamId, properties: [{ name: "Severity", type: "select", options: ["S1", "S2"] }] });
    expect(created.properties.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(["Status", "Severity"]));
    const added = await ok(token, "add_database_property", { databaseId: created.id, name: "Notes", type: "text" });
    expect(added).toMatchObject({ name: "Notes", type: "text" });
    const dup = await call(token, "add_database_property", { databaseId: created.id, name: "notes", type: "text" });
    expect(dup.isError).toBe(true);
  });

  it("turns bad names into tool errors that list the valid ones", async () => {
    const r = await call(token, "query_database", { databaseId: dbId, filter: { property: "Priority", operator: "is", value: "Urgent" } });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Valid options: Low, High");
    const r2 = await call(token, "query_database", { databaseId: dbId, filter: { property: "Nope", operator: "is", value: "x" } });
    expect(r2.content[0]!.text).toContain("Valid properties:");
  });

  it("refuses write tools without pages:write and hides the database from non-members", async () => {
    for (const [name, args] of [
      ["create_database", { title: "X" }],
      ["add_database_property", { databaseId: dbId, name: "N", type: "text" }],
      ["create_database_row", { databaseId: dbId, title: "x" }],
      ["update_database_row", { rowPageId: "x", values: {} }],
    ] as const) {
      const r = await call(readToken, name, args);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain("pages:write");
    }
    expect((await call(readToken, "get_database", { databaseId: dbId })).isError).toBeFalsy();
    for (const [name, args] of [
      ["get_database", { databaseId: dbId }],
      ["query_database", { databaseId: dbId }],
      ["create_database_row", { databaseId: dbId, title: "x" }],
    ] as const) {
      const r = await call(daveToken, name, args);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).not.toContain("Tasks");
    }
  });
});
