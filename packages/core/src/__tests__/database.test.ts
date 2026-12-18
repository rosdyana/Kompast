import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq, sql } from "@kompast/db";
import { databaseFixture } from "./database-fixture";
import { withAuthorizedTenant } from "../permissions";
import { createPage, listPageTree, movePage, archivePage, restorePage, updatePageMeta } from "../page";
import { duplicatePageTree } from "../page-duplicate";
import { setPagePermission } from "../page-permission";
import { InvalidInputError, UserFacingError, NotFoundError, ConflictError } from "../errors";
import {
  addDatabaseProperty,
  addSelectOption,
  getDatabaseRow,
  listAccessibleDatabases,
  clearPersonalViewConfig,
  createDatabase,
  createDatabaseRow,
  createDatabaseView,
  deleteDatabaseProperty,
  deleteDatabaseView,
  getDatabase,
  getRowPropertyLines,
  listDatabaseMembers,
  moveDatabaseRow,
  reorderDatabaseProperty,
  reorderDatabaseView,
  saveViewForEveryone,
  setDatabaseRowValues,
  setPersonalViewConfig,
  updateDatabaseProperty,
  updateDatabaseView,
  type DatabaseProperty,
} from "../database";
import { queryDatabase } from "../database-query";
import { DEFAULT_DATABASE_VIEW_CONFIG, type DatabaseViewConfig } from "../database-view-config";

const fx = databaseFixture("dbcore");
const { orgId, ids, ctxOf } = fx;
const alice = ctxOf(ids.alice);
const bob = ctxOf(ids.bob);
const carol = ctxOf(ids.carol);
const dave = ctxOf(ids.dave);
const origin = "user" as const;
const q = { today: "2026-12-18", timeZone: "UTC" };

const run = <T>(ctx: { userId: string; organizationId: string }, fn: Parameters<typeof withAuthorizedTenant<T>>[1]) => withAuthorizedTenant(ctx, fn);

async function newDb(title = "Tasks") {
  return run(alice, (tx) => createDatabase(tx, { organizationId: orgId, actorUserId: ids.alice, title, teamId: fx.teamA, origin }));
}
const props = (dbId: string) => run(alice, async (tx) => (await getDatabase(tx, dbId, alice)).properties);
const byName = (ps: DatabaseProperty[], name: string) => ps.find((p) => p.name === name)!;
const addProp = (dbId: string, name: string, type: DatabaseProperty["type"], options?: Parameters<typeof addDatabaseProperty>[1]["options"]) =>
  run(alice, (tx) => addDatabaseProperty(tx, { databasePageId: dbId, name, type, options, origin }, alice));
const addRow = (dbId: string, title: string, values: Record<string, never | unknown> = {}) =>
  run(alice, (tx) => createDatabaseRow(tx, { databasePageId: dbId, title, values: values as never, origin }, alice));
const setVals = (rowId: string, values: Record<string, unknown>, ctx = alice) =>
  run(ctx, (tx) => setDatabaseRowValues(tx, { rowPageId: rowId, values: values as never, origin }, ctx));

beforeEach(() => fx.setup());
afterAll(async () => {
  await fx.cleanup();
  await fx.close();
});

describe("createDatabase / getDatabase", () => {
  it("creates a database page with Status + Date and one Table view", async () => {
    const { pageId, viewId } = await newDb();
    const detail = await run(alice, (tx) => getDatabase(tx, pageId, alice));
    expect(detail.page.type).toBe("database");
    expect(detail.properties.map((p) => [p.name, p.type])).toEqual([
      ["Status", "select"],
      ["Date", "date"],
    ]);
    expect(detail.properties[0]!.options.options?.map((o) => o.name)).toEqual(["Not started", "In progress", "Done"]);
    expect(detail.views).toHaveLength(1);
    expect(detail.views[0]).toMatchObject({ id: viewId, name: "Table", layout: "table", personalConfig: null });
    expect(detail.views[0]!.config.visibleProperties).toEqual(["title", ...detail.properties.map((p) => p.id)]);
    expect(detail.canEdit).toBe(true);
  });

  it("refuses a database inside a database and getDatabase on a plain page", async () => {
    const { pageId } = await newDb();
    await expect(run(alice, (tx) => createDatabase(tx, { organizationId: orgId, actorUserId: ids.alice, parentPageId: pageId, origin }))).rejects.toBeInstanceOf(UserFacingError);
    const doc = await run(alice, (tx) => createPage(tx, { organizationId: orgId, teamId: fx.teamA, title: "doc", actorUserId: ids.alice }));
    await expect(run(alice, (tx) => getDatabase(tx, doc.id, alice))).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a user outside the team sees no database, properties, views or rows (RLS)", async () => {
    const { pageId } = await newDb();
    await addRow(pageId, "secret row");
    await expect(run(dave, (tx) => getDatabase(tx, pageId, dave))).rejects.toBeInstanceOf(NotFoundError);
    await expect(run(dave, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, dave))).rejects.toBeInstanceOf(NotFoundError);
    const raw = await run(dave, async (tx) => ({
      props: await tx.select().from(schema.databaseProperty),
      views: await tx.select().from(schema.databaseView),
      values: await tx.select().from(schema.pagePropertyValue),
    }));
    expect(raw.props).toHaveLength(0);
    expect(raw.views).toHaveLength(0);
    expect(raw.values).toHaveLength(0);
    // a teammate does
    const rows = await run(bob, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, bob));
    expect(rows.rows.map((r) => r.title)).toEqual(["secret row"]);
  });
});

