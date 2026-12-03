// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let listener: (message: Record<string, unknown>, sender: unknown, reply: (value: unknown) => void) => boolean | undefined;
const request = vi.fn();
const sendMessage = vi.fn((message: Record<string, unknown>, callback?: (value: unknown) => void) => {
  if (callback) callback(request(message));
  return Promise.resolve({ ok: true });
});
const accounts = { creditCardAccount: { accountDetails: [
  { accountId: "one", accountStatus: "ACTIVE", productName: "Card", displayAccountNumber: "1234" },
] } };
const response = (data: unknown, status = 200) => ({ status, data });

beforeEach(async () => {
  vi.resetModules(); request.mockReset(); sendMessage.mockReset();
  sendMessage.mockImplementation((message, callback) => {
    if (callback) callback(request(message));
    return Promise.resolve({ ok: true });
  });
  vi.stubGlobal("chrome", { runtime: { id: "extension", lastError: null, sendMessage, onMessage: {
    addListener: (callback: typeof listener) => { listener = callback; },
  } } });
  await import("./citi-offers");
});

afterEach(() => {
  listener({ type: "CITI_OFFERS_STOP", runId: "run" }, {}, () => {});
});

function discover(): Promise<unknown> {
  return new Promise(resolve => listener({ type: "CITI_OFFERS_DISCOVER", runId: "run" }, {}, resolve));
}

