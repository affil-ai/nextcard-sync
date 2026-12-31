// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://global.americanexpress.com/offers"}
import { webcrypto } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { verifiedSession } from "../lib/offer-discovery";

type Message = Record<string, unknown>;
type Listener = (message: Message, sender: { id: string }, reply: (value: unknown) => void) => unknown;

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.unstubAllGlobals();
});

it("connects a real Amex content script to read-only discovery, preflight and a single confirmed submission", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const listeners: Listener[] = [];
  const submitted: Message[] = [];
  const complete = vi.fn();
  const cards = ["CARDONE12345", "CARDTWO12345"];
  const sendMessage = vi.fn(async (message: Message, reply?: (value: unknown) => void) => {
    if (message.type === "OFFER_LOGIN_EPOCH") return "login";
    if (message.type === "AMEX_OFFERS_READ_PRODUCTS") reply?.({ products: cards.map(id => ({ id, description: id })) });
    if (message.type === "AMEX_OFFERS_FETCH") {
      const body = JSON.parse(String(message.body));
      const active = submitted.some(entry => entry.cardId === body.accountNumberProxy);
      const status = active ? "ENROLLED" : "ELIGIBLE";
      if (body.offerPage) {
        const list = body.offerPage === "page1" ? [{ offerId: "one", title: "Store", offerType: "MERCHANT",
          enrollmentDetails: { status } }] : [];
        reply?.({ status: 200, data: {
          recommendedOffers: { offersList: { [body.offerPage]: active ? [] : list } },
          addedToCard: { offersList: { [body.offerPage]: active ? list : [] } },
        } });
      } else reply?.({ status: 200, data: { offers: [{ id: "one", name: "Store", type: "MERCHANT", status }] } });
    }
    if (message.type === "AMEX_OFFERS_PLAN_CURRENT") return true;
    if (message.type === "AMEX_OFFERS_PLAN_SUBMIT") {
      submitted.push(message);
      return "added";
    }
    if (message.type === "AMEX_OFFERS_COMPLETE") complete(message);
  });
  vi.stubGlobal("chrome", { runtime: { id: "test", sendMessage, onMessage: { addListener: (fn: Listener) => listeners.push(fn) } } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("")));
  await import("./amex-offers");
  const request = (message: Message) => new Promise<unknown>(resolve => {
    for (const listener of listeners) listener(message, { id: "test" }, resolve);
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledWith({ type: "OFFER_SIGN_IN", issuer: "amex" });
  const session = verifiedSession.parse(await request({ type: "OFFER_SIGN_IN_PROOF", issuer: "amex" }));
  expect(JSON.stringify(session)).not.toContain(cards[0]);
  expect(await request({ type: "READ_SIGN_IN_OFFERS", session })).toMatchObject(
    cards.map(id => ({ id, offers: [{ issuerOfferId: "one", status: "detected" }] })));
  const review = { runId: "run", reviewId: "check" };
  expect(await request({ type: "AMEX_OFFERS_DISCOVER", ...review })).toMatchObject({
    offerCounts: { [cards[0]]: 1, [cards[1]]: 1 },
  });
  const grant = await request({ type: "AMEX_OFFERS_VALIDATE_PLAN", ...review, selection: { [cards[1]]: ["one"] } });
  if (!grant || typeof grant !== "object" || !("planId" in grant) || typeof grant.planId !== "string") throw Error("Missing plan");
  expect(submitted).toHaveLength(0);
  const apply = { type: "AMEX_OFFERS_APPLY_PLAN", ...review, planId: grant.planId };
  expect(await request(apply)).toEqual({ ok: true });
  expect(await request(apply)).toMatchObject({ ok: false });
  await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(expect.objectContaining({ added: 1, failed: 0 })));
  expect(submitted).toEqual([{ type: "AMEX_OFFERS_PLAN_SUBMIT", ...review, cardId: cards[1], offerId: "one" }]);
});
