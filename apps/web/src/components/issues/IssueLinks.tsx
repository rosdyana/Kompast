import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import { Plus, X } from "lucide-react";
import type { IssueLinkDetail } from "@kompast/core";
import { Button, IconButton } from "@kompast/ui/Button";
import { IssueTypeIcon } from "@kompast/ui/IssueTypeIcon";
import { Lozenge, type StatusCategory } from "@kompast/ui/Lozenge";
import { SelectMenu, type SelectOption } from "@kompast/ui/SelectMenu";
import { useToast } from "@kompast/ui/Toast";
import { useTranslation } from "@kompast/i18n";
import { linkIssueFn, unlinkIssueFn } from "@/lib/server-fns/issue-links";
import { searchWorkspaceFn } from "@/lib/server-fns/search";
import { invalidateContent } from "@/lib/invalidate-content";

type RelationKey = "blocks:out" | "blocks:in" | "relates:out" | "duplicates:out" | "duplicates:in" | "clones:out" | "clones:in";

/** Display order of the relation groups. */
const GROUP_ORDER: RelationKey[] = ["blocks:out", "blocks:in", "relates:out", "duplicates:out", "duplicates:in", "clones:out", "clones:in"];

type SearchIssue = Awaited<ReturnType<typeof searchWorkspaceFn>>["issues"][number];

/** A link's relation label, direction-aware: "relates" is symmetric, so it always lands in the "relates:out" group. */
function relationOf(link: IssueLinkDetail): RelationKey {
  if (link.type === "relates") return "relates:out";
  return `${link.type}:${link.direction === "outward" ? "out" : "in"}` as RelationKey;
}

/**
 * "Linked work items" panel on the issue page: grouped link rows with a
 * remove button, plus an inline form that searches the workspace and links
 * the picked issue under the chosen relation.
 */
