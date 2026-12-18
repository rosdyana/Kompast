import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema, eq } from "@kompast/db";
import { databaseFixture } from "./database-fixture";
import { withAuthorizedTenant } from "../permissions";
import { setPagePermission } from "../page-permission";
import { InvalidInputError } from "../errors";
import { addDatabaseProperty, createDatabase, createDatabaseRow, getDatabase, type DatabaseProperty } from "../database";
import { queryDatabase } from "../database-query";
import { DEFAULT_DATABASE_VIEW_CONFIG, type DatabaseViewConfig, type FilterGroup, type FilterCondition, type FilterOperator, type FilterValue } from "../database-view-config";

const fx = databaseFixture("dbquery");
const { orgId, ids, ctxOf } = fx;
const alice = ctxOf(ids.alice);
const bob = ctxOf(ids.bob);
const origin = "user" as const;

let dbId = "";
let P: Record<string, DatabaseProperty> = {};
let opt: Record<string, string> = {};
let rowId: Record<string, string> = {};

const cond = (propertyId: string, operator: FilterOperator, value?: FilterValue): FilterCondition => ({ kind: "condition", propertyId, operator, ...(value !== undefined ? { value } : {}) });
const group = (op: "and" | "or", ...children: FilterGroup["children"]): FilterGroup => ({ kind: "group", op, children });
const cfg = (filter: FilterGroup | null, sorts: DatabaseViewConfig["sorts"] = []): DatabaseViewConfig => ({ ...DEFAULT_DATABASE_VIEW_CONFIG, filter: filter ?? group("and"), sorts });

async function titles(config: DatabaseViewConfig, extra: Partial<Parameters<typeof queryDatabase>[1]> = {}, ctx = alice) {
  const res = await withAuthorizedTenant(ctx, (tx) => queryDatabase(tx, { databasePageId: dbId, config, today: "2026-12-18", timeZone: "UTC", ...extra }, ctx));
  return res.rows.map((r) => r.title);
}
const f = (...c: FilterCondition[]) => titles(cfg(group("and", ...c)));

beforeAll(async () => {
  await fx.setup();
  const run = <T>(fn: Parameters<typeof withAuthorizedTenant<T>>[1]) => withAuthorizedTenant(alice, fn);
  const { pageId } = await run((tx) => createDatabase(tx, { organizationId: orgId, actorUserId: ids.alice, title: "Q", teamId: fx.teamA, origin }));
  dbId = pageId;
  const add = (name: string, type: DatabaseProperty["type"], options?: Parameters<typeof addDatabaseProperty>[1]["options"]) =>
    run((tx) => addDatabaseProperty(tx, { databasePageId: dbId, name, type, options, origin }, alice));
  const detail = await run((tx) => getDatabase(tx, dbId, alice));
  P = Object.fromEntries(detail.properties.map((p) => [p.name, p]));
  P.Notes = await add("Notes", "text");
  P.Score = await add("Score", "number");
  P.Tags = await add("Tags", "multi_select", { options: [{ name: "b-tag" }, { name: "a-tag" }, { name: "c-tag" }] });
  P.When = await add("When", "date", { includeTime: true });
  P.Owner = await add("Owner", "person");
  P.Flag = await add("Flag", "checkbox");
  P.Link = await add("Link", "url");
  for (const o of P.Status!.options.options!) opt[o.name] = o.id;
  for (const o of P.Tags!.options.options!) opt[o.name] = o.id;
  const row = async (title: string, values: Record<string, unknown>) => {
    const r = await run((tx) => createDatabaseRow(tx, { databasePageId: dbId, title, values: values as never, origin }, alice));
    rowId[title] = r.pageId;
  };
  await row("Alpha", { [P.Notes!.id]: "hello world", [P.Score!.id]: 1, [P.Status!.id]: opt["Not started"], [P.Tags!.id]: [opt["a-tag"]], [P.Date!.id]: { start: "2026-12-18" }, [P.When!.id]: { start: "2026-12-18T23:30:00Z" }, [P.Owner!.id]: [ids.alice], [P.Flag!.id]: true, [P.Link!.id]: "https://x.com" });
  await row("beta", { [P.Notes!.id]: "Hello there", [P.Score!.id]: 5, [P.Status!.id]: opt["In progress"], [P.Tags!.id]: [opt["a-tag"], opt["b-tag"]], [P.Date!.id]: { start: "2026-12-20" }, [P.Owner!.id]: [ids.bob] });
  await row("Gamma", { [P.Notes!.id]: "100%_sure", [P.Score!.id]: 10, [P.Status!.id]: opt["Done"], [P.Tags!.id]: [opt["c-tag"]], [P.Date!.id]: { start: "2026-12-10", end: "2026-12-12" } });
  await row("delta", {});
  await row("Epsilon", { [P.Notes!.id]: "", [P.Score!.id]: 5, [P.Status!.id]: opt["In progress"], [P.Date!.id]: { start: "2026-11-30" }, [P.Owner!.id]: [ids.alice, ids.bob], [P.Flag!.id]: true });
  await row("zeta", { [P.Status!.id]: opt["Not started"], [P.Date!.id]: { start: "2027-01-05" } });
});