describe("Citi discovery and activation reads", () => {
  it("accepts explicit empty offer lists", async () => {
    request.mockReturnValueOnce(response(accounts)).mockReturnValueOnce(response({ merchantOffers: [] }));
    expect(await discover()).toMatchObject({ offerCounts: { one: 0 }, offersByCard: { one: [] } });
  });

  it.each([0, 401, 403, 500])("does not turn HTTP %s into zero offers", async status => {
    request.mockReturnValueOnce(response(accounts)).mockReturnValueOnce(response(null, status));
    expect(await discover()).toMatchObject({ cards: [], error: status === 401 || status === 403 ? "session_expired" : "request_failed" });
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_DETECTED" }));
  });

  it.each([null, {}, { merchantOffers: null }, { merchantOffers: [{}] }, { merchantOffers: [{ offers: [null] }] }])(
    "reports malformed offer payload %j", async payload => {
      request.mockReturnValueOnce(response(accounts)).mockReturnValueOnce(response(payload));
      expect(await discover()).toMatchObject({ cards: [], error: "invalid_response" });
    },
  );

  it.each([null, {}, { creditCardAccount: { accountDetails: [null] } }])("reports malformed account payload %j", async payload => {
    request.mockReturnValueOnce(response(payload));
    expect(await discover()).toMatchObject({ cards: [], error: "invalid_response" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reports an expired account session rather than no cards", async () => {
    request.mockReturnValueOnce(response(null, 401));
    expect(await discover()).toMatchObject({ error: "session_expired" });
  });

  it("ends a hung background request with a failure", async () => {
    vi.useFakeTimers();
    try {
      sendMessage.mockImplementationOnce(() => Promise.resolve({ ok: true }));
      const result = discover();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toMatchObject({ cards: [], error: "request_failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves genuine empty accounts", async () => {
    request.mockReturnValueOnce(response({ creditCardAccount: { accountDetails: [] } }));
    expect(await discover()).toMatchObject({ cards: [], error: "no_cards" });
  });

  it("fails activation when its fresh offer read fails instead of completing with zero offers", async () => {
    request.mockReturnValueOnce(response(null, 401));
    listener({ type: "CITI_OFFERS_RUN", runId: "run", selectedCardKeys: ["one"], cards: [{ id: "one", name: "Card" }] }, {}, () => {});
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "CITI_OFFERS_COMPLETE", error: "Sign in to Citi again, then check offers.",
    })));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("lists valid offers, deduplicates categories, and activates only selected offers", async () => {
    const offer = { offerId: "chosen", merchantName: "Merchant", enrollmentStatus: "AVAILABLE" };
    const listing = { merchantOffers: [{ offers: [offer, { ...offer, offerId: "other" }] }, { offers: [offer] }] };
    request.mockImplementation((message: { url: string }) => {
      if (message.url.endsWith("accountDetails")) return response(accounts);
      if (message.url.endsWith("retrieve")) return response(listing);
      if (message.url.endsWith("enrollMerchantOffer")) return response({ enrollmentId: "enrolled" });
      return response(null, 500);
    });
    expect(await discover()).toMatchObject({ offerCounts: { one: 2 } });
    listener({ type: "CITI_OFFERS_RUN", runId: "run", selectedCardKeys: ["one"], cards: [{ id: "one", name: "Card" }], selectedOfferIdsByCard: { one: ["chosen"] } }, {}, () => {});
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_COMPLETE", added: 1, failed: 0 })));
    const enrollments = request.mock.calls.filter(([message]) => message.url.endsWith("enrollMerchantOffer"));
    expect(enrollments).toHaveLength(1);
    expect(enrollments[0][0]).toMatchObject({ body: JSON.stringify({ offerId: "chosen", accountId: "one" }) });
  });
});


it("keeps personal-card offers when a business-card request fails, with failed cards unavailable rather than empty", async () => {
  const mixedAccounts = { creditCardAccount: { accountDetails: [
    { accountId: "business", accountStatus: "ACTIVE", productName: "Business card" },
    { accountId: "personal-one", accountStatus: "ACTIVE", productName: "Personal card one" },
    { accountId: "personal-two", accountStatus: "ACTIVE", productName: "Personal card two" },
  ] } };
  request.mockReturnValueOnce(response(mixedAccounts))
    .mockReturnValueOnce(response({ code: "serverUnavailable", failureCode: "INTERNAL_SERVER_ERROR" }, 500))
    .mockReturnValueOnce(response({ merchantOffers: [{ offers: [
      { offerId: "available", merchantName: "Merchant", offerStatus: "AVAILABLE" },
      { offerId: "enrolled", merchantName: "Merchant", offerStatus: "ENROLLED" },
    ] }] }))
    .mockReturnValueOnce(response({ merchantOffers: [] }));
  const result = await discover();
  expect(result).toMatchObject({
    cards: [{ id: "personal-one" }, { id: "personal-two" }, { id: "business" }],
    offerCounts: { "personal-one": 1, "personal-two": 0 },
    offersByCard: { "personal-one": [{ id: "available" }], "personal-two": [] },
  });
  expect(result).not.toHaveProperty("offerCounts.business");
  expect(result).not.toHaveProperty("offersByCard.business");
  expect(result).not.toHaveProperty("error", "request_failed");
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "CITI_OFFERS_DETECTED", accountId: "personal-one", detectedOffers: expect.any(Array),
  }));
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_DETECTED", accountId: "business" }));
});


const detailedOffer = { offerId: "coffee", merchantName: "Coffee", offerTitle: "$5 Back", offerDiscountType: "ABSOLUTE", offerEndDate: "Nov 30, 2026", offerStatus: "AVAILABLE" };
const detailedListing = { merchantOffers: [{ offers: [detailedOffer] }] };
const coffeeDetails = {
  MerchantOfferDetails: {
    offerId: "coffee", websiteUrl: "https://coffee.example/gift",
    merchantOfferText: [
      { languagePreference: "SPANISH", termsAndConditionsText: "Spanish terms" },
      { languagePreference: "ENGLISH", offerDescription: "<p>Earn $5 on $25.</p>", offerLongDescription: "<p>Online gift cards only.</p>", termsAndConditionsText: "<p>Up to 3 redemptions.</p><script>bad()</script><p>No in-store purchases.</p>" },
    ],
  },
};

function mockCoffeeRequests(details: unknown = coffeeDetails) {
  request.mockImplementation((message: { url: string }) => {
    if (message.url.endsWith("accountDetails")) return response(accounts);
    if (message.url.endsWith("retrieve")) return response(detailedListing);
    if (message.url.endsWith("offerDetails")) return response(details);
    if (message.url.endsWith("enrollMerchantOffer")) return response({ enrollmentId: "enrolled" });
    return response(null, 500);
  });
}

it("captures card-scoped English offer details for preview, discovery sync, and enrollment sync", async () => {
  mockCoffeeRequests();
  const copy = { detailsText: "Earn $5 on $25.\n\nOnline gift cards only.", termsText: "Up to 3 redemptions.\n\nNo in-store purchases." };
  expect(await discover()).toMatchObject({ offerCounts: { one: 1 }, offersByCard: { one: [{ id: "coffee", details: null, terms: null }] } });
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_DETECTED", detectedOffers: [expect.objectContaining({ ...copy, merchantUrl: "https://coffee.example/gift" })], reviewOffers: [expect.objectContaining({ details: copy.detailsText, terms: copy.termsText })] })));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: expect.stringContaining("geolocation/merchantOffers/offerDetails"), body: JSON.stringify({ accountId: "one", offerId: "coffee" }) }));
  listener({ type: "CITI_OFFERS_RUN", runId: "run", selectedCardKeys: ["one"], cards: [{ id: "one", name: "Card" }], selectedOfferIdsByCard: { one: ["coffee"] } }, {}, () => {});
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_COMPLETE", added: 1, enrolledByCard: [expect.objectContaining({ enrolledOffers: [expect.objectContaining(copy)] })] })));
  expect(request.mock.calls.filter(([message]) => message.url.endsWith("offerDetails"))).toHaveLength(1);
});

it.each([null, {}, { MerchantOfferDetails: { ...coffeeDetails.MerchantOfferDetails, offerId: "different-offer" } }])("keeps valid listed offers and retries missing or mismatched details: %j", async payload => {
  mockCoffeeRequests(payload);
  expect(await discover()).toMatchObject({ offerCounts: { one: 1 }, offersByCard: { one: [{ id: "coffee", details: null, terms: null }] } });
  mockCoffeeRequests();
  await discover();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "CITI_OFFERS_DETECTED", detectedOffers: [expect.objectContaining({ issuerOfferId: "coffee", termsText: expect.stringContaining("3 redemptions") })],
  })));
});