export function IssueLinks({ issueId, links }: { issueId: string; links: IssueLinkDetail[] }) {
  const { t } = useTranslation("issue");
  const router = useRouter();
  const toast = useToast();

  const labels: Record<RelationKey, string> = {
    "blocks:out": t("links.blocks"),
    "blocks:in": t("links.isBlockedBy"),
    "relates:out": t("links.relatesTo"),
    "duplicates:out": t("links.duplicates"),
    "duplicates:in": t("links.isDuplicatedBy"),
    "clones:out": t("links.clones"),
    "clones:in": t("links.isClonedBy"),
  };

  const [formOpen, setFormOpen] = useState(false);
  const [relation, setRelation] = useState<RelationKey>("blocks:out");
  const [relationOpen, setRelationOpen] = useState(false);
  const relationRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchIssue[]>([]);
  const [busy, setBusy] = useState(false);
  const reqId = useRef(0);

  // Debounced workspace search; a stale response is dropped by comparing request ids.
  useEffect(() => {
    const q = query.trim();
    const id = ++reqId.current;
    if (q.length < 2) {
      setResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await searchWorkspaceFn({ data: q });
        if (id === reqId.current) setResults(res.issues);
      } catch {
        if (id === reqId.current) setResults([]);
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [query]);

  const relationOptions: SelectOption[] = (Object.keys(labels) as RelationKey[]).map((value) => ({ value, label: labels[value] }));

  const groups = GROUP_ORDER.map((key) => ({ key, label: labels[key], rows: links.filter((l) => relationOf(l) === key) })).filter((g) => g.rows.length > 0);

  const linkedIds = new Set(links.map((l) => l.issue.id));
  const candidates = results.filter((r) => r.id !== issueId && !linkedIds.has(r.id));

  function closeForm() {
    setFormOpen(false);
    setQuery("");
    setResults([]);
  }

  async function removeLink(linkId: string) {
    setBusy(true);
    try {
      await unlinkIssueFn({ data: { linkId } });
      await invalidateContent(router);
    } catch (err) {
      toast.show({ tone: "error", title: t("links.failed"), description: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function pickIssue(other: SearchIssue) {
    const [type, dir] = relation.split(":") as [IssueLinkDetail["type"], "out" | "in"];
    const [fromIssueId, toIssueId] = dir === "out" ? [issueId, other.id] : [other.id, issueId];
    setBusy(true);
    try {
      await linkIssueFn({ data: { fromIssueId, toIssueId, type } });
      closeForm();
      await invalidateContent(router);
    } catch (err) {
      toast.show({ tone: "error", title: t("links.failed"), description: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  function onSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeForm();
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {groups.length === 0 ? (
        <p className="text-[13.5px] text-text-3">{t("links.empty")}</p>
      ) : (
        groups.map((group) => (
          <div key={group.key} className="flex flex-col gap-1.5">
            <div className="text-[12.5px] font-medium text-text-3">{group.label}</div>
            <div className="overflow-hidden rounded-[8px] border border-border">
              {group.rows.map((link) => (
                <div
                  key={link.linkId}
                  className="group flex h-10 items-center gap-2.5 border-b border-border bg-surface px-3 text-[14px] last:border-b-0 hover:bg-surface-2"
                >
                  <Link
                    to="/issues/$teamId/$projectKey/$issueKeySeq"
                    params={{ teamId: link.issue.teamId ?? "none", projectKey: link.issue.projectKey, issueKeySeq: String(link.issue.keySeq) }}
                    className="flex min-w-0 flex-1 items-center gap-2.5"
                  >
                    <IssueTypeIcon
                      type={{ name: link.issue.typeName, color: link.issue.typeColor, hierarchyLevel: link.issue.hierarchyLevel, isSubtask: link.issue.isSubtask }}
                      size={16}
                    />
                    <span className="type-key flex-none text-text-3">
                      {link.issue.projectKey}-{link.issue.keySeq}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-text">{link.issue.title}</span>
                  </Link>
                  <Lozenge category={link.issue.statusCategory as StatusCategory} className="hidden sm:inline-flex">
                    {link.issue.statusName}
                  </Lozenge>
                  <IconButton
                    type="button"
                    aria-label={t("links.remove")}
                    title={t("links.remove")}
                    disabled={busy}
                    onClick={() => removeLink(link.linkId)}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <X size={15} />
                  </IconButton>
                </div>
              ))}
            </div>
          </div>
        ))
      )}

      {formOpen ? (
        <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-surface p-2.5">
          <div className="flex items-center gap-2">
            <Button
              ref={relationRef}
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t("links.relation")}
              aria-haspopup="listbox"
              onClick={() => setRelationOpen((v) => !v)}
            >
              {labels[relation]}
            </Button>
            <SelectMenu
              open={relationOpen}
              onClose={() => setRelationOpen(false)}
              anchorRef={relationRef}
              width={200}
              options={relationOptions}
              value={relation}
              onSelect={(v) => setRelation(v as RelationKey)}
            />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder={t("links.searchPlaceholder")}
              aria-label={t("links.searchPlaceholder")}
              className="kp-input h-8 min-w-0 flex-1"
            />
            <Button type="button" variant="ghost" size="sm" onClick={closeForm}>
              {t("cancel")}
            </Button>
          </div>
          {query.trim().length >= 2 && (
            <div className="max-h-[240px] overflow-y-auto">
              {candidates.length === 0 ? (
                <p className="px-1 py-1.5 text-[13px] text-text-3">{t("links.noResults")}</p>
              ) : (
                candidates.map((issue) => (
                  <button
                    key={issue.id}
                    type="button"
                    disabled={busy}
                    onClick={() => pickIssue(issue)}
                    className="flex min-h-8 w-full items-center gap-2.5 rounded-[5px] px-2 py-1 text-left text-[13.5px] hover:bg-surface-3 disabled:opacity-60"
                  >
                    <span className="type-key flex-none text-text-3">
                      {issue.projectKey}-{issue.keySeq}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-text">{issue.title}</span>
                    {issue.teamName && <span className="max-w-[35%] flex-none truncate text-[12px] text-text-3">{issue.teamName}</span>}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      ) : (
        <div>
          <Button type="button" variant="ghost" size="sm" onClick={() => setFormOpen(true)}>
            <Plus size={15} /> {t("links.add")}
          </Button>
        </div>
      )}
    </div>
  );
}
