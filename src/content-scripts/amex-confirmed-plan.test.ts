import { describe, expect, it, vi } from "vitest";
import { createConfirmedPlan } from "./amex-confirmed-plan";
import type { AmexOffer } from "./amex-offers";
import type { OfferProgram } from "../lib/offer-permissions";
import type { VerifiedSession } from "../lib/offer-discovery";

function setup() {
  const session: VerifiedSession = { issuer: "amex", cards: "1".repeat(64), login: "owner", session: "today" };
  const verifiedSession = vi.fn(async () => session);
  const activate = vi.fn<NonNullable<OfferProgram["activate"]>>().mockResolvedValue("added");
  const cards = ["one", "two"].map(id => ({ id, name: id, lastDigits: "5678" }));
  const offer = (id: string): AmexOffer => ({
    offerId: id, name: "Same merchant", shortDescription: "$5 back", expirationText: null,
    merchantLogoUrl: null, merchantUrl: null, category: null, status: "ELIGIBLE", redemptionChannel: "online",
  });
  const listings = cards.map(card => ({ complete: true, offers: [offer("shared"), offer(card.id)] }));
  const refreshed = structuredClone(listings);
  const current = vi.fn(async () => true);
  const plan = createConfirmedPlan({ activate, verifiedSession },
    async id => refreshed.find(list => list.offers[1].offerId === id) ?? null, current, vi.fn());
  plan.reset({ runId: "run", reviewId: "check", session, cards, listings });
  return { session, plan, current, activate, verifiedSession, refreshed };
}

describe("explicit Amex plan", () => {
  it("rechecks the whole plan, rejecting duplicates, changed offers and the wrong login before submitting anything", async () => {
    const { plan, activate, refreshed, verifiedSession, session } = setup();
    const ids = { one: ["shared"], two: ["two"] };
    expect(await plan.validate("run", "check", { one: ["shared"], two: ["shared"] })).toBeUndefined();
    expect(await plan.validate("run", "old", ids)).toBeUndefined();
    refreshed[1].offers[1].shortDescription = "new terms";
    expect(await plan.validate("run", "check", ids)).toBeUndefined();
    refreshed[1].offers[1].shortDescription = "$5 back";
    refreshed[1].offers[0].status = "ENROLLED";
    expect(await plan.validate("run", "check", ids)).toBeUndefined();
    refreshed[1].offers[0].status = "ELIGIBLE";
    verifiedSession.mockResolvedValue({ ...session, login: "spouse" });
    expect(await plan.validate("run", "check", ids)).toBeUndefined();
    expect(activate).not.toHaveBeenCalled();
  });

  it("consumes one grant and keeps confirmed successes on partial failure without substitution or retry", async () => {
    const { plan, activate } = setup();
    const grant = await plan.validate("run", "check", { one: ["shared"], two: ["two"] });
    if (!grant) throw new Error("Missing grant");
    expect(activate).not.toHaveBeenCalled();
    const run = plan.take("run", "check", grant);
    expect(plan.take("run", "check", grant)).toBeUndefined();
    activate.mockResolvedValueOnce("added").mockResolvedValueOnce("failed");
    const result = await run?.();
    expect(result).toMatchObject({ total: 2, added: 1, failed: 1, unverified: 0 });
    expect(activate.mock.calls.map(([target]) => [target.cardId, target.offerId])).toEqual([["one", "shared"], ["two", "two"]]);
    expect(Array.from(result?.verified.keys() ?? []).map(card => card.id)).toEqual(["one"]);
  });

  it("stops immediately after an uncertain attempt or profile change", async () => {
    for (const switchProfile of [false, true]) {
      const { plan, current, activate } = setup();
      if (switchProfile) current.mockResolvedValueOnce(true).mockResolvedValue(false);
      else activate.mockRejectedValueOnce(new Error("Lost response"));
      const grant = await plan.validate("run", "check", { one: ["shared"], two: ["two"] });
      if (!grant) throw new Error("Missing grant");
      const result = await plan.take("run", "check", grant)?.();
      expect(result?.unverified).toBe(switchProfile ? 0 : 1);
      expect(activate).toHaveBeenCalledTimes(1);
    }
  });
});
