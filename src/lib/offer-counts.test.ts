import { expect, it } from "vitest";
import { countActiveOffers, isActiveOffer } from "./offer-counts";
import type { CachedOffer } from "./sync-offers-to-nextcard";

it("keeps offers through the listed day and omits ambiguous card counts", () => {
  const first: CachedOffer = {
    issuer: "American Express", merchantName: "Example", offerValue: null,
    cardName: "One", cardLastDigits: "12345", expirationDate: "2026-07-16",
    status: "enrolled", rewardType: null, rewardAmount: null,
  };
  const offers = [first, { ...first, issuer: "amex", cardName: "Two" }];
  expect(countActiveOffers(offers, Date.parse("2026-07-17T03:59:59Z"))).toEqual({ amex: { offers: 2, cards: null } });
  expect(countActiveOffers(offers, Date.parse("2026-07-17T04:00:00Z"))).toEqual({});
});

it("keeps the issuer’s full listed day while respecting timestamp expirations", () => {
  const lastInstant = Date.parse("2026-12-18T04:59:59.999Z");
  for (const expirationDate of ["Expires 12/17/26", "Dec 17, 2026", "2026-12-17"]) {
    expect(isActiveOffer({ expirationDate }, lastInstant)).toBe(true);
    expect(isActiveOffer({ expirationDate }, lastInstant + 1)).toBe(false);
  }
  expect(isActiveOffer({ expirationDate: "2026-12-17T18:00:00Z" }, lastInstant)).toBe(false);
  expect(isActiveOffer({ expirationDate: "Ongoing" }, lastInstant)).toBe(true);
});