it("a failed detail request leaves offers activatable and does not poison later detail reads", async () => {
  mockCoffeeRequests();
  const implementation = request.getMockImplementation();
  if (!implementation) throw new Error("Missing mock implementation");
  request.mockImplementation((message: { url: string }) => message.url.endsWith("offerDetails") ? response(null, 500) : implementation(message));
  expect(await discover()).toMatchObject({ offerCounts: { one: 1 }, offersByCard: { one: [{ id: "coffee", terms: null }] } });
  listener({ type: "CITI_OFFERS_RUN", runId: "run", selectedCardKeys: ["one"], cards: [{ id: "one", name: "Card" }], selectedOfferIdsByCard: { one: ["coffee"] } }, {}, () => {});
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_COMPLETE", added: 1, failed: 0 })));
  mockCoffeeRequests();
  await discover();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "CITI_OFFERS_DETECTED", detectedOffers: [expect.objectContaining({ termsText: expect.stringContaining("3 redemptions") })],
  })));
});

it("limits concurrent detail requests and does not share card-targeted terms across accounts", async () => {
  const offers = Array.from({ length: 4 }, (_, index) => ({ ...detailedOffer, offerId: `offer-${index}` }));
  const multipleAccounts = { creditCardAccount: { accountDetails: [
    { accountId: "one", accountStatus: "ACTIVE", productName: "One" },
    { accountId: "two", accountStatus: "ACTIVE", productName: "Two" },
  ] } };
  const waiting: Array<() => void> = [];
  sendMessage.mockImplementation((message, callback) => {
    if (message.type !== "CITI_OFFERS_FETCH") return Promise.resolve({ ok: true });
    if (String(message.url).endsWith("accountDetails")) callback?.(response(multipleAccounts));
    else if (String(message.url).endsWith("retrieve")) callback?.(response({ merchantOffers: [{ offers }] }));
    else {
      const { accountId, offerId } = JSON.parse(String(message.body));
      waiting.push(() => callback?.(response({ MerchantOfferDetails: { offerId, merchantOfferText: [{ languagePreference: "ENGLISH", termsAndConditionsText: `Terms for ${accountId}` }] } })));
    }
    return Promise.resolve({ ok: true });
  });
  const result = discover();
  await vi.waitFor(() => expect(waiting).toHaveLength(3));
  for (let offset = 0; offset < 8;) {
    const batch = waiting.splice(0); offset += batch.length; batch.forEach(resolve => resolve());
    if (offset < 8) await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    expect(waiting.length).toBeLessThanOrEqual(3);
  }
  expect(await result).toMatchObject({ offerCounts: { one: 4, two: 4 } });
  for (const accountId of ["one", "two"]) await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_DETECTED", accountId, detectedOffers: expect.arrayContaining([expect.objectContaining({ termsText: `Terms for ${accountId}` })]) })));
});


