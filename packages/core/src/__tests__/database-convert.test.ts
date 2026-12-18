import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "@kompast/db";
import { databaseFixture } from "./database-fixture";
import { withAuthorizedTenant } from "../permissions";
import { createPage } from "../page";
import { InvalidInputError } from "../errors";
import { getDatabase } from "../database";
import { queryDatabase } from "../database-query";
import { convertTableToDatabase, inferColumnType, parseCheckboxCell, parseDateCell, parseNumberCell, detectSlashOrder, isPercentColumn } from "../database-convert";

const fx = databaseFixture("dbconv");
const { orgId, ids, ctxOf } = fx;
const alice = ctxOf(ids.alice);
const dave = ctxOf(ids.dave);
const origin = "user" as const;
beforeEach(() => fx.setup());
afterAll(async () => {
  await fx.cleanup();
  await fx.close();
});

describe("cell parsing and inference", () => {
  it("parses numbers, dates and checkboxes", () => {
    expect(parseNumberCell("1,234.5")).toBe(1234.5);
    expect(parseNumberCell("12%")).toBe(12);
    expect(parseNumberCell("-3")).toBe(-3);
    expect(parseNumberCell("1,23")).toBeNull();
    expect(parseNumberCell("abc")).toBeNull();
    expect(parseDateCell("2026-12-17")).toBe("2026-12-17");
    expect(parseDateCell("17/12/2026")).toBe("2026-12-17");
    expect(parseDateCell("Dec 17, 2026")).toBe("2026-12-17");
    expect(parseDateCell("17 December 2026")).toBe("2026-12-17");
    expect(parseDateCell("31/02/2026")).toBeNull();
    expect(parseCheckboxCell("✓")).toBe(true);
    expect(parseCheckboxCell("No")).toBe(false);
    expect(parseCheckboxCell("maybe")).toBeNull();
    for (const t of ["Y", "y", "ya", "Ya", "✔"]) expect(parseCheckboxCell(t)).toBe(true);
    for (const f of ["N", "n", "tidak", "Tidak", "✘"]) expect(parseCheckboxCell(f)).toBe(false);
  });
  it("detects slash date order per column", () => {
    expect(detectSlashOrder(["01/02/2026", "03/04/2026"])).toBe("dmy"); // ambiguous -> day first
    expect(detectSlashOrder(["01/02/2026", "25/04/2026"])).toBe("dmy");
    expect(detectSlashOrder(["01/02/2026", "04/25/2026"])).toBe("mdy");
    expect(parseDateCell("04/25/2026", "mdy")).toBe("2026-04-25");
    expect(parseDateCell("04/05/2026")).toBe("2026-05-04");
    expect(parseDateCell("04/05/2026", "mdy")).toBe("2026-04-05");
    expect(parseDateCell("2026-12-17T10:30:00Z")).toBe("2026-12-17");
    expect(parseDateCell("2026-12-17 10:30")).toBe("2026-12-17");
    expect(inferColumnType(["04/25/2026", "01/02/2026"])).toBe("date");
    expect(inferColumnType(["25/04/2026", "04/25/2026"])).toBe("text"); // contradictory
    expect(inferColumnType(["y", "n", "", "ya", "tidak"])).toBe("checkbox");
  });
  it("recognises percent columns", () => {
    expect(isPercentColumn(["12%", "", "5.5%"])).toBe(true);
    expect(isPercentColumn(["12%", "5"])).toBe(false);
    expect(isPercentColumn([""])).toBe(false);
  });
  it("infers a type per column", () => {
    expect(inferColumnType(["1", "2,000", "", "3%"])).toBe("number");
    expect(inferColumnType(["2026-01-01", "01/02/2026"])).toBe("date");
    expect(inferColumnType(["yes", "no", "", "x"])).toBe("checkbox");
    expect(inferColumnType(["https://a.com", "http://b.org"])).toBe("url");
    expect(inferColumnType(["a", "b", "a", "b", "a"])).toBe("select");
    expect(inferColumnType(["a", "b", "c", "d"])).toBe("text"); // each value once: not select
    expect(inferColumnType(Array.from({ length: 30 }, (_, i) => `v${i % 13}`))).toBe("text"); // 13 distinct
    expect(inferColumnType(["", " "])).toBe("text");
  });
});

