import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { DefaultReactSuggestionItem } from "@blocknote/react";
import { FileText, SquareKanban, Search, Users } from "lucide-react";
import { useTranslation } from "@kompast/i18n";
import { searchIssuesFn, searchPagesFn, searchPeopleFn } from "@/lib/server-fns/search";

export type MentionScope = "people" | "issues" | "pages";

type Person = Awaited<ReturnType<typeof searchPeopleFn>>[number];
type Issue = Awaited<ReturnType<typeof searchIssuesFn>>[number];
type Page = Awaited<ReturnType<typeof searchPagesFn>>[number];

/** People search starts at the first character (CJK names are often two or three); issues and docs wait for three. */
const MIN_QUERY: Record<MentionScope, number> = { people: 1, issues: 3, pages: 3 };
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
/** Two CJK characters already make a word (會議, 需求), so those queries search at two. */
function minQuery(scope: MentionScope, q: string): number {
  return scope !== "people" && CJK.test(q) ? 2 : MIN_QUERY[scope];
}
const DEBOUNCE_MS = 180;
const LIMIT_MIXED = 6;
const LIMIT_SCOPED = 10;
/** With no person matching, the category rows stay only this long, so the menu can still close on text that isn't a mention. */
const CATEGORY_ROWS_MAX_QUERY = 4;
const CACHE_SIZE = 60;
/**
 * Looked up by key, not by the SuggestionMenu factory: the docs editor is built
 * through withCollaboration, whose @blocknote/core copy may not be this file's
 * (see the schema cast note in docs/Editor.tsx), and a factory from the other
 * copy would not match.
 */
const SUGGESTION_MENU = "suggestionMenu";

/** Any BlockNote editor; the two callers have different schemas. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEditor = any;

export interface MentionMenuOptions {
  editor: AnyEditor;
  /** Categories offered besides People. LiteEditor has no page mention, so it passes only "issues". */
  extraScopes: Exclude<MentionScope, "people">[];
  /** Left out of the docs results (the page being edited). */
  excludePageId?: string;
  onPickPerson: (person: Person) => void;
  onPickIssue: (issue: Issue) => void;
  onPickPage?: (page: Page) => void;
  pageIcon?: (page: Page) => ReactElement;
}

/**
 * The @ picker shared by the docs editor and LiteEditor. People first: "@"
 * searches only members (cheap, from one character). Docs and Issues are
 * categories: picking one reopens the menu scoped to it, keeping what was
 * typed. Lookups are debounced, cached per scope+query, and each category is
 * its own request so a slow one never holds back the others.
 *
 * Returns a stable getItems for SuggestionMenuController: BlockNote reloads
 * items whenever getItems changes identity, so an inline arrow refetched on
 * every parent render.
 */
