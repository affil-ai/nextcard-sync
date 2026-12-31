import { describe, expect, it } from "vitest";
import type { OfferOperationCard } from "./offer-operation";
import { readReviewOffers, type OfferEvidence, type ReviewOffer } from "./offer-selection";
import { assignSmartOffers, groupSmartOffers, selectionByCard, validSmartSelection } from "./smart-offers";

const now = 100;
function earn(rate: number, unit = "points"): OfferEvidence["earn"] {
  return { unit, rate, validUntil: 200, basis: rate > 1 ? "category" : "base", description: "Direct purchases" };
}
const credit: NonNullable<OfferEvidence["credit"]> = {
  name: "Quarterly credit", remainingCents: 2500, eligibleCents: 2500, periodKey: "quarter-1",
  stackable: true, enrollmentSatisfied: true, validUntil: 200,
};

function offer(id: string, evidence?: OfferEvidence): ReviewOffer {
  return { id, name: id, value: "$10 back", details: null, terms: null, evidence };
}

function card(key: string, offers: ReviewOffer[]): OfferOperationCard {
  return { key, name: key, lastDigits: "0123", availableCount: offers.length, countStatus: "complete", offers };
}

const cards = [
  card("gold", [offer("dining", { earn: earn(4) }), offer("lululemon", { isNextcardPick: true, earn: earn(1) }),
    offer("hotel", { earn: earn(1) }), offer("market"), offer("books"), offer("bikes")]),
  card("platinum", [offer("dining", { earn: earn(1) }), offer("lululemon", { credit, earn: earn(1) }),
    offer("hotel", { earn: earn(1) }), offer("air"), offer("rentals")]),
];

describe("Amex Smart review", () => {
  it("keeps six and five card offers, shows eight distinct rows and assigns only clear winners", () => {
    const rows = assignSmartOffers(groupSmartOffers(cards) ?? [], new Map(), now);
    expect(rows).toHaveLength(8);
    expect(rows[0]).toMatchObject({ id: "lululemon", pick: true, choice: "platinum", reason: "$25 available · Quarterly credit" });
    expect(rows[0].eligible.map(item => item.card.key)).toEqual(["gold", "platinum"]);
    expect(rows.find(row => row.id === "hotel")?.choice).toBeUndefined();
    expect(rows.find(row => row.id === "dining")?.choice).toBe("gold");
    expect(rows.find(row => row.id === "air")?.choice).toBe("platinum");
    const choices = new Map<string, string | null>([["lululemon", "gold"], ["books", null]]);
    const adjusted = assignSmartOffers(rows, choices, now);
    const plan = selectionByCard(adjusted);
    expect(plan.gold).toContain("lululemon");
    expect(plan.platinum).not.toContain("lululemon");
    expect(plan.gold).not.toContain("books");
    expect(validSmartSelection(cards, plan, 6)).toBe(true);
    expect(validSmartSelection(cards, plan, 5)).toBe(false);
    expect(validSmartSelection(cards, { gold: ["dining"], platinum: ["dining"] }, 2)).toBe(false);
    expect(validSmartSelection(cards, { gold: ["air"] }, 1)).toBe(false);
  });

  it("reserves a credit once across the plan and releases it on skip", () => {
    const group = groupSmartOffers([
      card("g", ["first", "second"].map(id => offer(id, { earn: earn(4) }))),
      card("p", ["first", "second"].map(id => offer(id, { earn: earn(1), credit }))),
    ]) ?? [];
    expect(assignSmartOffers(group, new Map(), now).map(item => item.choice)).toEqual(["p", "g"]);
    expect(assignSmartOffers(group, new Map([["first", null]]), now).map(item => item.choice)).toEqual([null, "p"]);
    expect(assignSmartOffers(group, new Map([["second", "p"]]), now).map(item => item.choice)).toEqual(["g", "p"]);
  });

  it("falls through used credits and leaves stale, missing or incomparable rates open", () => {
    const group = groupSmartOffers([
      card("g", [offer("used", { earn: earn(2) }), offer("unknown"), offer("mixed", { earn: earn(2) })]),
      card("p", [offer("used", { credit: { ...credit, remainingCents: 0 }, earn: earn(1) }),
        offer("unknown", { earn: earn(1) }), offer("mixed", { earn: earn(1, "cash") })]),
    ]) ?? [];
    expect(assignSmartOffers(group, new Map(), now).map(entry => entry.choice)).toEqual(["g", undefined, undefined]);
    expect(assignSmartOffers(group, new Map(), 200).every(entry => entry.choice == null)).toBe(true);
  });

  it("keeps the pick but rejects unverified, ineligible and spent credits, including after a worker restart", () => {
    for (const benefit of [{ ...credit, stackable: false }, { ...credit, enrollmentSatisfied: false },
      { ...credit, remainingCents: 0 }, { ...credit, validUntil: now }]) {
      const raw = [offer("a", { isNextcardPick: true, credit: benefit, earn: earn(1) })];
      expect(readReviewOffers(raw)?.[0]?.evidence).toBeUndefined();
      const restored = readReviewOffers(raw, true) ?? [];
      const groups = groupSmartOffers([card("g", [offer("a", { earn: earn(4) })]), card("p", restored)]);
      expect(assignSmartOffers(groups ?? [], new Map(), now)[0]).toMatchObject({ pick: true, choice: "g" });
    }
  });

  it("refuses partial cards and inconsistent identities, and keeps separate same-merchant IDs", () => {
    expect(groupSmartOffers([{ ...cards[0], countStatus: "partial" }, cards[1]])).toBeNull();
    expect(groupSmartOffers([cards[0], card("p", [{ ...offer("dining"), value: "new terms" }])])).toBeNull();
    expect(groupSmartOffers([card("g", [offer("a"), { ...offer("a"), id: "b" }])])).toHaveLength(2);
  });
});
