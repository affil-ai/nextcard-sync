import { z } from "zod";

// The authenticated wallet supplies only verified, offer-specific evidence.
// Omitted evidence is unknown, never an assumed base rate or unused credit.
export const offerEvidence = z.object({
  isNextcardPick: z.boolean().optional(),
  earn: z.object({
    unit: z.string().min(1).max(100),
    rate: z.number().positive(),
    basis: z.enum(["category", "base"]),
    description: z.string().min(1).max(140),
    validUntil: z.number().positive(),
  }).optional(),
  credit: z.object({
    periodKey: z.string().min(1).max(180),
    name: z.string().min(1).max(80),
    remainingCents: z.number().int().nonnegative(),
    eligibleCents: z.number().int().nonnegative(),
    stackable: z.boolean(),
    enrollmentSatisfied: z.boolean(),
    validUntil: z.number().positive(),
  }).optional(),
});
export type OfferEvidence = z.infer<typeof offerEvidence>;

/** Public offer details only. Issuer enrollment tokens remain in the content script. */
export interface ReviewOffer {
  id: string;
  name: string;
  value: string | null;
  details: string | null;
  terms: string | null;
  expiration?: string | null;
  channel?: string | null;
  evidence?: OfferEvidence;
}

export function readReviewOffers(value: unknown, fromStorage = false): ReviewOffer[] | null {
  if (!Array.isArray(value)) return null;
  const offers: ReviewOffer[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || !("id" in entry) || !("name" in entry)
      || typeof entry.id !== "string" || !entry.id || typeof entry.name !== "string") return null;
    const text = (value: unknown) => typeof value === "string" ? value.slice(0, 12000) : null;
    const facts = fromStorage && "evidence" in entry ? offerEvidence.safeParse(entry.evidence) : null;
    offers.push({ id: entry.id, name: entry.name,
      ...(facts?.success ? { evidence: facts.data } : {}),
      ...("expiration" in entry ? { expiration: text(entry.expiration) } : {}),
      ...("channel" in entry ? { channel: text(entry.channel) } : {}),
      value: "value" in entry ? text(entry.value) : null,
      details: "details" in entry ? text(entry.details) : null,
      terms: "terms" in entry ? text(entry.terms) : null });
  }
  return offers;
}

export function readOfferSelection(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const selection = new Map<string, string[]>();
  for (const [key, ids] of Object.entries(value)) {
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string" && id.length > 0)) return null;
    if (!key || new Set(ids).size !== ids.length) return null;
    selection.set(key, [...ids]);
  }
  return Object.fromEntries(selection);
}

/** Fail closed if a chosen offer disappeared. Never substitute another eligible offer. */
export function selectEligibleOffers<T extends { offerId: string }>(offers: T[], ids: string[] | undefined): T[] {
  if (ids === undefined) return offers;
  const chosen = new Set(ids);
  const selected = offers.filter((offer) => chosen.has(offer.offerId));
  if (selected.length !== chosen.size) throw new Error("A selected offer is no longer available. Check offers again.");
  return selected;
}
