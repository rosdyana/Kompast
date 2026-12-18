import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseFixture } from "./database-fixture";
import { withAuthorizedTenant } from "../permissions";
import { InvalidInputError, NotFoundError } from "../errors";
import { createDatabaseNamed, addPropertyNamed, createRowNamed, describeDatabase, queryDatabaseNamed, resolveFilterNames, resolvePropertyRef, resolveSortNames, resolveValueNames, loadPeopleDirectory, todayInTimeZone, updateRowNamed } from "../database-names";
import { listDatabaseProperties } from "../database";

const fx = databaseFixture("dbnames");
const { orgId, ids, ctxOf } = fx;
const alice = ctxOf(ids.alice);
const bob = ctxOf(ids.bob);
const dave = ctxOf(ids.dave);
const origin = "api" as const;

let dbId = "";
const run = <T>(ctx: typeof alice, fn: Parameters<typeof withAuthorizedTenant<T>>[1]) => withAuthorizedTenant(ctx, fn);

async function titles(args: Omit<Parameters<typeof queryDatabaseNamed>[1], "databasePageId">, ctx = alice) {
  const res = await run(ctx, (tx) => queryDatabaseNamed(tx, { databasePageId: dbId, ...args }, ctx));
  return res.rows.map((r) => r.title);
}

beforeAll(async () => {
  await fx.setup();
  const created = await run(alice, (tx) =>
    createDatabaseNamed(
      tx,
      {
        title: "Names",
        teamId: fx.teamA,
        origin,
        properties: [
          { name: "Owner", type: "person" },
          { name: "Priority", type: "select", options: ["Low", "High"] },
          { name: "Score", type: "number" },
          { name: "Tags", type: "multi_select", options: ["x", "y"] },
          { name: "Done?", type: "checkbox" },
        ],
      },
      alice,
    ),
  );
  dbId = created.id;
  const row = (title: string, values: Record<string, unknown>) => run(alice, (tx) => createRowNamed(tx, { databasePageId: dbId, title, values, origin }, alice));
  await row("A", { status: "Done", Owner: "me", Priority: "Low", Score: 1 });
  await row("B", { Status: "done", Owner: "bob@example.com".replace("bob", ids.bob), Priority: "High", Score: 5, Tags: ["x", "y"] });
  await row("C", { Status: "In progress", Owner: ["Bob"], Priority: "High", Score: 9, Date: "2026-12-18" });
  await row("D", { Status: "Done", Priority: "High", "Done?": true });
  await row("E", {});
});

afterAll(async () => {
  await fx.cleanup();
  await fx.close();
});

describe("name resolution", () => {
  it("resolves properties by id or case-insensitive name and virtual columns", async () => {
    const props = await run(alice, (tx) => listDatabaseProperties(tx, dbId));
    expect(resolvePropertyRef(props, "status").name).toBe("Status");
    expect(resolvePropertyRef(props, props[0]!.id).id).toBe(props[0]!.id);
    expect(resolvePropertyRef(props, "Name").id).toBe("title");
    expect(resolvePropertyRef(props, "Created time").id).toBe("created_time");
    expect(() => resolvePropertyRef(props, "Nope")).toThrow(/Unknown property "Nope".*Status.*Owner/);
  });

  it("lists valid options and operators in errors", async () => {
    const props = await run(alice, (tx) => listDatabaseProperties(tx, dbId));
    const dir = await run(alice, (tx) => loadPeopleDirectory(tx, orgId));
    expect(() => resolveFilterNames(props, { property: "Status", operator: "is", value: "Nonsense" }, dir, alice)).toThrow(/Valid options: Not started, In progress, Done/);
    expect(() => resolveFilterNames(props, { property: "Status", operator: "contains", value: "x" }, dir, alice)).toThrow(/Valid operators: is, is_not/);
    expect(() => resolveFilterNames(props, { property: "Status", operator: "is" }, dir, alice)).toThrow(/needs a value/);
    expect(() => resolveFilterNames(props, { property: "Owner", operator: "has_any", value: "nobody" }, dir, alice)).toThrow(/Unknown person "nobody"/);
    expect(() => resolveFilterNames(props, { op: "and", children: [{ op: "or", children: [{ op: "and", children: [] }] }] }, dir, alice)).toThrow(/one level deep/);
    expect(() => resolveSortNames(props, [{ property: "Status", direction: "up" }])).toThrow(/asc.*desc/);
    expect(() => resolveValueNames(props, { "Created time": "2026-01-01" }, dir, alice)).toThrow(/read-only/);
    expect(() => resolveValueNames(props, { Score: "abc" }, dir, alice)).toThrow(/needs a number/);
  });

  it("turns names into ids with me / name / email and dates", async () => {
    const props = await run(alice, (tx) => listDatabaseProperties(tx, dbId));
    const dir = await run(alice, (tx) => loadPeopleDirectory(tx, orgId));
    const owner = props.find((p) => p.name === "Owner")!;
    const f = resolveFilterNames(props, { op: "or", children: [{ property: "Owner", operator: "has_any", value: ["me", "Bob"] }, { property: "Date", operator: "date_on_or_after", value: "this_week" }] }, dir, alice);
    expect(f.children[0]).toMatchObject({ propertyId: owner.id, value: ["me", ids.bob] });
    expect(f.children[1]).toMatchObject({ operator: "date_on_or_after", value: { relative: "this_week" } });
    const v = resolveValueNames(props, { Owner: "me", Date: "2026-12-24", Status: null }, dir, alice);
    expect(v[owner.id]).toEqual([ids.alice]);
  });

  it("computes today in a time zone", () => {
    const at = new Date("2026-12-17T20:00:00Z");
    expect(todayInTimeZone("UTC", at)).toBe("2026-12-17");
    expect(todayInTimeZone("Asia/Jakarta", at)).toBe("2026-12-18");
    expect(() => todayInTimeZone("Mars/Base")).toThrow(InvalidInputError);
  });
});

