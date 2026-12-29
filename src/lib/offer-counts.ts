import { z } from "zod";
import { isOfferIssuer, type OfferIssuer } from "./offer-operation";
import type { CachedOffer } from "./sync-offers-to-nextcard";

export const offerCountsSchema = z.partialRecord(
  z.enum(["chase", "amex", "capitalone", "citi", "bofa"]),
  z.object({ offers: z.number().int().positive(), cards: z.number().int().positive().nullable() }),
);
export type OfferCounts = z.infer<typeof offerCountsSchema>;

// A listed calendar day includes the entire day in the wallet's time zone.
// The standalone extension receives raw issuer labels, including "Expires
// 7/16/26" and "Jul 16, 2026". Treat them as days regardless of browser zone.
const walletDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" });
export function isActiveOffer(offer: Pick<CachedOffer, "expirationDate">, now: number) {
  const expiry = offer.expirationDate?.trim();
  if (!expiry) return true;
  if (/T\d|\d:\d/.test(expiry)) return Date.parse(expiry) >= now;
  if (/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return expiry >= walletDate.format(now);
  const day = Date.parse(expiry.replace(/^expires\s+/i, "") + " UTC");
  // The wallet already filters undated offers and text like "Ongoing".
  return !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) >= walletDate.format(now);
}

function offerBank(issuer: string) {
  const bank = issuer.trim().toLowerCase().replace(/[ _-]+/g, "");
  if (bank === "bankofamerica" || bank === "bofa") return "bofa";
  if (bank === "americanexpress") return "amex";
  return isOfferIssuer(bank) ? bank : null;
}

// The wallet pull has one row per enrollment. The shopping reminder map
// omits merchants without URLs and can merge rows across cards.
export function countActiveOffers(offers: readonly CachedOffer[], now = Date.now()) {
  const counts: OfferCounts = {};
  const labels = new Map<OfferIssuer | "bofa", Map<string, string>>();
  for (const offer of offers) {
    if (offer.status !== "enrolled" || !isActiveOffer(offer, now)) continue;
    if (offer.portalAction && (offer.portalAction !== "activated" ||
        (offer.activationExpiresAt && !(Date.parse(offer.activationExpiresAt) > now)))) continue;
    const bank = offerBank(offer.issuer);
    if (!bank) continue;
    const total = counts[bank] ??= { offers: 0, cards: 0 };
    total.offers++;
    if (total.cards === null) continue;
    // The extension receives card labels, not wallet IDs. Never infer a
    // card count from product names or incomplete/ambiguous card endings.
    const digits = offer.cardLastDigits?.trim();
    const cards = labels.get(bank) ?? new Map<string, string>();
    if (!digits || !/^\d{4,5}$/.test(digits) || offer.portalAction ||
        (cards.has(digits) && cards.get(digits) !== offer.cardName)) {
      total.cards = null;
      continue;
    }
    cards.set(digits, offer.cardName);
    labels.set(bank, cards);
    total.cards = cards.size;
  }
  return counts;
}
