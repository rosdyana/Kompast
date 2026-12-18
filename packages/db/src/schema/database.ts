import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, jsonb, index, primaryKey, doublePrecision, boolean } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { page } from "./page";
import { rank, type Json } from "./_shared";

/**
 * Notion-style databases. A database is a page with `page.type = 'database'`;
 * its rows are that page's child pages. See packages/core/src/database.ts.
 */

/**
 * One column of a database. `options` is type-specific: select/multi_select
 * `{ options: [{ id, name, color }] }`, number `{ format, currency? }`, date
 * `{ includeTime }`. The title and the created/edited virtual properties are not
 * stored here, they come from the page row.
 */
export const databaseProperty = pgTable(
  "database_property",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    databasePageId: text("database_page_id")
      .notNull()
      .references(() => page.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type", { enum: ["text", "number", "select", "multi_select", "date", "person", "checkbox", "url"] }).notNull(),
    options: jsonb("options").$type<Json>().notNull().default(sql`'{}'::jsonb`),
    rank: rank("rank").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("database_property_page_idx").on(t.databasePageId)],
);

/**
 * One row per (row page, property) that has a value; absent = empty. Typed
 * columns so SQL can filter and sort directly. Date-only values are stored at
 * UTC midnight.
 */
export const pagePropertyValue = pgTable(
  "page_property_value",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => page.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => databaseProperty.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** text and url. */
    textValue: text("text_value"),
    numberValue: doublePrecision("number_value"),
    dateStart: timestamp("date_start", { withTimezone: true }),
    /** Null unless the date is a range. */
    dateEnd: timestamp("date_end", { withTimezone: true }),
    boolValue: boolean("bool_value"),
    /** select (one option id), multi_select (option ids), person (user ids). */
    ids: text("ids").array(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.pageId, t.propertyId] }),
    index("page_property_value_number_idx").on(t.propertyId, t.numberValue),
    index("page_property_value_date_idx").on(t.propertyId, t.dateStart),
    index("page_property_value_text_idx").on(t.propertyId, t.textValue),
    index("page_property_value_ids_idx").using("gin", t.ids),
  ],
);

/** A saved view of a database (table or board) with its shared DatabaseViewConfig. */
export const databaseView = pgTable(
  "database_view",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    databasePageId: text("database_page_id")
      .notNull()
      .references(() => page.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    layout: text("layout", { enum: ["table", "board"] }).notNull().default("table"),
    config: jsonb("config").$type<Json>().notNull(),
    rank: rank("rank").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("database_view_page_idx").on(t.databasePageId)],
);

/** A user's own changes to a shared view ("only me"): a full DatabaseViewConfig. */
export const databaseViewPersonal = pgTable(
  "database_view_personal",
  {
    viewId: text("view_id")
      .notNull()
      .references(() => databaseView.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    config: jsonb("config").$type<Json>().notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.viewId, t.userId] })],
);