describe("convertTableToDatabase", () => {
  it("builds a typed database from a table", async () => {
    const page = await withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, teamId: fx.teamA, title: "Doc", actorUserId: ids.alice }));
    const res = await withAuthorizedTenant(alice, (tx) =>
      convertTableToDatabase(
        tx,
        {
          pageId: page.id,
          origin,
          rows: [
            ["Task", "Owner", "", "Owner", "Cost", "Due", "Done", "Site"],
            ["One", "ann", "p", "q", "1,000", "2026-01-05", "yes", "https://a.com"],
            ["Two", "bob", "p", "r", "50", "Jan 6, 2026", "no", "http://b.com"],
            ["Three", "ann", "p", "s", "", "07/01/2026", "", ""],
            ["Four", "bob", "p", "t", "7%", "", "✓", "https://c.com"],
            ["", "", "", "", "", "", "", ""],
          ],
        },
        alice,
      ),
    );
    expect(res.rowCount).toBe(4);
    expect(res.propertyTypes).toEqual({ Owner: "select", "Column 3": "select", "Owner 2": "text", Cost: "number", Due: "date", Done: "checkbox", Site: "url" });
    const detail = await withAuthorizedTenant(alice, (tx) => getDatabase(tx, res.databasePageId, alice));
    expect(detail.page.parentPageId).toBe(page.id);
    expect(detail.page.title).toBe("Table");
    expect(detail.views).toHaveLength(1);
    expect(detail.views[0]!.config.visibleProperties).toEqual(["title", ...detail.properties.map((p) => p.id)]);
    const owner = detail.properties.find((p) => p.name === "Owner")!;
    expect(owner.options.options!.map((o) => o.name)).toEqual(["ann", "bob"]);
    const q = await withAuthorizedTenant(alice, (tx) => queryDatabase(tx, { databasePageId: res.databasePageId, viewId: res.viewId, today: "2026-12-18", timeZone: "UTC" }, alice));
    expect(q.rows.map((r) => r.title)).toEqual(["One", "Two", "Three", "Four"]);
    const byName = (n: string) => detail.properties.find((p) => p.name === n)!.id;
    expect(q.rows[0]!.values[byName("Cost")]).toBe(1000);
    expect(q.rows[3]!.values[byName("Cost")]).toBe(7);
    expect(q.rows[1]!.values[byName("Due")]).toEqual({ start: "2026-01-06" });
    expect(q.rows[2]!.values[byName("Due")]).toEqual({ start: "2026-01-07" });
    expect(q.rows[0]!.values[byName("Done")]).toBe(true);
    expect(q.rows[1]!.values[byName("Done")]).toBeUndefined();
    expect(q.rows[2]!.values[byName("Site")]).toBeUndefined();
    const owners = q.rows.map((r) => owner.options.options!.find((o) => o.id === r.values[owner.id])?.name);
    expect(owners).toEqual(["ann", "bob", "ann", "bob"]);
    // rows are in the database's space (team A) so teammates see them
    const bob = ctxOf(ids.bob);
    expect((await withAuthorizedTenant(bob, (tx) => queryDatabase(tx, { databasePageId: res.databasePageId, today: "2026-12-18", timeZone: "UTC" }, bob))).total).toBe(4);
  });

  it("handles 1,000 rows in one call without embedding jobs", { timeout: 20_000 }, async () => {
    const page = await withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, teamId: fx.teamA, title: "Doc", actorUserId: ids.alice }));
    const rows = [["Name", "N", "Kind"], ...Array.from({ length: 1000 }, (_, i) => [`row ${i}`, String(i), i % 3 === 0 ? "a" : "b"])];
    const t0 = performance.now();
    const res = await withAuthorizedTenant(alice, (tx) => convertTableToDatabase(tx, { pageId: page.id, rows, title: "Big", origin }, alice));
    expect(performance.now() - t0).toBeLessThan(15_000);
    expect(res.rowCount).toBe(1000);
    expect(res.propertyTypes).toEqual({ N: "number", Kind: "select" });
    const jobs = await fx.admin.execute(sql`select count(*)::int as n from embedding_index_queue where organization_id = ${orgId}`);
    expect((jobs[0] as { n: number }).n).toBe(2); // the doc and the database page only
  });

  it("makes a percent property and reads US-order slash dates", async () => {
    const page = await withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, teamId: fx.teamA, title: "Doc", actorUserId: ids.alice }));
    const res = await withAuthorizedTenant(alice, (tx) =>
      convertTableToDatabase(tx, { pageId: page.id, origin, rows: [["T", "Pct", "When"], ["a", "12%", "04/25/2026"], ["b", "7.5%", "01/02/2026"]] }, alice),
    );
    const detail = await withAuthorizedTenant(alice, (tx) => getDatabase(tx, res.databasePageId, alice));
    expect(detail.properties.find((p) => p.name === "Pct")!.options.format).toBe("percent");
    const q = await withAuthorizedTenant(alice, (tx) => queryDatabase(tx, { databasePageId: res.databasePageId, viewId: res.viewId, today: "2026-12-18", timeZone: "UTC" }, alice));
    const id = (n: string) => detail.properties.find((p) => p.name === n)!.id;
    expect(q.rows[0]!.values[id("Pct")]).toBe(12);
    expect(q.rows[0]!.values[id("When")]).toEqual({ start: "2026-04-25" });
    expect(q.rows[1]!.values[id("When")]).toEqual({ start: "2026-01-02" });
  });

  it("needs edit access and a header row", async () => {
    const page = await withAuthorizedTenant(alice, (tx) => createPage(tx, { organizationId: orgId, teamId: fx.teamA, title: "Doc", actorUserId: ids.alice }));
    await expect(withAuthorizedTenant(dave, (tx) => convertTableToDatabase(tx, { pageId: page.id, rows: [["a"]], origin }, dave))).rejects.toThrow();
    await expect(withAuthorizedTenant(alice, (tx) => convertTableToDatabase(tx, { pageId: page.id, rows: [], origin }, alice))).rejects.toBeInstanceOf(InvalidInputError);
  });
});
