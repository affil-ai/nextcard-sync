import { z } from "zod";

export const discoveryIssuer = z.enum(["chase", "amex"]);
export type DiscoveryIssuer = z.infer<typeof discoveryIssuer>;
export const discoveryKeyPrefix = "nextcard_sign_in_offers_v1:";
export const reminderInterval = 7 * 24 * 60 * 60 * 1000;

// A fresh list of exact issuer card keys identifies the account set. Do not
// use nicknames, masked numbers or the selected household member as evidence.
export async function cardSetKey(issuer: DiscoveryIssuer, ids: string[]) {
  if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length
    || ids.some(id => !id.trim() || id.length > 160 || /[*•]/.test(id))) return null;
  const input = new TextEncoder().encode(JSON.stringify([issuer, ...[...ids].sort()]));
  const bytes = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export const verifiedSession = z.object({
  issuer: discoveryIssuer,
  cards: z.string().length(64),
  login: z.string().min(1).max(160),
  session: z.string().min(1).max(160),
});

export type VerifiedSession = z.infer<typeof verifiedSession>;
export const discoveryChoice = z.object({ profile: z.string(), enabled: z.boolean() });
export type DiscoveryChoice = z.infer<typeof discoveryChoice>;

export const discoverySettings = z.object({
  profile: z.string(),
  muted: z.boolean(),
  banks: z.array(z.object({
    issuer: discoveryIssuer,
    asked: z.boolean(),
    enabled: z.boolean(),
    supported: z.boolean(),
    available: z.number().int().nonnegative().optional(),
    checkedAt: z.number().optional(),
  })),
});
export type DiscoverySettings = z.infer<typeof discoverySettings>;

export interface Availability {
  id: string;
  cardKey: string;
  status: "detected" | "enrolled";
  isNextcardPick: boolean;
}

export function availableOffers(issuer: DiscoveryIssuer, observations: Availability[]) {
  const enrolled = new Set<string>();
  const available = new Map<string, boolean>();
  for (const offer of observations) {
    // One Amex enrollment consumes the exact offer for this login.
    const key = issuer === "amex" ? offer.id : JSON.stringify([offer.cardKey, offer.id]);
    if (offer.status === "enrolled") enrolled.add(key);
    else available.set(key, offer.isNextcardPick || available.get(key) === true);
  }
  for (const key of enrolled) available.delete(key);
  return available;
}

export function newOfferReminder(
  seen: ReadonlySet<string> | undefined,
  current: ReadonlyMap<string, boolean>,
  options: { muted: boolean; lastShown?: number; now: number },
) {
  if (!seen || options.muted || (options.lastShown !== undefined
    && options.now - options.lastShown < reminderInterval)) return null;
  const fresh = Array.from(current).filter(([id]) => !seen.has(id));
  const picks = fresh.filter(([, pick]) => pick);
  return picks.length ? { count: fresh.length, picks: picks.length } : null;
}

export const observedCard = z.object({
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(150),
  lastDigits: z.string().nullable(),
  offers: z.array(z.object({
    issuerOfferId: z.string().min(1),
    merchantName: z.string().min(1),
    offerValue: z.string().nullable(),
    detailsText: z.string().optional(),
    termsText: z.string().optional(),
    category: z.string().nullable(),
    expirationDate: z.string().nullable(),
    rewardType: z.enum(["percentage", "flat_cash", "points"]).nullable(),
    rewardAmount: z.number().nullable(),
    rewardCurrency: z.string().nullable(),
    maxReward: z.number().nullable(),
    minSpend: z.number().nullable(),
    merchantUrl: z.string().nullable(),
    merchantLogoUrl: z.string().nullable(),
    redemptionChannel: z.enum(["online", "in_store", "both"]).nullable(),
    status: z.enum(["detected", "enrolled"]),
  })),
});
export type ObservedCard = z.infer<typeof observedCard>;

export function sameSession(a: VerifiedSession, b: VerifiedSession | null) {
  return b !== null && a.issuer === b.issuer && a.login === b.login && a.cards === b.cards && a.session === b.session;
}