describe("properties", () => {
  it("adds, names uniquely, reorders, and shows new columns in shared views", async () => {
    const { pageId } = await newDb();
    const eff = await addProp(pageId, "Effort", "number", { format: "currency", currency: "idr" });
    expect(eff.options).toEqual({ format: "currency", currency: "IDR" });
    await expect(addProp(pageId, "effort", "text")).rejects.toBeInstanceOf(ConflictError);
    await expect(addProp(pageId, "  ", "text")).rejects.toBeInstanceOf(InvalidInputError);
    const detail = await run(alice, (tx) => getDatabase(tx, pageId, alice));
    expect(detail.views[0]!.config.visibleProperties).toContain(eff.id);

    const status = byName(detail.properties, "Status");
    await run(alice, (tx) => reorderDatabaseProperty(tx, { propertyId: eff.id, beforeId: status.id, origin }, alice));
    expect((await props(pageId)).map((p) => p.name)).toEqual(["Effort", "Status", "Date"]);
    await run(alice, (tx) => reorderDatabaseProperty(tx, { propertyId: eff.id, afterId: status.id, origin }, alice));
    expect((await props(pageId)).map((p) => p.name)).toEqual(["Status", "Effort", "Date"]);
  });

  it("needs edit access for schema changes but not view access to read", async () => {
    const { pageId } = await newDb();
    await run(alice, async (tx) => {
      await setPagePermission(tx, pageId, { type: "user", id: ids.alice }, "full");
      await setPagePermission(tx, pageId, { type: "user", id: ids.bob }, "view");
    });
    await expect(run(bob, (tx) => addDatabaseProperty(tx, { databasePageId: pageId, name: "X", type: "text", origin }, bob))).rejects.toBeInstanceOf(NotFoundError);
    const detail = await run(bob, (tx) => getDatabase(tx, pageId, bob));
    expect(detail.canEdit).toBe(false);
    // carol is in the team but not on the restricted page's list
    await expect(run(carol, (tx) => getDatabase(tx, pageId, carol))).rejects.toBeInstanceOf(NotFoundError);
  });

  it("validates row values by type and rejects unknown options and properties", async () => {
    const { pageId } = await newDb();
    const ps = await props(pageId);
    const status = byName(ps, "Status");
    const optId = status.options.options![0]!.id;
    const num = await addProp(pageId, "N", "number");
    const url = await addProp(pageId, "Link", "url");
    const chk = await addProp(pageId, "Done?", "checkbox");
    const multi = await addProp(pageId, "Tags", "multi_select", { options: [{ name: "a" }, { name: "b" }] });
    const row = await addRow(pageId, "r1");
    await expect(setVals(row.pageId, { [status.id]: "nope" })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { [num.id]: "5" })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { [num.id]: Number.NaN })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { [url.id]: "javascript:alert(1)" })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { [multi.id]: ["zzz"] })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { nonexistent: "x" })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { [chk.id]: "yes" })).rejects.toBeInstanceOf(InvalidInputError);
    const ok = await setVals(row.pageId, { [status.id]: optId, [num.id]: 4.5, [url.id]: "https://example.com", [chk.id]: true, [multi.id]: multi.options.options!.map((o) => o.id), title: "renamed" });
    expect(ok.title).toBe("renamed");
    expect(ok.values[status.id]).toBe(optId);
    expect(ok.values[num.id]).toBe(4.5);
    expect(ok.values[chk.id]).toBe(true);
    // null clears, false clears a checkbox
    const cleared = await setVals(row.pageId, { [num.id]: null, [chk.id]: false });
    expect(cleared.values[num.id]).toBeUndefined();
    expect(cleared.values[chk.id]).toBeUndefined();
  });

  it("date-only values are stored at UTC midnight; ranges are validated", async () => {
    const { pageId } = await newDb();
    const date = byName(await props(pageId), "Date");
    const row = await addRow(pageId, "r");
    const set = await setVals(row.pageId, { [date.id]: { start: "2026-03-04T23:30:00+07:00", end: "2026-03-06" } });
    expect(set.values[date.id]).toEqual({ start: "2026-03-04", end: "2026-03-06" });
    const [stored] = await fx.admin.select().from(schema.pagePropertyValue).where(eq(schema.pagePropertyValue.pageId, row.pageId));
    expect(stored!.dateStart!.toISOString()).toBe("2026-03-04T00:00:00.000Z");
    await expect(setVals(row.pageId, { [date.id]: { start: "2026-03-06", end: "2026-03-01" } })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setVals(row.pageId, { [date.id]: { start: "garbage" } })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("person values must be workspace members who can see the database", async () => {
    const { pageId } = await newDb();
    const person = await addProp(pageId, "Owner", "person");
    const row = await addRow(pageId, "r");
    expect((await setVals(row.pageId, { [person.id]: [ids.bob] })).values[person.id]).toEqual([ids.bob]);
    await expect(setVals(row.pageId, { [person.id]: [ids.dave] })).rejects.toBeInstanceOf(InvalidInputError); // other team
    await expect(setVals(row.pageId, { [person.id]: [ids.erin] })).rejects.toBeInstanceOf(InvalidInputError); // member, no team
    await expect(setVals(row.pageId, { [person.id]: [ids.outsider] })).rejects.toBeInstanceOf(InvalidInputError); // not in the workspace
    const members = await run(alice, (tx) => listDatabaseMembers(tx, pageId, alice));
    expect(members.map((m) => m.userId).sort()).toEqual([ids.alice, ids.bob, ids.carol].sort());
  });

  it("removing a select option clears it from values; is_empty then matches", async () => {
    const { pageId } = await newDb();
    const status = byName(await props(pageId), "Status");
    const [notStarted, inProgress, done] = status.options.options!;
    const r1 = await addRow(pageId, "r1", { [status.id]: notStarted!.id });
    await addRow(pageId, "r2", { [status.id]: inProgress!.id });
    const res = await run(alice, (tx) =>
      updateDatabaseProperty(tx, { propertyId: status.id, options: { options: [inProgress!, done!] }, origin }, alice),
    );
    expect(res.cleared).toBe(1);
    expect(res.property.options.options!.map((o) => o.name)).toEqual(["In progress", "Done"]);
    const rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, config: { ...DEFAULT_DATABASE_VIEW_CONFIG, filter: { kind: "group", op: "and", children: [{ kind: "condition", propertyId: status.id, operator: "is_empty" }] } }, ...q }, alice));
    expect(rows.rows.map((r) => r.pageId)).toEqual([r1.pageId]);
  });

  it("converts values on type change and reports what was cleared", async () => {
    const { pageId } = await newDb();
    const t = await addProp(pageId, "T", "text");
    const r1 = await addRow(pageId, "r1", { [t.id]: "12" });
    const r2 = await addRow(pageId, "r2", { [t.id]: "nope" });
    const r3 = await addRow(pageId, "r3", { [t.id]: "x, y" });
    // text -> number: only parseable values survive
    const toNum = await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t.id, type: "number", origin }, alice));
    expect(toNum.cleared).toBe(2);
    let rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(rows.rows.find((r) => r.pageId === r1.pageId)!.values[t.id]).toBe(12);
    // number -> text
    await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t.id, type: "text", origin }, alice));
    rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(rows.rows.find((r) => r.pageId === r1.pageId)!.values[t.id]).toBe("12");
    // text -> multi_select creates options from distinct values
    const t2 = await addProp(pageId, "T2", "text");
    await setVals(r2.pageId, { [t2.id]: "a, b" });
    await setVals(r3.pageId, { [t2.id]: "b, c" });
    const toMulti = await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t2.id, type: "multi_select", origin }, alice));
    expect(toMulti.property.options.options!.map((o) => o.name).sort()).toEqual(["a", "b", "c"]);
    expect(toMulti.cleared).toBe(0);
    const nameOf = (id: string) => toMulti.property.options.options!.find((o) => o.id === id)!.name;
    rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect((rows.rows.find((r) => r.pageId === r3.pageId)!.values[t2.id] as string[]).map(nameOf)).toEqual(["b", "c"]);
    // multi_select -> select keeps the first, select -> text joins names, keeps type info
    await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t2.id, type: "select", origin }, alice));
    await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t2.id, type: "text", origin }, alice));
    rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(rows.rows.find((r) => r.pageId === r3.pageId)!.values[t2.id]).toBe("b");
    // anything else clears: text -> checkbox
    const cleared = await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t2.id, type: "checkbox", origin }, alice));
    expect(cleared.cleared).toBe(2);
  });

  it("converts text to date on type change", async () => {
    const { pageId } = await newDb();
    const t = await addProp(pageId, "When", "text");
    const r1 = await addRow(pageId, "r1", { [t.id]: "2026-12-17" });
    const r2 = await addRow(pageId, "r2", { [t.id]: "2026-12-18T10:30:00Z" });
    const r3 = await addRow(pageId, "r3", { [t.id]: "25/12/2026" });
    const r4 = await addRow(pageId, "r4", { [t.id]: "Dec 19, 2026" });
    const r5 = await addRow(pageId, "r5", { [t.id]: "soon" });
    const res = await run(alice, (tx) => updateDatabaseProperty(tx, { propertyId: t.id, type: "date", origin }, alice));
    expect(res.cleared).toBe(1);
    const rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    const v = (id: string) => rows.rows.find((r) => r.pageId === id)!.values[t.id];
    expect(v(r1.pageId)).toEqual({ start: "2026-12-17" });
    expect(v(r2.pageId)).toEqual({ start: "2026-12-18" });
    expect(v(r3.pageId)).toEqual({ start: "2026-12-25" });
    expect(v(r4.pageId)).toEqual({ start: "2026-12-19" });
    expect(v(r5.pageId)).toBeUndefined();
  });

  it("deleting a property drops its values and removes it from shared configs", async () => {
    const { pageId, viewId } = await newDb();
    const status = byName(await props(pageId), "Status");
    const row = await addRow(pageId, "r", { [status.id]: status.options.options![0]!.id });
    await run(alice, (tx) =>
      updateDatabaseView(tx, { viewId, config: { ...DEFAULT_DATABASE_VIEW_CONFIG, visibleProperties: ["title", status.id], sorts: [{ propertyId: status.id, direction: "asc" }] }, origin }, alice),
    );
    await run(alice, (tx) => deleteDatabaseProperty(tx, { propertyId: status.id, origin }, alice));
    const detail = await run(alice, (tx) => getDatabase(tx, pageId, alice));
    expect(detail.views[0]!.config.sorts).toEqual([]);
    expect(detail.views[0]!.config.visibleProperties).not.toContain(status.id);
    const rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(rows.rows.find((r) => r.pageId === row.pageId)!.values).toEqual({});
  });
});

