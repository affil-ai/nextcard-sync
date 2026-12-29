import { z } from "zod";
import type { ChaseURData } from "../lib/types";

const suffix = z.string().regex(/^\d{4}$/);
const syncedCard = z.object({ lastFourDigits: suffix });

export function chaseBonusCardDigits(data: ChaseURData | null) {
  if (!data) return [];
  const cards = Array.isArray(data._allCards) && data._allCards.length ? data._allCards : [data];
  return [...new Set(cards.flatMap((card: unknown) => {
    const result = syncedCard.safeParse(card);
    return result.success ? [result.data.lastFourDigits] : [];
  }))];
}

// The HTTP endpoint can return 200 for a card with no matches, a failed
// enrollment or a registration error. Only per-offer success is confirmation.
const resultSchema = z.object({
  offersFound: z.number().int().nonnegative(),
  enrollments: z.array(z.object({ offerName: z.string(), success: z.boolean() })),
  error: z.string().optional(),
});

export function readChaseBonusResult(cardLast4: string, value: unknown) {
  const result = resultSchema.safeParse(value);
  if (!result.success || result.data.error) return { cardLast4, outcome: null };
  const { offersFound, enrollments } = result.data;
  return { cardLast4, outcome: { offersFound, enrollments } };
}

export type ChaseBonusResult = ReturnType<typeof readChaseBonusResult>;

export function describeChaseBonuses({ cardLast4, outcome }: ChaseBonusResult) {
  const card = `•••• ${cardLast4}`;
  if (!outcome) return `${card} · Couldn’t verify. Check nextcard before retrying.`;
  const { offersFound, enrollments } = outcome;
  if (!offersFound && !enrollments.length) return `${card} · No matching bonuses`;
  const rows = enrollments.map(({ offerName, success }) =>
    `${offerName || "Bonus"} · ${success ? "Activated" : "Not confirmed"}`);
  const skipped = offersFound - enrollments.length;
  if (skipped > 0) rows.push(`${skipped} unavailable for activation`);
  return [card, ...rows].join("\n");
}
