import { and, eq, inArray, isNull, schema } from "@kompast/db";
import type { Tx } from "./types";
import { normalizeNotionId } from "./notion-url";

/** The docs space a page lives in, as far as resolving Notion links goes. */
export type NotionLinkSpace = { kind: "workspace" } | { kind: "team"; teamId: string } | { kind: "private"; ownerId: string } | { kind: "project" };

export interface ResolvedNotionPage {
  pageId: string;
  title: string;
  icon: string | null;
}

interface SpaceColumns {
  projectId: string | null;
  teamId: string | null;
  privateOwnerId: string | null;
}

/** The space of a page row. */
export function notionLinkSpaceOf(page: SpaceColumns): NotionLinkSpace {
  if (page.privateOwnerId) return { kind: "private", ownerId: page.privateOwnerId };
  if (page.projectId) return { kind: "project" };
  if (page.teamId) return { kind: "team", teamId: page.teamId };
  return { kind: "workspace" };
}

/** The external_ref key prefix the importers wrote for pages imported into a space (pageImportTargetKey). Null for a project, which no import targets. */
function spaceKey(space: NotionLinkSpace): string | null {
  if (space.kind === "workspace") return "workspace";
  if (space.kind === "team") return `team:${space.teamId}`;
  if (space.kind === "private") return `private:${space.ownerId}`;
  return null;
}

function inSpace(page: SpaceColumns, space: NotionLinkSpace): boolean {
  const actual = notionLinkSpaceOf(page);
  if (actual.kind !== space.kind) return false;
  if (actual.kind === "team" && space.kind === "team") return actual.teamId === space.teamId;
  if (actual.kind === "private" && space.kind === "private") return actual.ownerId === space.ownerId;
  return true;
}

/**
 * The Kompast pages that Notion pages were imported as, for links written in a
 * page of `space`. A Notion id resolves to the copy imported into that same
 * space first, then to the Workspace copy, and to nothing else: a mention
 * stores the target's title and icon in the doc, so pointing at a page of
 * another team or someone's Private space would show its title to everyone who
 * can read this page. The target must still be live (not in the trash) and
 * still in the space it was imported into (a page moved elsewhere since is
 * left alone), and visible to the caller, since the query runs under the
 * caller's RLS identity.
 *
 * Both key spellings are tried: the API importer writes dashed ids, the zip
 * importer undashed ones. Keys in the returned map are dashed.
 */
export async function resolveImportedNotionPages(
  tx: Tx,
  organizationId: string,
  rawIds: Iterable<string>,
  space: NotionLinkSpace,
): Promise<Map<string, ResolvedNotionPage>> {
  const ids = [...new Set([...rawIds].flatMap((raw) => normalizeNotionId(raw) ?? []))];
  const out = new Map<string, ResolvedNotionPage>();
  if (ids.length === 0) return out;

  const candidates: { space: NotionLinkSpace; key: string }[] = [];
  const own = spaceKey(space);
  if (own) candidates.push({ space, key: own });
  if (own !== "workspace") candidates.push({ space: { kind: "workspace" }, key: "workspace" });

  for (const candidate of candidates) {
    const pending = ids.filter((id) => !out.has(id));
    if (pending.length === 0) break;
    const sourceIds = new Map<string, string>();
    for (const id of pending) {
      sourceIds.set(`${candidate.key}:${id}`, id);
      sourceIds.set(`${candidate.key}:${id.replace(/-/g, "")}`, id);
    }
    // Chunked: one Notion page can link to hundreds of others.
    const keys = [...sourceIds.keys()];
    for (let i = 0; i < keys.length; i += 500) {
      const refs = await tx
        .select({ sourceId: schema.externalRef.sourceId, entityId: schema.externalRef.entityId })
        .from(schema.externalRef)
        .where(
          and(
            eq(schema.externalRef.organizationId, organizationId),
            eq(schema.externalRef.source, "notion"),
            eq(schema.externalRef.entityType, "page"),
            inArray(schema.externalRef.sourceId, keys.slice(i, i + 500)),
          ),
        );
      if (refs.length === 0) continue;
      const pages = await tx
        .select({
          id: schema.page.id,
          title: schema.page.title,
          icon: schema.page.icon,
          projectId: schema.page.projectId,
          teamId: schema.page.teamId,
          privateOwnerId: schema.page.privateOwnerId,
        })
        .from(schema.page)
        .where(
          and(
            eq(schema.page.organizationId, organizationId),
            isNull(schema.page.archivedAt),
            inArray(
              schema.page.id,
              refs.map((r) => r.entityId),
            ),
          ),
        );
      const byId = new Map(pages.map((p) => [p.id, p]));
      for (const ref of refs) {
        const notionId = sourceIds.get(ref.sourceId);
        const page = byId.get(ref.entityId);
        if (!notionId || !page || out.has(notionId) || !inSpace(page, candidate.space)) continue;
        out.set(notionId, { pageId: page.id, title: page.title || "Untitled", icon: page.icon });
      }
    }
  }
  return out;
}