describe("queryDatabaseNamed", () => {
  it("filters with nested AND/OR groups by names", async () => {
    // Status is Done AND (Owner has me OR Priority is High)  -> A (owner me), B (High), D (High)
    const got = await titles({
      filter: {
        op: "and",
        children: [
          { property: "Status", operator: "is", value: "Done" },
          { op: "or", children: [{ property: "Owner", operator: "has_any", value: ["me"] }, { property: "Priority", operator: "is", value: "High" }] },
        ],
      },
      sorts: [{ property: "Title" }],
    });
    expect(got).toEqual(["A", "B", "D"]);
  });

  it("sorts by name, searches, pages, and accepts a single condition", async () => {
    expect(await titles({ filter: { property: "Score", operator: "gt", value: 2 }, sorts: [{ property: "Score", direction: "desc" }] })).toEqual(["C", "B"]);
    expect(await titles({ search: "d" })).toEqual(["D"]);
    expect(await titles({ sorts: [{ property: "Title", direction: "desc" }], limit: 2, offset: 1 })).toEqual(["D", "C"]);
    expect(await titles({ filter: { property: "Done?", operator: "is_checked" } })).toEqual(["D"]);
  });

  it("resolves 'me' for the caller, and renders option/user names and dates", async () => {
    const res = await run(alice, (tx) => queryDatabaseNamed(tx, { databasePageId: dbId, filter: { property: "Owner", operator: "has_any", value: "Bob" }, sorts: [{ property: "Title" }] }, alice));
    expect(res.total).toBe(2);
    expect(res.rows[0]!.properties).toMatchObject({ Status: "Done", Owner: ["Bob"], Priority: "High", Score: 5, Tags: ["x", "y"], "Done?": false });
    expect(res.rows[1]!.properties).toMatchObject({ Date: "2026-12-18" });
    expect(res.appliedFilter).toMatchObject({ op: "and", children: [{ property: "Owner", operator: "has_any", value: ["Bob"] }] });
  });

  it("is invisible to a user outside the team, without a title leak", async () => {
    const err = await run(dave, (tx) => queryDatabaseNamed(tx, { databasePageId: dbId }, dave)).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(String(err.message)).not.toContain("Names");
    await expect(run(dave, (tx) => describeDatabase(tx, dbId, dave))).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("describe and write helpers", () => {
  it("describes the schema and views by name", async () => {
    const d = await run(alice, (tx) => describeDatabase(tx, dbId, alice));
    expect(d.title).toBe("Names");
    const status = d.properties.find((p) => p.name === "Status")!;
    expect(status).toMatchObject({ type: "select", options: [{ name: "Not started" }, { name: "In progress" }, { name: "Done" }] });
    expect(d.properties.map((p) => p.name)).toContain("Created by");
    expect(d.views[0]!.config.visibleProperties[0]).toBe("Title");
  });

  it("updates by names, clears with null, renames via Title, and checks the database", async () => {
    const [row] = (await run(alice, (tx) => queryDatabaseNamed(tx, { databasePageId: dbId, search: "E" }, alice))).rows;
    const updated = await run(alice, (tx) => updateRowNamed(tx, { rowPageId: row!.id, values: { Status: "Done", Score: 3, Title: "E2" }, origin }, alice));
    expect(updated).toMatchObject({ title: "E2", properties: { Status: "Done", Score: 3 } });
    const cleared = await run(alice, (tx) => updateRowNamed(tx, { rowPageId: row!.id, values: { Score: null }, origin }, alice));
    expect(cleared.properties.Score).toBeUndefined();
    await expect(run(alice, (tx) => updateRowNamed(tx, { rowPageId: row!.id, databasePageId: "other", values: { Score: 1 }, origin }, alice))).rejects.toBeInstanceOf(NotFoundError);
    // bob is on the team and can edit; dave can't see it
    await expect(run(dave, (tx) => updateRowNamed(tx, { rowPageId: row!.id, values: { Score: 1 }, origin }, dave))).rejects.toBeInstanceOf(NotFoundError);
    await expect(run(bob, (tx) => updateRowNamed(tx, { rowPageId: row!.id, values: {}, origin }, bob))).rejects.toThrow(/Nothing to update/);
  });

  it("adds a property by name with option names", async () => {
    const p = await run(alice, (tx) => addPropertyNamed(tx, { databasePageId: dbId, name: "Sprint", type: "select", options: ["S1", "S2"], origin }, alice));
    expect(p).toMatchObject({ name: "Sprint", type: "select", options: [{ name: "S1" }, { name: "S2" }] });
    await expect(run(alice, (tx) => addPropertyNamed(tx, { databasePageId: dbId, name: "sprint", type: "text", origin }, alice))).rejects.toThrow(/already exists/);
  });
});
