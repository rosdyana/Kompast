import * as z from "zod";
import { PROPERTY_TYPES, getRowPropertyLines, operatorsFor, type PropertyType, type Tx } from "@kompast/core";

/**
 * Shared by the MCP tools and the REST routes for databases: the request vocabulary (zod pieces and
 * the filter guide text) and the Markdown rendering of a row's properties. The logic itself is
 * packages/core's database-names.ts.
 */

const typeOps = (t: Parameters<typeof operatorsFor>[0]) => operatorsFor(t).join(", ");

/** How to write a filter, in the words a model needs. Used in tool descriptions and the OpenAPI doc. */
export const FILTER_GUIDE =
  `Filter shape: a group {"op":"and"|"or","children":[...]} whose children are conditions {"property":"<name>","operator":"<op>","value":<value>} ` +
  `or one nested group (one level only). A single condition or a list of conditions (AND) is also accepted. Names are case-insensitive. ` +
  `Example, Status is Done AND (Owner has me OR Priority is High): ` +
  `{"op":"and","children":[{"property":"Status","operator":"is","value":"Done"},` +
  `{"op":"or","children":[{"property":"Owner","operator":"has_any","value":["me"]},{"property":"Priority","operator":"is","value":"High"}]}]}. ` +
  `Operators by type: text/url/Title: ${typeOps("text")}; number: ${typeOps("number")}; ` +
  `select: ${typeOps("select")} (is/is_not take one option name, has_any/has_none a list); multi_select: ${typeOps("multi_select")}; ` +
  `person: ${typeOps("person")} (values are names, emails or "me"); Created by: ${typeOps("created_by")}; ` +
  `date and Created time / Last edited time: ${typeOps("date")} (value "YYYY-MM-DD", a relative value such as today, this_week, next_7_days, past_30_days, or for date_between {"start":"YYYY-MM-DD","end":"YYYY-MM-DD"}); ` +
  `checkbox: ${typeOps("checkbox")}. is_empty, is_not_empty, is_checked and is_not_checked take no value.`;

export const SORT_GUIDE = `Sorts: a list like [{"property":"Due","direction":"asc"}] applied in order (direction defaults to asc; empty values sort last). "Title" is the row title.`;

export const VALUES_GUIDE =
  `Values are keyed by property name. text/url: string; number: number; checkbox: true/false; select: one option name; multi_select: list of option names; ` +
  `person: a name, email or "me" (or a list); date: "YYYY-MM-DD" (or an ISO timestamp when the property includes a time), or {"start":...,"end":...}. ` +
  `null clears a value. "Title" sets the row title. Unknown option names are rejected with the list of valid ones (add options with add_database_property or in the UI).`;

export const propertyTypeSchema = z.enum(PROPERTY_TYPES as readonly [PropertyType, ...PropertyType[]]);

export const propertyInputSchema = z.object({
  name: z.string().min(1),
  type: propertyTypeSchema,
  options: z.array(z.string().min(1)).optional().describe("Option names, for select and multi_select."),
});

export const sortsSchema = z.array(z.object({ property: z.string().min(1), direction: z.enum(["asc", "desc"]).optional() }));

export const queryBodySchema = z.object({
  viewId: z.string().optional(),
  filter: z.unknown().optional(),
  sorts: sortsSchema.optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().max(100).optional(),
  offset: z.number().int().nonnegative().optional(),
  timeZone: z.string().optional(),
});

/** The "Name: value" bullet list of a database row's properties, ready to sit above its Markdown content ("" for other pages). */
export async function rowPropertiesMarkdown(tx: Tx, pageId: string): Promise<string> {
  const lines = await getRowPropertyLines(tx, pageId);
  return lines.length === 0 ? "" : `${lines.map((l) => `- ${l}`).join("\n")}\n\n`;
}