describe("rows, embeddings and the page tree", () => {
  const queueCount = async () => {
    const r = await fx.admin.execute(sql`select count(*)::int as n from embedding_index_queue where organization_id = ${orgId}`);
    return (r[0] as { n: number }).n;
  };

  it("creating rows and setting values enqueues no embedding jobs; a title edit does", async () => {
    const { pageId } = await newDb();
    const afterDb = await queueCount();
    expect(afterDb).toBe(1); // the database page itself, like any page
    const status = byName(await props(pageId), "Status");
    const rows: Awaited<ReturnType<typeof addRow>>[] = [];
    for (let i = 0; i < 5; i++) rows.push(await addRow(pageId, `row ${i}`, { [status.id]: status.options.options![0]!.id }));
    await setVals(rows[0]!.pageId, { [status.id]: status.options.options![1]!.id });
    expect(await queueCount()).toBe(afterDb);
    await run(alice, (tx) => updatePageMeta(tx, rows[0]!.pageId, { title: "renamed" }));
    expect(await queueCount()).toBe(afterDb + 1);
  });

  it("value changes bump the row's updatedAt", async () => {
    const { pageId } = await newDb();
    const status = byName(await props(pageId), "Status");
    const row = await addRow(pageId, "r");
    await new Promise((r) => setTimeout(r, 15));
    const after = await setVals(row.pageId, { [status.id]: status.options.options![0]!.id });
    expect(after.updatedAt.getTime()).toBeGreaterThan(row.updatedAt.getTime());
  });

  it("listPageTree excludes rows but includes the database", async () => {
    const { pageId } = await newDb();
    await addRow(pageId, "row");
    const tree = await run(alice, (tx) => listPageTree(tx, orgId));
    expect(tree.map((p) => p.id)).toContain(pageId);
    expect(tree.filter((p) => p.parentPageId === pageId)).toHaveLength(0);
  });

  it("moveDatabaseRow reorders; rank order shows without a sort", async () => {
    const { pageId } = await newDb();
    const a = await addRow(pageId, "A");
    const b = await addRow(pageId, "B");
    const c = await addRow(pageId, "C");
    await run(alice, (tx) => moveDatabaseRow(tx, { rowPageId: c.pageId, beforeId: a.pageId, origin }, alice));
    await run(alice, (tx) => moveDatabaseRow(tx, { rowPageId: a.pageId, afterId: b.pageId, origin }, alice));
    const rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(rows.rows.map((r) => r.title)).toEqual(["C", "B", "A"]);
    const placed = await run(alice, (tx) => createDatabaseRow(tx, { databasePageId: pageId, title: "D", afterRowId: c.pageId, origin }, alice));
    const rows2 = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(rows2.rows.map((r) => r.title)).toEqual(["C", "D", "B", "A"]);
    expect(placed.title).toBe("D");
  });

  it("move rules: nothing into a database, a row out loses values, a row to another database is refused", async () => {
    const { pageId: db1 } = await newDb("DB1");
    const { pageId: db2 } = await newDb("DB2");
    const status = byName(await props(db1), "Status");
    const row = await addRow(db1, "row", { [status.id]: status.options.options![0]!.id });
    const doc = await run(alice, (tx) => createPage(tx, { organizationId: orgId, teamId: fx.teamA, title: "doc", actorUserId: ids.alice }));

    await expect(run(alice, (tx) => movePage(tx, doc.id, { parentPageId: db1 }))).rejects.toThrow("Use the database's New button to add rows.");
    await expect(run(alice, (tx) => movePage(tx, row.pageId, { parentPageId: db2 }))).rejects.toThrow("different database");
    await expect(run(alice, (tx) => movePage(tx, db2, { parentPageId: db1 }))).rejects.toBeInstanceOf(UserFacingError);
    // converting a doc to a database (or back) through the metadata path is refused too
    await expect(run(alice, (tx) => updatePageMeta(tx, doc.id, { type: "database" }))).rejects.toBeInstanceOf(UserFacingError);
    await expect(run(alice, (tx) => updatePageMeta(tx, db1, { type: "doc" }))).rejects.toBeInstanceOf(UserFacingError);

    await run(alice, (tx) => movePage(tx, row.pageId, { parentPageId: null }));
    const left = await fx.admin.select().from(schema.pagePropertyValue).where(eq(schema.pagePropertyValue.pageId, row.pageId));
    expect(left).toHaveLength(0);
    await expect(setVals(row.pageId, {})).rejects.toBeInstanceOf(InvalidInputError); // no longer a row
  });

  it("archive and restore keep a database and its rows together", async () => {
    const { pageId } = await newDb();
    const row = await addRow(pageId, "row");
    await run(alice, (tx) => archivePage(tx, pageId));
    const [archivedRow] = await fx.admin.select().from(schema.page).where(eq(schema.page.id, row.pageId));
    expect(archivedRow!.archivedAt).not.toBeNull();
    expect((await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice))).total).toBe(0);
    await run(alice, (tx) => restorePage(tx, pageId));
    const after = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(after.rows.map((r) => r.pageId)).toEqual([row.pageId]);
  });

  it("row property lines render names, people and dates", async () => {
    const { pageId } = await newDb();
    const ps = await props(pageId);
    const status = byName(ps, "Status");
    const date = byName(ps, "Date");
    const person = await addProp(pageId, "Owner", "person");
    const row = await addRow(pageId, "r", { [status.id]: status.options.options![2]!.id, [date.id]: { start: "2026-01-02" }, [person.id]: [ids.bob] });
    const lines = await run(alice, (tx) => getRowPropertyLines(tx, row.pageId));
    expect(lines).toEqual(["Status: Done", "Date: 2026-01-02", "Owner: Bob"]);
    expect(await run(alice, (tx) => getRowPropertyLines(tx, pageId))).toEqual([]);
  });
});