it("stops optional detail fetching on rate limits while preserving every listed offer", async () => {
  const offers = Array.from({ length: 10 }, (_, index) => ({ ...detailedOffer, offerId: `offer-${index}` }));
  request.mockImplementation((message: { url: string }) => {
    if (message.url.endsWith("accountDetails")) return response(accounts);
    if (message.url.endsWith("retrieve")) return response({ merchantOffers: [{ offers }] });
    return response(null, 429);
  });
  expect(await discover()).toMatchObject({ offerCounts: { one: 10 } });
  await vi.waitFor(() => expect(request.mock.calls.filter(([message]) => message.url.endsWith("offerDetails"))).toHaveLength(3));
});

it("returns cards before detail reads finish and cancels background enrichment", async () => {
  const offers = Array.from({ length: 5 }, (_, index) => ({ ...detailedOffer, offerId: `offer-${index}` }));
  const pending: Array<() => void> = [];
  sendMessage.mockImplementation((message, callback) => {
    if (message.type !== "CITI_OFFERS_FETCH") return Promise.resolve({ ok: true });
    if (String(message.url).endsWith("accountDetails")) callback?.(response(accounts));
    else if (String(message.url).endsWith("retrieve")) callback?.(response({ merchantOffers: [{ offers }] }));
    else pending.push(() => callback?.(response(null, 500)));
    return Promise.resolve({ ok: true });
  });
  const result = discover();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  expect(await result).toMatchObject({ offerCounts: { one: 5 } });
  listener({ type: "CITI_OFFERS_STOP", runId: "run" }, {}, () => {});
  pending.forEach(resolve => resolve());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_DETECTED", reviewOffers: expect.any(Array) }));
  expect(pending).toHaveLength(3);
});

it("activates offers while optional detail requests are still pending", async () => {
  const pending: Array<() => void> = [];
  sendMessage.mockImplementation((message, callback) => {
    if (message.type !== "CITI_OFFERS_FETCH") return Promise.resolve({ ok: true });
    const url = String(message.url);
    if (url.endsWith("accountDetails")) callback?.(response(accounts));
    else if (url.endsWith("retrieve")) callback?.(response(detailedListing));
    else if (url.endsWith("enrollMerchantOffer")) callback?.(response({ enrollmentId: "enrolled" }));
    else pending.push(() => callback?.(response(coffeeDetails)));
    return Promise.resolve({ ok: true });
  });
  expect(await discover()).toMatchObject({ offerCounts: { one: 1 } });
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  listener({ type: "CITI_OFFERS_RUN", runId: "run", selectedCardKeys: ["one"], cards: [{ id: "one", name: "Card" }], selectedOfferIdsByCard: { one: ["coffee"] } }, {}, () => {});
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_COMPLETE", added: 1, failed: 0 })));
  expect(pending).toHaveLength(1);
  pending.forEach(resolve => resolve());
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "CITI_OFFERS_DETECTED", detectedOffers: [expect.objectContaining({ termsText: expect.stringContaining("3 redemptions") })] })));
});