afterAll(async () => {
  await fx.cleanup();
  await fx.close();
});

describe("filter operators by type", () => {
  it("title / text / url", async () => {
    expect(await f(cond("title", "contains", "ta"))).toEqual(["beta", "delta", "zeta"]);
    expect(await f(cond("title", "does_not_contain", "ta"))).toEqual(["Alpha", "Gamma", "Epsilon"]);
    expect(await f(cond("title", "equals", "ALPHA"))).toEqual(["Alpha"]);
    expect(await f(cond("title", "does_not_equal", "alpha"))).toHaveLength(5);
    expect(await f(cond("title", "starts_with", "e"))).toEqual(["Epsilon"]);
    expect(await f(cond("title", "ends_with", "A"))).toEqual(["Alpha", "beta", "Gamma", "delta", "zeta"]);
    expect(await f(cond(P.Notes!.id, "contains", "hello"))).toEqual(["Alpha", "beta"]);
    expect(await f(cond(P.Notes!.id, "does_not_contain", "hello"))).toEqual(["Gamma", "delta", "Epsilon", "zeta"]);
    expect(await f(cond(P.Notes!.id, "is_empty"))).toEqual(["delta", "Epsilon", "zeta"]);
    expect(await f(cond(P.Notes!.id, "is_not_empty"))).toEqual(["Alpha", "beta", "Gamma"]);
    // LIKE wildcards in the operand are literal
    expect(await f(cond(P.Notes!.id, "contains", "%_"))).toEqual(["Gamma"]);
    expect(await f(cond(P.Notes!.id, "contains", "%"))).toEqual(["Gamma"]);
    expect(await f(cond(P.Link!.id, "starts_with", "https://"))).toEqual(["Alpha"]);
    expect(await f(cond(P.Link!.id, "equals", "https://x.com"))).toEqual(["Alpha"]);
    expect(await f(cond("title", "is_empty"))).toEqual([]);
  });

  it("number", async () => {
    const n = P.Score!.id;
    expect(await f(cond(n, "eq", 5))).toEqual(["beta", "Epsilon"]);
    expect(await f(cond(n, "neq", 5))).toEqual(["Alpha", "Gamma", "delta", "zeta"]);
    expect(await f(cond(n, "gt", 5))).toEqual(["Gamma"]);
    expect(await f(cond(n, "gte", 5))).toEqual(["beta", "Gamma", "Epsilon"]);
    expect(await f(cond(n, "lt", 5))).toEqual(["Alpha"]);
    expect(await f(cond(n, "lte", 5))).toEqual(["Alpha", "beta", "Epsilon"]);
    expect(await f(cond(n, "is_empty"))).toEqual(["delta", "zeta"]);
    expect(await f(cond(n, "is_not_empty"))).toHaveLength(4);
  });

  it("select and multi_select", async () => {
    const s = P.Status!.id;
    expect(await f(cond(s, "is", opt["In progress"]!))).toEqual(["beta", "Epsilon"]);
    expect(await f(cond(s, "is_not", opt["In progress"]!))).toEqual(["Alpha", "Gamma", "delta", "zeta"]);
    expect(await f(cond(s, "has_any", [opt["Done"]!, opt["Not started"]!]))).toEqual(["Alpha", "Gamma", "zeta"]);
    expect(await f(cond(s, "has_none", [opt["Done"]!, opt["Not started"]!]))).toEqual(["beta", "delta", "Epsilon"]);
    expect(await f(cond(s, "is_empty"))).toEqual(["delta"]);
    const t = P.Tags!.id;
    expect(await f(cond(t, "has_any", [opt["a-tag"]!]))).toEqual(["Alpha", "beta"]);
    expect(await f(cond(t, "has_any", [opt["b-tag"]!, opt["c-tag"]!]))).toEqual(["beta", "Gamma"]);
    expect(await f(cond(t, "has_none", [opt["a-tag"]!]))).toEqual(["Gamma", "delta", "Epsilon", "zeta"]);
    expect(await f(cond(t, "is_empty"))).toEqual(["delta", "Epsilon", "zeta"]);
    expect(await f(cond(t, "is_not_empty"))).toEqual(["Alpha", "beta", "Gamma"]);
  });

  it("person and created_by, with the me placeholder", async () => {
    const o = P.Owner!.id;
    expect(await f(cond(o, "has_any", [ids.alice]))).toEqual(["Alpha", "Epsilon"]);
    expect(await f(cond(o, "has_any", ["me"]))).toEqual(["Alpha", "Epsilon"]);
    expect(await titles(cfg(group("and", cond(o, "has_any", ["me"]))), {}, bob)).toEqual(["beta", "Epsilon"]);
    expect(await f(cond(o, "has_none", [ids.alice]))).toEqual(["beta", "Gamma", "delta", "zeta"]);
    expect(await f(cond(o, "is_empty"))).toEqual(["Gamma", "delta", "zeta"]);
    expect(await f(cond("created_by", "has_any", ["me"]))).toHaveLength(6);
    expect(await titles(cfg(group("and", cond("created_by", "has_any", ["me"]))), {}, bob)).toEqual([]);
    expect(await titles(cfg(group("and", cond("created_by", "has_none", ["me"]))), {}, bob)).toHaveLength(6);
  });

  it("checkbox", async () => {
    expect(await f(cond(P.Flag!.id, "is_checked"))).toEqual(["Alpha", "Epsilon"]);
    expect(await f(cond(P.Flag!.id, "is_not_checked"))).toEqual(["beta", "Gamma", "delta", "zeta"]);
  });

  it("date: day operators, ranges, empties", async () => {
    const d = P.Date!.id;
    expect(await f(cond(d, "date_is", { date: "2026-12-18" }))).toEqual(["Alpha"]);
    expect(await f(cond(d, "date_is", { date: "2026-12-11" }))).toEqual(["Gamma"]); // inside a range
    expect(await f(cond(d, "date_before", { date: "2026-12-18" }))).toEqual(["Gamma", "Epsilon"]);
    expect(await f(cond(d, "date_after", { date: "2026-12-18" }))).toEqual(["beta", "zeta"]);
    expect(await f(cond(d, "date_on_or_before", { date: "2026-12-18" }))).toEqual(["Alpha", "Gamma", "Epsilon"]);
    expect(await f(cond(d, "date_on_or_after", { date: "2026-12-18" }))).toEqual(["Alpha", "beta", "zeta"]);
    expect(await f(cond(d, "date_between", { start: "2026-12-12", end: "2026-12-19" }))).toEqual(["Alpha", "Gamma"]);
    expect(await f(cond(d, "is_empty"))).toEqual(["delta"]);
    expect(await f(cond(d, "is_not_empty"))).toHaveLength(5);
  });

  it("date: relative values resolve from the caller's today (weeks start Monday)", async () => {
    const d = P.Date!.id; // today = 2026-12-18 (Friday)
    expect(await f(cond(d, "date_is", { relative: "today" }))).toEqual(["Alpha"]);
    expect(await f(cond(d, "date_is", { relative: "this_week" }))).toEqual(["Alpha", "beta"]); // 12-14..12-20
    expect(await f(cond(d, "date_is", { relative: "next_7_days" }))).toEqual(["Alpha", "beta"]);
    expect(await f(cond(d, "date_is", { relative: "last_week" }))).toEqual(["Gamma"]); // 12-07..12-13 overlaps Gamma's 12-10..12-12
    expect(await f(cond(d, "date_is", { relative: "this_month" }))).toEqual(["Alpha", "beta", "Gamma"]);
    expect(await f(cond(d, "date_is", { relative: "last_month" }))).toEqual(["Epsilon"]);
    expect(await f(cond(d, "date_is", { relative: "next_month" }))).toEqual(["zeta"]);
    expect(await f(cond(d, "date_is", { relative: "past_7_days" }))).toEqual(["Alpha", "Gamma"]); // 12-11..12-18
    expect(await titles(cfg(group("and", cond(d, "date_is", { relative: "today" }))), { today: "2026-12-20" })).toEqual(["beta"]);
  });

  it("date-only values compare as UTC days regardless of the caller's time zone", async () => {
    const d = P.Date!.id;
    for (const timeZone of ["UTC", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      expect(await titles(cfg(group("and", cond(d, "date_is", { date: "2026-12-18" }))), { timeZone })).toEqual(["Alpha"]);
    }
  });

  it("date with time compares in the caller's time zone; created/edited times too", async () => {
    const w = P.When!.id; // Alpha: 2026-12-18T23:30:00Z
    expect(await f(cond(w, "date_is", { date: "2026-12-18" }))).toEqual(["Alpha"]);
    expect(await titles(cfg(group("and", cond(w, "date_is", { date: "2026-12-19" }))), { timeZone: "Asia/Jakarta" })).toEqual(["Alpha"]); // 06:30 next day
    expect(await titles(cfg(group("and", cond(w, "date_is", { date: "2026-12-18" }))), { timeZone: "Asia/Jakarta" })).toEqual([]);
    expect(await f(cond(w, "is_empty"))).toHaveLength(5);
    expect(await f(cond("created_time", "date_on_or_after", { date: "2000-01-01" }))).toHaveLength(6);
    expect(await f(cond("last_edited_time", "date_before", { date: "2000-01-01" }))).toEqual([]);
    const now = new Date().toISOString().slice(0, 10);
    expect(await titles(cfg(group("and", cond("created_time", "date_is", { date: now }))), { today: now })).toHaveLength(6);
  });
});

describe("groups", () => {
  it("combines AND / OR with one nested level", async () => {
    const s = P.Status!.id;
    const n = P.Score!.id;
    expect(await titles(cfg(group("or", cond(s, "is", opt["Done"]!), cond(n, "eq", 1))))).toEqual(["Alpha", "Gamma"]);
    expect(await titles(cfg(group("and", cond(s, "is", opt["In progress"]!), cond(n, "eq", 5))))).toEqual(["beta", "Epsilon"]);
    // status = In progress AND (title contains "eps" OR owner includes bob-only rows)
    expect(await titles(cfg(group("and", cond(s, "is", opt["In progress"]!), group("or", cond("title", "contains", "eps"), cond("title", "equals", "beta")))))).toEqual(["beta", "Epsilon"]);
    expect(await titles(cfg(group("or", group("and", cond(s, "is", opt["Done"]!), cond(n, "eq", 10)), group("and", cond(s, "is", opt["Not started"]!), cond("title", "starts_with", "z")))))).toEqual(["Gamma", "zeta"]);
  });

  it("anything nested deeper than depth 2 is dropped by normalization", async () => {
    const deep = group("and", cond("title", "contains", "a"), group("or", cond("title", "contains", "zzz"), group("and", cond("title", "contains", "never")))); // innermost group dropped
    expect(await titles(cfg(deep))).toEqual([]); // and(contains "a", or(contains "zzz")): no title has "zzz"
    const res = await withAuthorizedTenant(alice, (tx) => queryDatabase(tx, { databasePageId: dbId, config: cfg(deep), today: "2026-12-18", timeZone: "UTC" }, alice));
    const nested = res.config.filter.children[1];
    expect(nested?.kind === "group" && nested.children).toHaveLength(1);
  });

  it("incomplete rules match everything; deleted or unknown properties are ignored", async () => {
    expect(await f(cond("title", "contains", ""))).toHaveLength(6);
    expect(await f(cond(P.Score!.id, "gt"))).toHaveLength(6);
    expect(await f(cond("does-not-exist", "is_empty"))).toHaveLength(6);
  });

  it("a value that looks like SQL is just a value", async () => {
    expect(await f(cond("title", "equals", "x'; drop table page; --"))).toEqual([]);
    expect(await f(cond("title", "contains", `"; select 1; --`))).toEqual([]);
    expect(await f(cond("title", "is_not_empty"))).toHaveLength(6);
  });
});

describe("sorting", () => {
  const s = (propertyId: string, direction: "asc" | "desc" = "asc") => ({ propertyId, direction });
  it("manual order is page.rank", async () => {
    expect(await titles(cfg(null))).toEqual(["Alpha", "beta", "Gamma", "delta", "Epsilon", "zeta"]);
  });
  it("empties last in both directions; rank breaks ties", async () => {
    expect(await titles(cfg(null, [s(P.Score!.id)]))).toEqual(["Alpha", "beta", "Epsilon", "Gamma", "delta", "zeta"]);
    expect(await titles(cfg(null, [s(P.Score!.id, "desc")]))).toEqual(["Gamma", "beta", "Epsilon", "Alpha", "delta", "zeta"]);
    expect(await titles(cfg(null, [s(P.Date!.id, "desc")]))).toEqual(["zeta", "beta", "Alpha", "Gamma", "Epsilon", "delta"]);
  });
  it("text and title sort case-insensitively", async () => {
    expect(await titles(cfg(null, [s("title")]))).toEqual(["Alpha", "beta", "delta", "Epsilon", "Gamma", "zeta"]);
    expect(await titles(cfg(null, [s(P.Notes!.id)]))).toEqual(["Gamma", "beta", "Alpha", "delta", "Epsilon", "zeta"]);
  });
  it("select sorts by option order, not name; multi_select by first option name; person by name", async () => {
    // option order: Not started, In progress, Done (names would give Done, In progress, Not started)
    expect(await titles(cfg(null, [s(P.Status!.id)]))).toEqual(["Alpha", "zeta", "beta", "Epsilon", "Gamma", "delta"]);
    expect(await titles(cfg(null, [s(P.Status!.id, "desc")]))).toEqual(["Gamma", "beta", "Epsilon", "Alpha", "zeta", "delta"]);
    // first tag per row: Alpha a-tag, beta a-tag, Gamma c-tag; empties last
    expect(await titles(cfg(null, [s(P.Tags!.id)]))).toEqual(["Alpha", "beta", "Gamma", "delta", "Epsilon", "zeta"]);
    // first person: Alpha alice, beta bob, Epsilon alice
    expect(await titles(cfg(null, [s(P.Owner!.id)]))).toEqual(["Alpha", "Epsilon", "beta", "Gamma", "delta", "zeta"]);
    expect(await titles(cfg(null, [s(P.Owner!.id, "desc")]))).toEqual(["beta", "Alpha", "Epsilon", "Gamma", "delta", "zeta"]);
  });
  it("checkbox false before true; multi-level and virtual sorts", async () => {
    expect(await titles(cfg(null, [s(P.Flag!.id)]))).toEqual(["beta", "Gamma", "delta", "zeta", "Alpha", "Epsilon"]);
    expect(await titles(cfg(null, [s(P.Status!.id), s(P.Score!.id, "desc")]))).toEqual(["Alpha", "zeta", "beta", "Epsilon", "Gamma", "delta"]);
    expect(await titles(cfg(null, [s("created_time", "desc")]))).toEqual(["zeta", "Epsilon", "delta", "Gamma", "beta", "Alpha"]);
    expect(await titles(cfg(null, [s("created_by")]))).toEqual(["Alpha", "beta", "Gamma", "delta", "Epsilon", "zeta"]);
  });
});

describe("paging, search, access", () => {
  it("limit / offset / total / hasMore and search", async () => {
    const page = (offset: number) => withAuthorizedTenant(alice, (tx) => queryDatabase(tx, { databasePageId: dbId, limit: 4, offset, today: "2026-12-18", timeZone: "UTC" }, alice));
    const p1 = await page(0);
    expect(p1.rows).toHaveLength(4);
    expect(p1.total).toBe(6);
    expect(p1.hasMore).toBe(true);
    const p2 = await page(4);
    expect(p2.rows.map((r) => r.title)).toEqual(["Epsilon", "zeta"]);
    expect(p2.hasMore).toBe(false);
    const past = await page(40);
    expect(past.rows).toEqual([]);
    expect(past.total).toBe(6);
    expect(await titles(cfg(null), { search: "ALP" })).toEqual(["Alpha"]);
    expect(await titles(cfg(null), { search: "%" })).toEqual([]);
  });

  it("returns values, people names and the applied config; rejects bad today / time zone", async () => {
    const res = await withAuthorizedTenant(alice, (tx) => queryDatabase(tx, { databasePageId: dbId, search: "alpha", today: "2026-12-18", timeZone: "UTC" }, alice));
    expect(res.rows[0]!.values[P.Owner!.id]).toEqual([ids.alice]);
    expect(res.rows[0]!.values[P.Flag!.id]).toBe(true);
    expect(res.people.map((p) => p.name)).toContain("Alice");
    const bad = (today: string, timeZone: string) => withAuthorizedTenant(alice, (tx) => queryDatabase(tx, { databasePageId: dbId, today, timeZone }, alice));
    await expect(bad("12/18/2026", "UTC")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(bad("2026-12-18", "Mars/Olympus")).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("excludes archived rows and rows the caller can't open (page_permission on the row)", async () => {
    const row = rowId.delta!;
    await withAuthorizedTenant(alice, async (tx) => {
      await setPagePermission(tx, row, { type: "user", id: ids.alice }, "full");
    });
    expect(await titles(cfg(null), {}, bob)).not.toContain("delta");
    expect(await titles(cfg(null), {}, alice)).toContain("delta");
    await fx.admin.delete(schema.pagePermission).where(eq(schema.pagePermission.pageId, row));
    expect(await titles(cfg(null), {}, bob)).toContain("delta");
    await fx.admin.update(schema.page).set({ archivedAt: new Date() }).where(eq(schema.page.id, row));
    expect(await titles(cfg(null))).not.toContain("delta");
    await fx.admin.update(schema.page).set({ archivedAt: null }).where(eq(schema.page.id, row));
  });
});
