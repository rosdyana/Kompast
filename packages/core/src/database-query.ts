import { eq, inArray, sql, schema, type SQL } from "@kompast/db";
import type { Tx } from "./types";
import { InvalidInputError, NotFoundError } from "./errors";
import { requirePageAccess } from "./page-permission";
import { isSuperAdmin, type AuthContext } from "./permissions";
import {
  DEFAULT_DATABASE_VIEW_CONFIG,
  isIsoDate,
  normalizeDatabaseViewConfig,
  operatorTakesValue,
  propertyTypeOf,
  resolveDateFilterValue,
  type DatabaseViewConfig,
  type FilterCondition,
  type FilterGroup,
  type PropertyType,
  type VirtualPropertyId,
} from "./database-view-config";
import { hydrateRows, listDatabaseProperties, requireDatabasePage, type DatabaseProperty, type DatabaseRow } from "./database";

/** Input of queryDatabase. */
export interface QueryDatabaseInput {
  databasePageId: string;
  /** Resolve the config from this view: the caller's personal config if any, else the shared one. */
  viewId?: string;
  /** An explicit config; beats the view's configs (used for live, unsaved edits and by MCP/REST). */
  config?: DatabaseViewConfig;
  /** Case-insensitive substring match on the row title. */
  search?: string;
  /** Default 100, max 500. */
  limit?: number;
  offset?: number;
  /** The caller's current date, YYYY-MM-DD; relative date filters resolve against it. */
  today: string;
  /** IANA time zone, e.g. "Asia/Jakarta"; date-and-time values and created/edited times are compared as calendar days in it. */
  timeZone: string;
}

/** Output of queryDatabase. */
export interface QueryDatabaseResult {
  rows: DatabaseRow[];
  /** Rows matching the filter, before limit/offset. */
  total: number;
  hasMore: boolean;
  /** The config that was applied (normalized): explicit > personal > shared > default. */
  config: DatabaseViewConfig;
  /** Names for the users referenced by person values and `createdBy` of the returned rows. */
  people: { id: string; name: string; image: string | null }[];
}

