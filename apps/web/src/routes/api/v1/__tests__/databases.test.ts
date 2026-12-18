import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema, eq, adminDb as admin } from "@kompast/db";
import { createDatabaseNamed, withAuthorizedTenant } from "@kompast/core";
import { id } from "@kompast/core/ids";
import { getAuth } from "../../../../lib/auth";
import { Route as DatabaseRoute } from "../databases.$databaseId";
import { Route as QueryRoute } from "../databases.$databaseId.query";
import { Route as RowsRoute } from "../databases.$databaseId.rows";
import { Route as RowRoute } from "../databases.$databaseId.rows.$pageId";
import { Route as PageItemRoute } from "../pages.$pageId";
import { Route as PagesRoute } from "../pages";

type Handler = (opts: { request: Request; params: Record<string, string> }) => Promise<Response>;
const getDb = (DatabaseRoute.options.server!.handlers as { GET: Handler }).GET;
const postQuery = (QueryRoute.options.server!.handlers as { POST: Handler }).POST;
const postRow = (RowsRoute.options.server!.handlers as { POST: Handler }).POST;
const patchRow = (RowRoute.options.server!.handlers as { PATCH: Handler }).PATCH;
const getPage = (PageItemRoute.options.server!.handlers as { GET: Handler }).GET;
const listPages = (PagesRoute.options.server!.handlers as { GET: Handler }).GET;

function req(url: string, options: { method?: string; token?: string; body?: unknown } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return new Request(url, { method: options.method ?? "GET", headers, body: options.body !== undefined ? JSON.stringify(options.body) : undefined });
}

