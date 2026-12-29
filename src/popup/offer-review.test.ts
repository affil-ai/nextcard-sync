// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { OfferReview } from "./offer-review";
import { selectEligibleOffers } from "../lib/offer-selection";
import type { OfferOperationCard } from "../lib/offer-operation";

const card: OfferOperationCard = {
  key: "one",
  name: "Card",
  lastDigits: "1234",
  availableCount: 2,
  countStatus: "complete",
  offers: [
    {
      id: "a",
      name: "Merchant A",
      value: "10% back",
      details: "Online purchases",
      terms: "Up to $20",
    },
    {
      id: "b",
      name: "Merchant B",
      value: "5% back",
      details: null,
      terms: null,
    },
  ],
};

describe("offer review and issuer selection", () => {
  it("selects all by default, preserves deselections across polling, and activates only chosen IDs", () => {
    const review = new OfferReview();
    const host = document.createElement("div");
    document.body.append(host);
    review.render(host, "run", card, () => {});
    expect(review.selected("run", card)).toEqual(["a", "b"]);
    const disclosure = host.querySelector<HTMLDetailsElement>(".offer-review-row details");
    if (!disclosure) throw new Error("Missing issuer terms");
    expect(disclosure.open).toBe(false);
    const terms = disclosure.querySelector("summary");
    expect(terms?.getAttribute("aria-label")).toContain("Merchant A");
    terms?.click();
    expect(disclosure.open).toBe(true);
    expect(review.selected("run", card)).toEqual(["a", "b"]);
    expect(
      host.querySelector(".offer-review-selection-count")?.textContent,
    ).toBe("All selected");
    const input = host.querySelector("input");
    if (!input) throw new Error("Missing checkbox");
    input.click();
    review.render(host, "run", card, () => {});
    expect(host.querySelector("input")).toBe(input);
    expect(review.selected("run", card)).toEqual(["b"]);
    terms?.focus();
    review.render(host, "run", { ...card, offers: card.offers?.map((offer) => ({ ...offer, terms: "Updated issuer terms" })) }, () => {});
    expect(review.selected("run", card)).toEqual(["b"]);
    expect(host.textContent).toContain("Updated issuer terms");
    expect(document.activeElement).toBe(host.querySelector(".offer-review-row summary"));
    expect(host.querySelector<HTMLDetailsElement>(".offer-review-row details")?.open).toBe(true);
    expect(
      host.querySelector(".offer-review-selection-count")?.textContent,
    ).toBe("1 of 2 selected");
    expect(
      selectEligibleOffers(
        [{ offerId: "a" }, { offerId: "b" }],
        review.selected("run", card),
      ),
    ).toEqual([{ offerId: "b" }]);
    expect(review.selected("different-run", card)).toEqual(["a", "b"]);
    expect(() => selectEligibleOffers([{ offerId: "b" }], ["a"])).toThrow(
      "no longer available",
    );
  });
  it("keeps card choices separate and offers optional select all and clear", () => {
    const review = new OfferReview();
    const host = document.createElement("div");
    document.body.append(host);
    review.render(host, "run", card, () => {});
    host.querySelector("button")?.click();
    expect(review.selected("run", card)).toEqual([]);
    const other = { ...card, key: "two" };
    review.render(host, "run", other, () => {});
    expect(review.selected("run", other)).toEqual(["a", "b"]);
    review.render(host, "run", card, () => {});
    host.querySelector("button")?.click();
    expect(review.selected("run", card)).toEqual(["a", "b"]);
    expect(host.textContent).toContain("Up to $20");
  });

  it("narrows bulk controls to search matches without changing the other selections", () => {
    const review = new OfferReview();
    const host = document.createElement("div");
    const many = { ...card, offers: Array.from({ length: 8 }, (_, index) => ({
      id: String(index), name: `Store ${index}`, value: null, terms: null, details: null,
    })) };
    review.render(host, "run", many, () => {});
    const search = host.querySelector<HTMLInputElement>(".offer-search");
    if (!search) throw new Error("Missing search");
    search.value = "Store 2";
    search.dispatchEvent(new Event("input"));
    host.querySelector("button")?.click();
    expect(review.selected("run", many)).toEqual(["0", "1", "3", "4", "5", "6", "7"]);
    expect(host.querySelectorAll(".offer-review-row:not([hidden])")).toHaveLength(1);
    host.replaceChildren();
    review.render(host, "run", many, () => {});
    expect(host.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(7);
  });
});

it("keeps additional Amex cards accessible without defaulting to them", async () => {
  const { renderOfferPicker } = await import("./offer-picker");
  document.body.innerHTML = "<div><select></select></div>";
  const select = document.querySelector("select");
  if (!select) throw new Error("Missing card select");
  const cards = [{ ...card, key: "employee", name: "Additional Business Expense Card on Business Account" }, card];
  renderOfferPicker("amex", select, cards, "run");
  expect(select.value).toBe("");
  const additional = document.querySelector("details");
  expect(additional?.open).toBe(false);
  expect(document.querySelector(".offer-card-choice strong")?.textContent).toBe("2 offers");
  additional?.querySelector("button")?.click();
  renderOfferPicker("amex", select, cards, "run");
  expect(select.value).toBe("employee");
  expect(document.querySelector(".offer-selected-card")?.textContent).toContain("Additional Business");
  document.querySelector<HTMLButtonElement>(".offer-selected-card button")?.click();
  expect(select.value).toBe("");
  expect(document.querySelector<HTMLElement>(".offer-card-choices")?.hidden).toBe(false);
  document.querySelector<HTMLButtonElement>(".offer-card-choice")?.click();
  renderOfferPicker("amex", select, cards, "new-run");
  expect(select.value).toBe("");
});

it("lets the guide practice on a different card in isolation and resets for replay", async () => {
  const { createOnboardingController } = await import("./onboarding");
  document.body.innerHTML = `<div><select id="exampleCardSelect"></select></div>
    <strong id="exampleCardName"></strong><div id="exampleOfferReview"></div>`;
  const onboardingBtn = document.createElement("button");
  const guide = createOnboardingController({ onboardingBtn, onComplete() {} });
  onboardingBtn.click();
  document.querySelectorAll<HTMLButtonElement>("#exampleOfferCardChoices button")[1]?.click();
  onboardingBtn.click();
  expect(document.getElementById("exampleCardName")?.textContent).toContain("Travel card");
  const checkbox = document.querySelector<HTMLInputElement>("#exampleOfferReview input");
  expect(checkbox?.checked).toBe(true);
  checkbox?.click();
  expect(document.getElementById("exampleOfferReview")?.textContent).toContain("0 of 1 selected");
  guide.reset();
  onboardingBtn.click();
  onboardingBtn.click();
  expect(document.querySelectorAll("#exampleOfferReview input:checked")).toHaveLength(2);
});