describe("duplicate", () => {
  it("copies schema, views (remapped) and row values and keeps the database type", async () => {
    const { pageId, viewId } = await newDb("Source");
    const ps = await props(pageId);
    const status = byName(ps, "Status");
    const date = byName(ps, "Date");
    const optDone = status.options.options![2]!.id;
    const row = await addRow(pageId, "r1", { [status.id]: optDone, [date.id]: { start: "2026-05-05" } });
    await addRow(pageId, "r2");
    await run(alice, (tx) =>
      updateDatabaseView(
        tx,
        {
          viewId,
          config: {
            filter: { kind: "group", op: "and", children: [{ kind: "condition", propertyId: status.id, operator: "is", value: optDone }] },
            sorts: [{ propertyId: date.id, direction: "desc" }],
            visibleProperties: ["title", date.id, status.id],
            columnWidths: { [date.id]: 200 },
          },
          origin,
        },
        alice,
      ),
    );
    await run(alice, (tx) => setPersonalViewConfig(tx, { viewId, config: { ...DEFAULT_DATABASE_VIEW_CONFIG, sorts: [{ propertyId: "title", direction: "asc" }] } }, alice));

    const copy = await run(alice, (tx) => duplicatePageTree(tx, pageId, alice, { titleSuffix: " (copy)" }));
    expect(copy.page.type).toBe("database");
    expect(copy.copiedCount).toBe(3);
    const detail = await run(alice, (tx) => getDatabase(tx, copy.page.id, alice));
    expect(detail.properties.map((p) => p.name)).toEqual(["Status", "Date"]);
    const newStatus = byName(detail.properties, "Status");
    const newDate = byName(detail.properties, "Date");
    expect(newStatus.id).not.toBe(status.id);
    expect(newStatus.options.options!.map((o) => o.name)).toEqual(["Not started", "In progress", "Done"]);
    expect(detail.views).toHaveLength(1);
    expect(detail.views[0]!.config.sorts).toEqual([{ propertyId: newDate.id, direction: "desc" }]);
    expect(detail.views[0]!.config.visibleProperties).toEqual(["title", newDate.id, newStatus.id]);
    expect(detail.views[0]!.config.columnWidths).toEqual({ [newDate.id]: 200 });
    expect(JSON.stringify(detail.views[0]!.config.filter)).toContain(newStatus.id);
    expect(detail.views[0]!.personalConfig).toBeNull(); // personal configs are not copied
    const rows = await run(alice, (tx) => queryDatabase(tx, { databasePageId: copy.page.id, config: { ...DEFAULT_DATABASE_VIEW_CONFIG }, ...q }, alice));
    expect(rows.rows.map((r) => r.title).sort()).toEqual(["r1", "r2"]);
    const r1 = rows.rows.find((r) => r.title === "r1")!;
    expect(r1.pageId).not.toBe(row.pageId);
    expect(r1.values[newStatus.id]).toBe(optDone);
    expect(r1.values[newDate.id]).toEqual({ start: "2026-05-05" });
    // the original is untouched
    const orig = await run(alice, (tx) => queryDatabase(tx, { databasePageId: pageId, ...q }, alice));
    expect(orig.total).toBe(2);
  });
});