describe("/api/v1/databases", () => {
  const orgId = "test-rest-db-org";
  const teamId = "test-rest-db-team";
  const alice = "test-rest-db-alice";
  const dave = "test-rest-db-dave";
  let token: string;
  let readToken: string;
  let daveToken: string;
  let dbId: string;
  let viewId: string;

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
    await admin.insert(schema.organization).values({ id: orgId, name: "REST DB Org", slug: orgId });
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
    const created = await withAuthorizedTenant(ctx, (tx) =>
      createDatabaseNamed(
        tx,
        {
          title: "Secret Roadmap",
          teamId,
          origin: "api",
          properties: [
            { name: "Priority", type: "select", options: ["Low", "High"] },
            { name: "Owner", type: "person" },
          ],
        },
        ctx,
      ),
    );
    dbId = created.id;
    viewId = created.defaultViewId;
  });

  afterAll(cleanup);

  it("GET returns the schema and views by name", async () => {
    const res = await getDb({ request: req(`http://x/api/v1/databases/${dbId}`, { token }), params: { databaseId: dbId } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.title).toBe("Secret Roadmap");
    expect(body.properties.find((p: { name: string }) => p.name === "Priority")).toMatchObject({ type: "select", options: [{ name: "Low" }, { name: "High" }] });
    expect(body.views[0]).toMatchObject({ id: viewId, layout: "table" });
  });

  it("POST rows creates by names (201), PATCH updates and clears, query filters with AND/OR", async () => {
    const mk = async (title: string, values: Record<string, unknown>) => {
      const res = await postRow({ request: req(`http://x/api/v1/databases/${dbId}/rows`, { method: "POST", token, body: { title, values } }), params: { databaseId: dbId } });
      expect(res.status).toBe(201);
      return res.json();
    };
    const a = await mk("Row A", { Status: "Done", Priority: "High", Owner: "me" });
    await mk("Row B", { Status: "Done", Priority: "Low" });
    await mk("Row C", { Status: "In progress", Priority: "High" });
    expect(a.properties).toMatchObject({ Status: "Done", Priority: "High", Owner: ["Alice"] });

    const query = async (body: unknown) => {
      const res = await postQuery({ request: req(`http://x/api/v1/databases/${dbId}/query`, { method: "POST", token, body }), params: { databaseId: dbId } });
      expect(res.status).toBe(200);
      return res.json();
    };
    const filter = {
      op: "and",
      children: [
        { property: "Status", operator: "is", value: "Done" },
        { op: "or", children: [{ property: "Owner", operator: "has_any", value: ["me"] }, { property: "Priority", operator: "is", value: "Low" }] },
      ],
    };
    const both = await query({ filter, sorts: [{ property: "Title", direction: "desc" }] });
    expect(both.rows.map((r: { title: string }) => r.title)).toEqual(["Row B", "Row A"]);
    expect(both.total).toBe(2);
    expect((await query({ viewId, search: "row c" })).rows).toHaveLength(1);
    expect((await query({ limit: 2 })).hasMore).toBe(true);

    const patched = await patchRow({
      request: req(`http://x/api/v1/databases/${dbId}/rows/${a.id}`, { method: "PATCH", token, body: { values: { Priority: null, Status: "In progress", Title: "Row A2" } } }),
      params: { databaseId: dbId, pageId: a.id },
    });
    expect(patched.status).toBe(200);
    const p = await patched.json();
    expect(p.title).toBe("Row A2");
    expect(p.properties.Priority).toBeUndefined();
    expect(p.properties.Status).toBe("In progress");

    // A row's page GET lists its properties above the content.
    const page = await (await getPage({ request: req(`http://x/api/v1/pages/${a.id}`, { token }), params: { pageId: a.id } })).json();
    expect(page.content).toContain("- Status: In progress");
    expect(page.content).toContain("- Owner: Alice");
  });

  it("returns problem+json 400 listing valid names for a bad filter or value", async () => {
    const bad = await postQuery({
      request: req(`http://x/api/v1/databases/${dbId}/query`, { method: "POST", token, body: { filter: { property: "Status", operator: "is", value: "Nope" } } }),
      params: { databaseId: dbId },
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).detail).toContain("Valid options: Not started, In progress, Done");
    const badRow = await postRow({ request: req(`http://x/api/v1/databases/${dbId}/rows`, { method: "POST", token, body: { title: "x", values: { Nope: 1 } } }), params: { databaseId: dbId } });
    expect(badRow.status).toBe(400);
    expect((await badRow.json()).detail).toContain("Unknown property");
  });

  it("enforces scopes: read token can read, not write; no token is 401", async () => {
    expect((await postQuery({ request: req(`http://x/api/v1/databases/${dbId}/query`, { method: "POST", token: readToken, body: {} }), params: { databaseId: dbId } })).status).toBe(200);
    expect((await getDb({ request: req(`http://x/api/v1/databases/${dbId}`, { token: readToken }), params: { databaseId: dbId } })).status).toBe(200);
    const w = await postRow({ request: req(`http://x/api/v1/databases/${dbId}/rows`, { method: "POST", token: readToken, body: { title: "x" } }), params: { databaseId: dbId } });
    expect(w.status).toBeGreaterThanOrEqual(401);
    expect(w.status).toBeLessThanOrEqual(403);
    expect((await getDb({ request: req(`http://x/api/v1/databases/${dbId}`), params: { databaseId: dbId } })).status).toBe(401);
  });

  it("404s an inaccessible or unknown database on every route without leaking the title", async () => {
    const calls: [string, Handler, string, unknown][] = [
      ["GET", getDb, `/databases/${dbId}`, undefined],
      ["POST", postQuery, `/databases/${dbId}/query`, {}],
      ["POST", postRow, `/databases/${dbId}/rows`, { title: "x" }],
    ];
    for (const [method, handler, path, body] of calls) {
      const res = await handler({ request: req(`http://x/api/v1${path}`, { method, token: daveToken, body }), params: { databaseId: dbId } });
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain("Secret Roadmap");
    }
    const rowRes = await patchRow({ request: req(`http://x/api/v1/databases/${dbId}/rows/nope`, { method: "PATCH", token: daveToken, body: { values: {} } }), params: { databaseId: dbId, pageId: "nope" } });
    expect(rowRes.status).toBe(404);
    const unknown = await getDb({ request: req(`http://x/api/v1/databases/missing`, { token }), params: { databaseId: "missing" } });
    expect(unknown.status).toBe(404);
    // A doc page is not a database.
    const docs = await listPages({ request: req("http://x/api/v1/pages", { token }), params: {} });
    expect(docs.status).toBe(200);
  });

  it("PATCH refuses a row addressed through the wrong database", async () => {
    const ctx = { userId: alice, organizationId: orgId };
    const other = await withAuthorizedTenant(ctx, (tx) => createDatabaseNamed(tx, { title: "Other", teamId, origin: "api" }, ctx));
    const row = await (await postRow({ request: req(`http://x/api/v1/databases/${dbId}/rows`, { method: "POST", token, body: { title: "R" } }), params: { databaseId: dbId } })).json();
    const res = await patchRow({
      request: req(`http://x/api/v1/databases/${other.id}/rows/${row.id}`, { method: "PATCH", token, body: { values: { Status: "Done" } } }),
      params: { databaseId: other.id, pageId: row.id },
    });
    expect(res.status).toBe(404);
  });
});
