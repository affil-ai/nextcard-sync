// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOfferOperation, type OfferOperationCard, type OfferOperationState } from "../lib/offer-operation";
import { AmexReview } from "./amex-review";
import { OfferReview } from "./offer-review";
import { renderOfferPicker } from "./offer-picker";


function element(selector: string) {
  const found = document.querySelector(selector);
  if (!(found instanceof HTMLElement)) throw new Error("Missing control " + selector);
  return found;
}

beforeEach(() => {
  document.documentElement.innerHTML = readFileSync(process.cwd() + "/src/popup/popup.html", "utf8");
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup() {
  const cards = ["gold", "platinum"].map((key): OfferOperationCard => ({
    key, name: key === "gold" ? "Gold" : "Platinum", lastDigits: "1001",
    countStatus: "complete", availableCount: 2,
    offers: [key, "shared"].map(id => ({
      id, name: id, value: "5% back", details: null, terms: null,
      evidence: { isNextcardPick: id === "shared" },
    })),
  }));
  const state: OfferOperationState = { ...createOfferOperation("amex", "run"), cards, reviewId: "check",
    phase: "ready_to_add", checkedAt: new Date().toISOString() };
  const select = element("#amexOffersCardSelect");
  if (!(select instanceof HTMLSelectElement)) throw new Error("Missing card selector");
  const one = new OfferReview();
  const review = new AmexReview(one);
  const submit = vi.fn();
  const update = () => {
    const key = state.reviewId ?? state.runId;
    renderOfferPicker("amex", select, state.cards, key, one);
    review.render({ state, fresh: true, update, remaining: null, submit });
    const selected = state.cards.find(card => card.key === select.value);
    const host = element("#amexOffersReview");
    if (selected) one.render(host, key, selected, update, (id, keep) => review.toggle(key, id, keep));
    else host.replaceChildren();
  };
  select.onchange = update;
  update();
  return { state, update, submit };
}

it("shows pick labels only within a card or Smart and keeps skips through method switches", () => {
  const { update, submit } = setup();
  const picker = element("#amexOfferCardChoices");
  expect(element("#amexMethodValue").textContent).toBe("One card");
  expect(element("#amexMethodButton").nextElementSibling?.nextElementSibling).toBe(picker);
  expect(picker.textContent).not.toContain("pick");
  element("#amexOfferCardChoices .offer-card-choice").click();
  expect(element("#amexOffersReview .offer-review-row strong").textContent).toBe("shared");
  element('#amexOffersReview input[value="shared"]').click();
  element("#amexMethodButton").click();
  element("#amexMethodSmart").click();
  expect(document.querySelectorAll(".smart-row")).toHaveLength(3);
  expect(element(".smart-card").textContent).toBe("Skipped");
  element(".smart-card").click();
  element('.smart-detail-body [data-focus="platinum"]').click();
  update();
  expect(element(".smart-card").textContent).toContain("Platinum");
  element(".smart-actions .sync-btn").click();
  expect(element(".smart-confirm-list").textContent).toContain("2 offers");
  expect(submit).not.toHaveBeenCalled();
  element(".smart-confirm .tool-link-btn").click();
  element("#amexMethodButton").click();
  element("#amexMethodOne").click();
  expect(element('#amexOffersReview input[value="shared"]')).toMatchObject({ checked: true });
  element("#amexMethodButton").click();
  element("#amexMethodSmart").click();
  element(".smart-actions .sync-btn").click();
  element(".smart-confirm .sync-btn").click();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    smartReviewId: "check", total: 3, ids: { gold: ["gold"], platinum: ["shared", "platinum"] },
  }));
});

it("walks one offer at a time, retains manual choices on poll and closes a stale confirmation on refresh", () => {
  const { state, update, submit } = setup();
  element("#amexMethodButton").click();
  element("#amexMethodSmart").click();
  element(".smart-actions > button:last-child").click();
  expect(element(".smart-summary").textContent).toContain("1 of 3");
  element('.smart-detail-body [data-focus="gold"]').click();
  expect(element(".smart-summary").textContent).toContain("2 of 3");
  element(".smart-skip").click();
  element(".smart-detail-body .method-option").click();
  expect(element(".smart-summary").textContent).toContain("2 of 3 selected");
  update();
  element(".smart-actions .sync-btn").click();
  state.reviewId = "refreshed";
  update();
  expect(document.querySelector(".smart-confirm[open]")).toBeNull();
  expect(element("#amexMethodValue").textContent).toBe("One card");
  expect(submit).not.toHaveBeenCalled();
});

it("requires confirmation before prioritizing a tracked credit over the higher earn rate", () => {
  const { state, update, submit } = setup();
  const validUntil = Date.now() + 60_000;
  for (const card of state.cards) {
    const offer = card.offers?.find(o => o.id === "shared");
    if (!offer) throw new Error("Missing shared offer");
    offer.evidence = {
      isNextcardPick: true,
      earn: { rate: card.key === "gold" ? 4 : 1, description: "Rewards", unit: "points", basis: "category", validUntil },
      credit: card.key === "gold" ? undefined : { periodKey: "p", name: "Store credit", remainingCents: 2500,
        eligibleCents: 2500, stackable: false, enrollmentSatisfied: false, validUntil },
    };
  }
  update();
  element("#amexMethodButton").click();
  element("#amexMethodSmart").click();
  expect(element(".smart-card").textContent).toContain("Gold");
  element(".smart-card").click();
  expect(element(".smart-credit summary").textContent).toContain("$25.00");
  element(".smart-credit button").click();
  expect(element(".smart-detail-body .method-option").textContent).toContain("Platinum");
  expect(element(".smart-detail-body .method-option").textContent).toContain("$25 available");
  expect(submit).not.toHaveBeenCalled();
});