const MAX_CONDITIONS = 50;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/** `ARRAY['a','b']::text[]` with each element a bound parameter. */
function textArray(values: string[]): SQL {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

type PropKind = PropertyType | VirtualPropertyId;

/** Compiles one view config to SQL fragments. Everything user-supplied is a bound parameter; the only raw text is generated aliases. */
class Compiler {
  readonly joins: SQL[] = [];
  private readonly alias = new Map<string, string>();
  private conditionCount = 0;
  private readonly byId: Map<string, DatabaseProperty>;

  constructor(
    props: DatabaseProperty[],
    private readonly userId: string,
    private readonly today: string,
    private readonly tz: string,
  ) {
    this.byId = new Map(props.map((p) => [p.id, p]));
  }

  private valueAlias(propertyId: string): string {
    let a = this.alias.get(propertyId);
    if (!a) {
      a = `v${this.alias.size}`;
      this.alias.set(propertyId, a);
      this.joins.push(sql`left join page_property_value ${sql.raw(a)} on ${sql.raw(a)}.page_id = p.id and ${sql.raw(a)}.property_id = ${propertyId}`);
    }
    return a;
  }

  private userJoin(key: string, idExpr: SQL): string {
    const a = `u_${key}`;
    if (!this.alias.has(a)) {
      this.alias.set(a, a);
      this.joins.push(sql`left join "user" ${sql.raw(a)} on ${sql.raw(a)}.id = ${idExpr}`);
    }
    return a;
  }

  private col(propertyId: string, column: "text_value" | "number_value" | "date_start" | "date_end" | "bool_value" | "ids"): SQL {
    return sql.raw(`${this.valueAlias(propertyId)}.${column}`);
  }

  private kind(propertyId: string): PropKind | null {
    return propertyTypeOf(propertyId, [...this.byId.values()].map((p) => ({ id: p.id, type: p.type })));
  }

  /** A calendar-day expression for a date column. */
  private day(column: SQL, mode: "utc" | "tz" | "naive_utc"): SQL {
    if (mode === "utc") return sql`(${column} at time zone 'UTC')::date`;
    if (mode === "tz") return sql`(${column} at time zone ${this.tz}::text)::date`;
    return sql`((${column} at time zone 'UTC') at time zone ${this.tz}::text)::date`;
  }

  filter(group: FilterGroup): SQL | null {
    const parts = group.children.flatMap((c) => {
      const s = c.kind === "group" ? this.filter(c) : this.condition(c);
      return s ? [s] : [];
    });
    if (parts.length === 0) return null;
    return sql`(${sql.join(parts, sql.raw(group.op === "or" ? " or " : " and "))})`;
  }

  private condition(c: FilterCondition): SQL | null {
    const kind = this.kind(c.propertyId);
    if (!kind) return null;
    if (++this.conditionCount > MAX_CONDITIONS) throw new InvalidInputError(`A filter can't have more than ${MAX_CONDITIONS} rules`);
    const op = c.operator;
    const v = c.value;
    const needsValue = operatorTakesValue(op);
    if (needsValue && (v === undefined || v === "" || (Array.isArray(v) && v.length === 0))) return null; // incomplete rule: matches everything

    switch (kind) {
      case "title":
      case "text":
      case "url": {
        const expr = kind === "title" ? sql`p.title` : this.col(c.propertyId, "text_value");
        switch (op) {
          case "is_empty":
            return sql`(${expr} is null or ${expr} = '')`;
          case "is_not_empty":
            return sql`(${expr} is not null and ${expr} <> '')`;
          case "contains":
            return sql`${expr} ilike ${`%${escapeLike(String(v))}%`}`;
          case "does_not_contain":
            return sql`coalesce(${expr}, '') not ilike ${`%${escapeLike(String(v))}%`}`;
          case "starts_with":
            return sql`${expr} ilike ${`${escapeLike(String(v))}%`}`;
          case "ends_with":
            return sql`${expr} ilike ${`%${escapeLike(String(v))}`}`;
          case "equals":
            return sql`lower(${expr}) = lower(${String(v)})`;
          case "does_not_equal":
            return sql`lower(coalesce(${expr}, '')) <> lower(${String(v)})`;
        }
        return null;
      }
      case "number": {
        const expr = this.col(c.propertyId, "number_value");
        if (op === "is_empty") return sql`${expr} is null`;
        if (op === "is_not_empty") return sql`${expr} is not null`;
        const n = Number(v);
        if (!Number.isFinite(n)) return null;
        switch (op) {
          case "eq":
            return sql`${expr} = ${n}`;
          case "neq":
            return sql`${expr} is distinct from ${n}`;
          case "gt":
            return sql`${expr} > ${n}`;
          case "gte":
            return sql`${expr} >= ${n}`;
          case "lt":
            return sql`${expr} < ${n}`;
          case "lte":
            return sql`${expr} <= ${n}`;
        }
        return null;
      }
      case "select":
      case "multi_select":
      case "person": {
        const ids = this.col(c.propertyId, "ids");
        const list = () => {
          const raw = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
          return textArray(kind === "person" ? raw.map((x) => (x === "me" ? this.userId : x)) : raw);
        };
        switch (op) {
          case "is_empty":
            return sql`(${ids} is null or cardinality(${ids}) = 0)`;
          case "is_not_empty":
            return sql`(${ids} is not null and cardinality(${ids}) > 0)`;
          case "is":
            return sql`${ids}[1] = ${String(v)}`;
          case "is_not":
            return sql`${ids}[1] is distinct from ${String(v)}`;
          case "has_any":
            return sql`coalesce(${ids} && ${list()}, false)`;
          case "has_none":
            return sql`not coalesce(${ids} && ${list()}, false)`;
        }
        return null;
      }
      case "created_by": {
        const raw = Array.isArray(v) ? v : [];
        const list = textArray(raw.map((x) => (x === "me" ? this.userId : x)));
        return op === "has_none" ? sql`not coalesce(p.created_by = any(${list}), false)` : op === "has_any" ? sql`coalesce(p.created_by = any(${list}), false)` : null;
      }
      case "checkbox": {
        const expr = sql`coalesce(${this.col(c.propertyId, "bool_value")}, false)`;
        return op === "is_checked" ? sql`${expr}` : op === "is_not_checked" ? sql`not ${expr}` : null;
      }
      case "date":
      case "created_time":
      case "last_edited_time": {
        let start: SQL;
        let end: SQL;
        if (kind === "date") {
          const prop = this.byId.get(c.propertyId)!;
          const mode = prop.options.includeTime === true ? "tz" : "utc";
          const ds = this.col(c.propertyId, "date_start");
          if (op === "is_empty") return sql`${ds} is null`;
          if (op === "is_not_empty") return sql`${ds} is not null`;
          start = this.day(ds, mode);
          end = sql`coalesce(${this.day(this.col(c.propertyId, "date_end"), mode)}, ${start})`;
        } else {
          start = this.day(kind === "created_time" ? sql`p.created_at` : sql`p.updated_at`, "naive_utc");
          end = start;
        }
        const range = resolveDateFilterValue(v, this.today);
        if (!range) return null;
        const rs = sql`${range.start}::date`;
        const re = sql`${range.end}::date`;
        switch (op) {
          case "date_is":
          case "date_between":
            return sql`(${start} <= ${re} and ${end} >= ${rs})`;
          case "date_before":
            return sql`${start} < ${rs}`;
          case "date_after":
            return sql`${start} > ${re}`;
          case "date_on_or_before":
            return sql`${start} <= ${re}`;
          case "date_on_or_after":
            return sql`${start} >= ${rs}`;
        }
        return null;
      }
    }
  }

  /** ORDER BY list. Empty values last in both directions; page.rank, then id, as the final tie-breaks. */
  orderBy(config: DatabaseViewConfig): SQL {
    const parts: SQL[] = [];
    for (const rule of config.sorts) {
      const kind = this.kind(rule.propertyId);
      if (!kind) continue;
      const dir = rule.direction === "desc" ? sql.raw("desc nulls last") : sql.raw("asc nulls last");
      let expr: SQL;
      switch (kind) {
        case "title":
          expr = sql`nullif(lower(p.title), '')`;
          break;
        case "text":
        case "url":
          expr = sql`nullif(lower(${this.col(rule.propertyId, "text_value")}), '')`;
          break;
        case "number":
          expr = this.col(rule.propertyId, "number_value");
          break;
        case "date":
          expr = this.col(rule.propertyId, "date_start");
          break;
        case "checkbox":
          expr = sql`coalesce(${this.col(rule.propertyId, "bool_value")}, false)`;
          break;
        case "created_time":
          expr = sql`p.created_at`;
          break;
        case "last_edited_time":
          expr = sql`p.updated_at`;
          break;
        case "select": {
          const optionIds = (this.byId.get(rule.propertyId)?.options.options ?? []).map((o) => o.id);
          expr = sql`array_position(${textArray(optionIds)}, ${this.col(rule.propertyId, "ids")}[1])`;
          break;
        }
        case "multi_select": {
          // By the first chosen option's name.
          const opts = [...(this.byId.get(rule.propertyId)?.options.options ?? [])].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
          expr = sql`array_position(${textArray(opts.map((o) => o.id))}, ${this.col(rule.propertyId, "ids")}[1])`;
          break;
        }
        case "person": {
          const a = this.userJoin(`p${this.alias.size}`, sql`${this.col(rule.propertyId, "ids")}[1]`);
          expr = sql`lower(${sql.raw(a)}.name)`;
          break;
        }
        case "created_by": {
          const a = this.userJoin("cb", sql`p.created_by`);
          expr = sql`lower(${sql.raw(a)}.name)`;
          break;
        }
      }
      parts.push(sql`${expr} ${dir}`);
    }
    parts.push(sql`p.rank asc`, sql`p.id asc`);
    return sql.join(parts, sql`, `);
  }
}

/** Rows of the database that carry a page_permission restriction the caller isn't covered by (view role is enough). The super admin sees every row. */
async function hiddenRowIds(tx: Tx, databasePageId: string, ctx: AuthContext): Promise<string[]> {
  const grants = await tx.execute<{ page_id: string; subject_type: string; subject_id: string }>(sql`
    select pp.page_id, pp.subject_type, pp.subject_id
    from page_permission pp
    where pp.page_id in (select id from page where parent_page_id = ${databasePageId})`);
  if (grants.length === 0 || (await isSuperAdmin(tx, ctx))) return [];
  const teams = await tx.select({ teamId: schema.teamMember.teamId }).from(schema.teamMember).where(eq(schema.teamMember.userId, ctx.userId));
  const myTeams = new Set(teams.map((t) => t.teamId));
  const byPage = new Map<string, boolean>();
  for (const g of grants) {
    const covered = (g.subject_type === "user" && g.subject_id === ctx.userId) || (g.subject_type === "team" && myTeams.has(g.subject_id));
    byPage.set(g.page_id, (byPage.get(g.page_id) ?? false) || covered);
  }
  return [...byPage.entries()].filter(([, ok]) => !ok).map(([pid]) => pid);
}

/**
 * Rows of a database matching a view config, one page of them. Needs view access. Builds one parameterized
 * statement (a LEFT JOIN on page_property_value per referenced property); rows the caller can't open
 * through a page_permission restriction are excluded; archived rows are excluded. Property ids in a config
 * that no longer exist are ignored (normalized away).
 *
 * Semantics: empty values sort last both ways; text sorts case-insensitively; select sorts by the option's
 * position in the property, multi_select by the first option's name, person by the first person's name,
 * checkbox false before true. Date filters compare calendar days (date-only values as UTC days, values with
 * time and created/edited times in `timeZone`); `date_before`/`after`/`on_or_*` look at the start of a range,
 * `date_is`/`date_between` match any overlap. Incomplete filter rules match everything.
 */
export async function queryDatabase(tx: Tx, input: QueryDatabaseInput, ctx: AuthContext): Promise<QueryDatabaseResult> {
  if (!isIsoDate(input.today)) throw new InvalidInputError("today must be a date like 2026-12-18");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone });
  } catch {
    throw new InvalidInputError(`Unknown time zone: ${input.timeZone}`);
  }
  await requirePageAccess(tx, input.databasePageId, ctx, "view");
  await requireDatabasePage(tx, input.databasePageId);
  const props = await listDatabaseProperties(tx, input.databasePageId);
  const cfgProps = props.map((p) => ({ id: p.id, type: p.type }));

  let raw: unknown = input.config;
  if (!raw && input.viewId) {
    const [view] = await tx.select().from(schema.databaseView).where(eq(schema.databaseView.id, input.viewId));
    if (!view || view.databasePageId !== input.databasePageId) throw new NotFoundError(`View ${input.viewId} not found`);
    const [personal] = await tx
      .select({ config: schema.databaseViewPersonal.config })
      .from(schema.databaseViewPersonal)
      .where(sql`${schema.databaseViewPersonal.viewId} = ${view.id} and ${schema.databaseViewPersonal.userId} = ${ctx.userId}`);
    raw = personal?.config ?? view.config;
  }
  const config = normalizeDatabaseViewConfig(raw ?? DEFAULT_DATABASE_VIEW_CONFIG, cfgProps);

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(input.limit ?? DEFAULT_LIMIT)));
  const offset = Math.max(0, Math.floor(input.offset ?? 0));

  const compiler = new Compiler(props, ctx.userId, input.today, input.timeZone);
  const filterSql = compiler.filter(config.filter);
  const orderSql = compiler.orderBy(config);

  const where: SQL[] = [sql`p.parent_page_id = ${input.databasePageId}`, sql`p.archived_at is null`];
  // Rows can carry their own page_permission restriction (RLS only knows spaces). Resolved up front, in
  // JS, rather than as a per-row subquery: a correlated page_permission test in this statement made the
  // planner fall off an index plan (1.5 s at 5,000 rows against 60 ms without it).
  const hidden = await hiddenRowIds(tx, input.databasePageId, ctx);
  if (hidden.length > 0) where.push(sql`not (p.id = any(${textArray(hidden)}))`);
  const search = input.search?.trim();
  if (search) where.push(sql`p.title ilike ${`%${escapeLike(search)}%`}`);
  if (filterSql) where.push(filterSql);
  const joins = compiler.joins.length > 0 ? sql.join(compiler.joins, sql` `) : sql``;
  const whereSql = sql.join(where, sql` and `);

  const found = await tx.execute<{ id: string; total: string }>(sql`
    select p.id as id, count(*) over () as total
    from page p ${joins}
    where ${whereSql}
    order by ${orderSql}
    limit ${limit} offset ${offset}`);
  let total = found.length > 0 ? Number(found[0]!.total) : 0;
  if (found.length === 0 && offset > 0) {
    const counted = await tx.execute<{ n: string }>(sql`select count(*) as n from page p ${joins} where ${whereSql}`);
    total = Number(counted[0]?.n ?? 0);
  }

  const rows = await hydrateRows(tx, props, found.map((r) => r.id));

  const personIds = new Set<string>();
  const personProps = new Set(props.filter((p) => p.type === "person").map((p) => p.id));
  for (const r of rows) {
    if (r.createdBy) personIds.add(r.createdBy);
    for (const [pid, val] of Object.entries(r.values)) if (personProps.has(pid) && Array.isArray(val)) for (const u of val) personIds.add(u as string);
  }
  const people =
    personIds.size > 0
      ? await tx.select({ id: schema.user.id, name: schema.user.name, image: schema.user.image }).from(schema.user).where(inArray(schema.user.id, [...personIds]))
      : [];

  return { rows, total, hasMore: offset + rows.length < total, config, people };
}
