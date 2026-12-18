import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";

/**
 * Fractional-index rank for drag-and-drop ordering. Moving a card is always
 * a single-row write — never a bulk renumber of the column it lands in.
 * Re-exported thinly so callers depend on @kompast/core, not directly on
 * the fractional-indexing package (keeps the algorithm swappable).
 */
export function rankBetween(before: string | null, after: string | null): string {
  return generateKeyBetween(before, after);
}

export interface RankedCard {
  id: string;
  rank: string;
  keySeq: number;
}

/** Display order. Ranks can tie (a status change without a drop spot always gives the same rank), and then the issue number decides. */
export function compareRankedCards(a: RankedCard, b: RankedCard): number {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
  return a.keySeq - b.keySeq;
}

/**
 * New ranks for the cards that share `tied`, in their display order and still
 * between the same neighbours. Nothing fits between two equal ranks, so a drop
 * between such cards needs this first.
 */
export function spreadTiedRanks(cards: RankedCard[], tied: string): Map<string, string> {
  let lower: string | null = null;
  let upper: string | null = null;
  for (const c of cards) {
    if (c.rank < tied && (lower === null || c.rank > lower)) lower = c.rank;
    if (c.rank > tied && (upper === null || c.rank < upper)) upper = c.rank;
  }
  const group = cards.filter((c) => c.rank === tied).sort(compareRankedCards);
  const ranks = generateNKeysBetween(lower, upper, group.length);
  return new Map(group.map((c, i) => [c.id, ranks[i]!]));
}

export const FIRST_RANK = rankBetween(null, null);