describe("views: shared vs personal", () => {
  const sortTitle: DatabaseViewConfig = { ...DEFAULT_DATABASE_VIEW_CONFIG, sorts: [{ propertyId: "title", direction: "desc" }] };

  it("a viewer can set a personal config but not a shared one; query precedence is explicit > personal > shared", async () => {
    const { pageId, viewId } = await newDb();
    await addRow(pageId, "A");
    await addRow(pageId, "B");
    await run(alice, async (tx) => {
      await setPagePermission(tx, pageId, { type: "user", id: ids.alice }, "full");
      await setPagePermission(tx, pageId, { type: "user", id: ids.bob }, "view");
    });
    await expect(run(bob, (tx) => updateDatabaseView(tx, { viewId, name: "x", origin }, bob))).rejects.toBeInstanceOf(NotFoundError);
    await run(bob, (tx) => setPersonalViewConfig(tx, { viewId, config: sortTitle }, bob));

    const bobView = await run(bob, (tx) => getDatabase(tx, pageId, bob));
    expect(bobView.views[0]!.personalConfig?.sorts).toEqual(sortTitle.sorts);
    const aliceView = await run(alice, (tx) => getDatabase(tx, pageId, alice));
    expect(aliceView.views[0]!.personalConfig).toBeNull(); // personal configs are private
    expect(aliceView.views[0]!.config.sorts).toEqual([]);

    const titles = async (ctx: typeof bob, extra: Partial<Parameters<typeof queryDatabase>[1]> = {}) =>
      (await run(ctx, (tx) => queryDatabase(tx, { databasePageId: pageId, viewId, ...q, ...extra }, ctx))).rows.map((r) => r.title);
    expect(await titles(bob)).toEqual(["B", "A"]);
    expect(await titles(alice)).toEqual(["A", "B"]);
    expect(await titles(bob, { config: DEFAULT_DATABASE_VIEW_CONFIG })).toEqual(["A", "B"]);

    await run(bob, (tx) => clearPersonalViewConfig(tx, { viewId }, bob));
    expect(await titles(bob)).toEqual(["A", "B"]);
  });

  it("a personal config equal to the shared one is stored as no override", async () => {
    const { pageId, viewId } = await newDb();
    await run(alice, (tx) => setPersonalViewConfig(tx, { viewId, config: sortTitle }, alice));
    expect(await fx.admin.select().from(schema.databaseViewPersonal).where(eq(schema.databaseViewPersonal.viewId, viewId))).toHaveLength(1);
    const shared = (await run(alice, (tx) => getDatabase(tx, pageId, alice))).views[0]!.config;
    await run(alice, (tx) => setPersonalViewConfig(tx, { viewId, config: shared }, alice));
    expect(await fx.admin.select().from(schema.databaseViewPersonal).where(eq(schema.databaseViewPersonal.viewId, viewId))).toHaveLength(0);
  });

  it("save for everyone applies the personal config to the view and clears it", async () => {
    const { pageId, viewId } = await newDb();
    await run(alice, (tx) => setPersonalViewConfig(tx, { viewId, config: sortTitle }, alice));
    await run(bob, (tx) => setPersonalViewConfig(tx, { viewId, config: { ...sortTitle, sorts: [{ propertyId: "title", direction: "asc" }] } }, bob));
    await run(alice, (tx) => saveViewForEveryone(tx, { viewId, origin }, alice));
    const aliceView = await run(alice, (tx) => getDatabase(tx, pageId, alice));
    expect(aliceView.views[0]!.config.sorts).toEqual(sortTitle.sorts);
    expect(aliceView.views[0]!.personalConfig).toBeNull();
    const bobView = await run(bob, (tx) => getDatabase(tx, pageId, bob));
    expect(bobView.views[0]!.config.sorts).toEqual(sortTitle.sorts);
    expect(bobView.views[0]!.personalConfig?.sorts).toEqual([{ propertyId: "title", direction: "asc" }]); // bob's own survives
    await expect(run(alice, (tx) => saveViewForEveryone(tx, { viewId, origin }, alice))).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("a personal config that mentions a deleted property degrades gracefully", async () => {
    const { pageId, viewId } = await newDb();
    const status = byName(await props(pageId), "Status");
    await run(bob, (tx) => setPersonalViewConfig(tx, { viewId, config: { ...DEFAULT_DATABASE_VIEW_CONFIG, sorts: [{ propertyId: status.id, direction: "asc" }] } }, bob));
    await run(alice, (tx) => deleteDatabaseProperty(tx, { propertyId: status.id, origin }, alice));
    const view = await run(bob, (tx) => getDatabase(tx, pageId, bob));
    expect(view.views[0]!.personalConfig?.sorts).toEqual([]);
    const res = await run(bob, (tx) => queryDatabase(tx, { databasePageId: pageId, viewId, ...q }, bob));
    expect(res.config.sorts).toEqual([]);
  });

  it("numbers a colliding view name", async () => {
    const { pageId } = await newDb();
    const a = await run(alice, (tx) => createDatabaseView(tx, { databasePageId: pageId, name: "table", origin }, alice));
    const b = await run(alice, (tx) => createDatabaseView(tx, { databasePageId: pageId, name: "Table", origin }, alice));
    const c = await run(alice, (tx) => createDatabaseView(tx, { databasePageId: pageId, name: "Board", layout: "board", origin }, alice));
    const d = await run(alice, (tx) => createDatabaseView(tx, { databasePageId: pageId, name: "Board", layout: "board", origin }, alice));
    expect([a.name, b.name, c.name, d.name]).toEqual(["table 2", "Table 3", "Board", "Board 2"]);
  });

  it("creates, copies, reorders and deletes views, keeping at least one", async () => {
    const { pageId, viewId } = await newDb();
    const board = await run(alice, (tx) => createDatabaseView(tx, { databasePageId: pageId, name: "Board", layout: "board", origin }, alice));
    expect(board.layout).toBe("board");
    const status = byName(await props(pageId), "Status");
    expect(board.config.groupByPropertyId).toBe(status.id);
    const copy = await run(alice, (tx) => createDatabaseView(tx, { databasePageId: pageId, name: "Copy", copyFromViewId: board.id, origin }, alice));
    expect(copy.config.groupByPropertyId).toBe(status.id);
    await run(alice, (tx) => reorderDatabaseView(tx, { viewId: copy.id, beforeId: viewId, origin }, alice));
    expect((await run(alice, (tx) => getDatabase(tx, pageId, alice))).views.map((v) => v.name)).toEqual(["Copy", "Table", "Board"]);
    await run(alice, (tx) => deleteDatabaseView(tx, { viewId: copy.id, origin }, alice));
    await run(alice, (tx) => deleteDatabaseView(tx, { viewId: board.id, origin }, alice));
    await expect(run(alice, (tx) => deleteDatabaseView(tx, { viewId, origin }, alice))).rejects.toBeInstanceOf(UserFacingError);
  });
});

describe("getDatabaseRow", () => {
  it("returns one row with its schema and people, and rejects non-rows", async () => {
    const { pageId } = await newDb();
    const ps = await props(pageId);
    const person = await addProp(pageId, "Owner", "person");
    const row = await addRow(pageId, "Row 1", { [person.id]: [ids.bob] });
    const got = await run(alice, (tx) => getDatabaseRow(tx, row.pageId, alice));
    expect(got.databasePageId).toBe(pageId);
    expect(got.row.title).toBe("Row 1");
    expect(got.row.values[person.id]).toEqual([ids.bob]);
    expect(got.properties.map((p) => p.name)).toEqual([...ps.map((p) => p.name), "Owner"]);
    expect(got.people.map((p) => p.id).sort()).toEqual([ids.alice, ids.bob].sort());
    // the database page itself, and a missing id, are not rows
    await expect(run(alice, (tx) => getDatabaseRow(tx, pageId, alice))).rejects.toBeInstanceOf(NotFoundError);
    await expect(run(alice, (tx) => getDatabaseRow(tx, "nope", alice))).rejects.toBeInstanceOf(NotFoundError);
    // someone outside the team can't see it
    await expect(run(dave, (tx) => getDatabaseRow(tx, row.pageId, dave))).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("addSelectOption", () => {
  it("appends atomically, dedupes by name, and keeps concurrent additions", async () => {
    const { pageId } = await newDb();
    const status = byName(await props(pageId), "Status");
    const before = status.options.options!.length;
    const [a, b] = await Promise.all([
      run(alice, (tx) => addSelectOption(tx, { propertyId: status.id, name: "Blocked", color: "red", origin }, alice)),
      run(bob, (tx) => addSelectOption(tx, { propertyId: status.id, name: "Review", origin }, bob)),
    ]);
    expect(a).toMatchObject({ name: "Blocked", color: "red" });
    expect(b.name).toBe("Review");
    const after = byName(await props(pageId), "Status").options.options!;
    expect(after).toHaveLength(before + 2);
    const dup = await run(alice, (tx) => addSelectOption(tx, { propertyId: status.id, name: "  blocked ", origin }, alice));
    expect(dup.id).toBe(a.id);
    expect(byName(await props(pageId), "Status").options.options).toHaveLength(before + 2);
    // a text property has no options; a reader without edit can't add
    const text = await addProp(pageId, "Notes", "text");
    await expect(run(alice, (tx) => addSelectOption(tx, { propertyId: text.id, name: "x", origin }, alice))).rejects.toBeInstanceOf(InvalidInputError);
    await expect(run(dave, (tx) => addSelectOption(tx, { propertyId: status.id, name: "x", origin }, dave))).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("listAccessibleDatabases", () => {
  it("lists databases from every visible space, filtered by access and search", async () => {
    const team = await newDb("Team tasks");
    const ws = await run(alice, (tx) => createDatabase(tx, { organizationId: orgId, actorUserId: ids.alice, title: "Workspace wiki", origin }));
    const priv = await run(alice, (tx) => createDatabase(tx, { organizationId: orgId, actorUserId: ids.alice, title: "My private", privateOwnerId: ids.alice, origin }));
    const all = await run(alice, (tx) => listAccessibleDatabases(tx, alice));
    expect(all.map((d) => d.id).sort()).toEqual([team.pageId, ws.pageId, priv.pageId].sort());
    expect(all.find((d) => d.id === team.pageId)!.space).toEqual({ kind: "team", name: "Team A" });
    expect(all.find((d) => d.id === ws.pageId)!.space.kind).toBe("workspace");
    expect(all.find((d) => d.id === priv.pageId)!.space.kind).toBe("private");
    expect((await run(alice, (tx) => listAccessibleDatabases(tx, alice, { search: "wiki" }))).map((d) => d.id)).toEqual([ws.pageId]);
    expect(await run(alice, (tx) => listAccessibleDatabases(tx, alice, { limit: 1 }))).toHaveLength(1);
    // dave (team B) sees the workspace database only
    expect((await run(dave, (tx) => listAccessibleDatabases(tx, dave))).map((d) => d.id)).toEqual([ws.pageId]);
    // archived ones drop out
    await run(alice, (tx) => archivePage(tx, ws.pageId));
    expect((await run(alice, (tx) => listAccessibleDatabases(tx, alice, { search: "wiki" })))).toEqual([]);
  });
});

describe("new properties and personal views", () => {
  const hideStatus = (cfg: DatabaseViewConfig, statusId: string): DatabaseViewConfig => ({ ...cfg, visibleProperties: cfg.visibleProperties.filter((x) => x !== statusId) });

  it("appends a new property to the caller's own personal configs", async () => {
    const { pageId, viewId } = await newDb();
    const status = byName(await props(pageId), "Status");
    const shared = (await run(alice, (tx) => getDatabase(tx, pageId, alice))).views[0]!.config;
    await run(alice, (tx) => setPersonalViewConfig(tx, { viewId, config: hideStatus(shared, status.id) }, alice));
    const extra = await addProp(pageId, "Effort", "number");
    const mine = (await run(alice, (tx) => getDatabase(tx, pageId, alice))).views[0]!;
    expect(mine.personalConfig!.visibleProperties).toContain(extra.id);
    expect(mine.personalConfig!.visibleProperties).not.toContain(status.id);
  });

  it("shows properties created after another user's override was saved, but keeps what they hid", async () => {
    const { pageId, viewId } = await newDb();
    const status = byName(await props(pageId), "Status");
    const shared = (await run(alice, (tx) => getDatabase(tx, pageId, alice))).views[0]!.config;
    await run(bob, (tx) => setPersonalViewConfig(tx, { viewId, config: hideStatus(shared, status.id) }, bob));
    await new Promise((r) => setTimeout(r, 20));
    const extra = await addProp(pageId, "Effort", "number");
    const bobCfg = (await run(bob, (tx) => getDatabase(tx, pageId, bob))).views[0]!.personalConfig!;
    expect(bobCfg.visibleProperties).toContain(extra.id);
    expect(bobCfg.visibleProperties).not.toContain(status.id);
    expect(bobCfg.visibleProperties.at(-1)).toBe(extra.id);
  });
});