export function useMentionMenu({ editor, extraScopes, excludePageId, onPickPerson, onPickIssue, onPickPage, pageIcon }: MentionMenuOptions) {
  const { t } = useTranslation("common");
  const [scope, setScope] = useState<MentionScope>("people");
  const switchingRef = useRef(false);
  const latestCallRef = useRef(0);
  const cacheRef = useRef(new Map<string, unknown[]>());

  // Latest callbacks without making getItems depend on them.
  const pickRef = useRef({ onPickPerson, onPickIssue, onPickPage, pageIcon });
  pickRef.current = { onPickPerson, onPickIssue, onPickPage, pageIcon };
  const extraScopesKey = extraScopes.join(",");

  // Back to People whenever the menu closes (Escape, a pick, moving away),
  // except while switching category: the switch closes and reopens it.
  useEffect(() => {
    const store = editor.getExtension(SUGGESTION_MENU)?.store;
    if (!store) return;
    return store.subscribe(({ currentVal }: { currentVal: { show?: boolean } | undefined }) => {
      if (currentVal?.show || switchingRef.current) return;
      setScope("people");
      // Fresh results next time: a doc or issue made since then should be findable.
      cacheRef.current.clear();
    });
  }, [editor]);

  /**
   * Reopens the menu in another category with what was typed. The query is
   * read live from the menu's store, not captured in the row: while a search
   * is still debouncing, the rows on screen belong to an older query, and a
   * fast "@budi" + Enter would otherwise reopen it empty.
   */
  const switchScope = useCallback(
    (next: MentionScope) => {
      const ext = editor.getExtension(SUGGESTION_MENU);
      const query: string = ext?.store?.state?.query ?? "";
      switchingRef.current = true;
      setScope(next);
      // A frame later: the click that got here closed the menu and deleted "@query",
      // and a mouse click's focus/pointer handling would close a menu reopened at once.
      requestAnimationFrame(() => {
        try {
          ext?.openSuggestionMenu("@", { deleteTriggerCharacter: true });
          if (query) editor.insertInlineContent(query);
        } finally {
          switchingRef.current = false;
        }
      });
    },
    [editor],
  );

  /** Debounced, cached fetch. A superseded call never resolves: resolving it with [] could blank the menu for the same query. */
  const fetchCached = useCallback(<T,>(key: string, load: () => Promise<T[]>, callId: number): Promise<T[]> => {
    const cache = cacheRef.current;
    const hit = cache.get(key);
    if (hit) return Promise.resolve(hit as T[]);
    return new Promise<T[]>((resolve) => {
      setTimeout(() => {
        if (callId !== latestCallRef.current) return;
        load()
          .then((rows) => {
            cache.set(key, rows);
            if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
            resolve(rows);
          })
          .catch(() => resolve([]));
      }, DEBOUNCE_MS);
    });
  }, []);

  const getItems = useCallback(
    async (rawQuery: string): Promise<DefaultReactSuggestionItem[]> => {
      const callId = ++latestCallRef.current;
      const q = rawQuery.trim();
      const pick = pickRef.current;
      const extras = extraScopesKey ? (extraScopesKey.split(",") as Exclude<MentionScope, "people">[]) : [];
      const categoryLabel = (s: MentionScope) =>
        s === "people" ? t("mentionGroupPeople") : s === "issues" ? t("mentionGroupIssues") : t("mentionGroupPages");
      const categoryIcon = (s: MentionScope) => (s === "people" ? <Users size={16} /> : s === "issues" ? <SquareKanban size={16} /> : <FileText size={16} />);

      const personItem = (p: Person): DefaultReactSuggestionItem => ({
        title: p.name,
        subtext: p.email,
        group: t("mentionGroupPeople"),
        onItemClick: () => pickRef.current.onPickPerson(p),
      });
      const issueItem = (i: Issue): DefaultReactSuggestionItem => ({
        title: `${i.projectKey}-${i.keySeq}`,
        subtext: i.title,
        group: t("mentionGroupIssues"),
        onItemClick: () => pickRef.current.onPickIssue(i),
      });
      const pageItem = (p: Page): DefaultReactSuggestionItem => ({
        title: p.title || t("mentionUntitledPage"),
        icon: pick.pageIcon?.(p),
        group: t("mentionGroupPages"),
        onItemClick: () => pickRef.current.onPickPage?.(p),
      });

      if (scope === "people") {
        const people = q.length >= MIN_QUERY.people
          ? await fetchCached(`people:${q.toLowerCase()}`, () => searchPeopleFn({ data: { query: q, limit: LIMIT_MIXED } }), callId)
          : [];
        const showCategories = people.length > 0 || q.length <= CATEGORY_ROWS_MAX_QUERY;
        const categories: DefaultReactSuggestionItem[] = showCategories
          ? extras.map((s) => ({
              title: q ? t("mentionSearchCategoryFor", { category: categoryLabel(s), query: q }) : categoryLabel(s),
              subtext: q.length < minQuery(s, q) ? t("mentionTypeAtLeast", { count: minQuery(s, q) }) : undefined,
              icon: categoryIcon(s),
              group: t("mentionGroupSearchIn"),
              onItemClick: () => switchScope(s),
            }))
          : [];
        const hint: DefaultReactSuggestionItem[] =
          q.length === 0
            ? [{ title: t("mentionGroupPeople"), subtext: t("mentionTypeName"), icon: <Search size={16} />, group: t("mentionGroupPeople"), onItemClick: () => switchScope("people") }]
            : [];
        return [...hint, ...people.map(personItem), ...categories];
      }

      if (q.length < minQuery(scope, q)) {
        return [
          {
            title: categoryLabel(scope),
            subtext: t("mentionTypeAtLeast", { count: minQuery(scope, q) }),
            icon: categoryIcon(scope),
            group: categoryLabel(scope),
            onItemClick: () => switchScope(scope),
          },
        ];
      }
      const found =
        scope === "issues"
          ? (await fetchCached(`issues:${q.toLowerCase()}`, () => searchIssuesFn({ data: { query: q, limit: LIMIT_SCOPED } }), callId)).map(issueItem)
          : (
              await fetchCached(
                `pages:${excludePageId ?? ""}:${q.toLowerCase()}`,
                () => searchPagesFn({ data: { query: q, limit: LIMIT_SCOPED, excludePageId } }),
                callId,
              )
            ).map(pageItem);
      // Never [] here: the menu remounts on a category switch, and BlockNote
      // closes it at once when a 4+ character query comes back empty.
      return found.length > 0
        ? found
        : [{ title: t("mentionNoResults"), subtext: t("mentionBackToPeople"), icon: <Users size={16} />, group: categoryLabel(scope), onItemClick: () => switchScope("people") }];
    },
    [scope, extraScopesKey, excludePageId, fetchCached, switchScope, t],
  );

  return getItems;
}
