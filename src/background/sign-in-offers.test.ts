import { afterEach, describe, expect, it, vi } from "vitest";
import { createOfferOperationStore } from "./offer-operation-store";
import { createSignInOffers } from "./sign-in-offers";
import { cardSetKey, discoverySettings, reminderInterval, type DiscoveryIssuer, type ObservedCard } from "../lib/offer-discovery";
import { HOUSEHOLD_CONTEXT_STORAGE_KEY, HOUSEHOLD_SELECTED_MEMBER_STORAGE_KEY } from "../lib/household-context";
import { clearAuth, setAuth } from "../lib/auth";

function memory() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (keys: string | string[] | null) => keys === null ? Object.fromEntries(data)
      : Object.fromEntries([keys].flat().filter(k => data.has(k)).map(k => [k, data.get(k)])),
    set: async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) data.set(key, structuredClone(value));
    },
    remove: async (keys: string | string[]) => { for (const key of [keys].flat()) data.delete(key); },
  };
}

const baseline = Date.UTC(2026, 1, 1);
function card(id: string, offers: string[], active: string[] = []): ObservedCard {
  return { id, name: "Card", lastDigits: "0123", offers: offers.map(issuerOfferId => ({
    issuerOfferId, merchantName: "Merchant", offerValue: null, category: null, expirationDate: null,
    rewardType: null, rewardAmount: null, rewardCurrency: null, maxReward: null, minSpend: null,
    merchantUrl: null, merchantLogoUrl: null, redemptionChannel: null,
    status: active.includes(issuerOfferId) ? "enrolled" : "detected",
  })) };
}

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(baseline);
  const local = memory();
  const session = memory();
  const popup = { id: "test", url: "chrome-extension://test/src/popup/popup.html" };
  const tab: chrome.tabs.Tab = { id: 42, index: 0, windowId: 1, active: true, highlighted: true, pinned: false,
    incognito: false, selected: true, discarded: false, autoDiscardable: true, groupId: -1 };
  const state = { valid: true, login: "verified-login", current: "first", cards: [card("one", ["old"])], picks: ["new"] };
  const prompts: Record<string, unknown>[] = [];
  const read = vi.fn(async (): Promise<ObservedCard[] | null> => state.cards);
  const sent = vi.fn(async (_tab: number, message: Record<string, unknown>) => {
    if (message.type === "OFFER_SIGN_IN_PROOF") return state.valid ? { issuer: message.issuer, login: state.login, session: state.current,
      cards: await cardSetKey(message.issuer === "amex" ? "amex" : "chase", state.cards.map(c => c.id)) } : null;
    if (message.type === "READ_SIGN_IN_OFFERS") return read();
    if (message.type === "SHOW_SIGN_IN_OFFERS") prompts.push(message);
    return true;
  });
  const post = vi.fn(async (_url: string, _options: RequestInit) => Response.json({
    ok: true, review: state.cards.flatMap(c => c.offers.map(({ issuerOfferId }) =>
      ({ issuerOfferId, isNextcardPick: state.picks.includes(issuerOfferId) }))),
  }));
  vi.stubGlobal("fetch", post);
  vi.stubGlobal("chrome", {
    runtime: { id: popup.id, getURL: (path: string) => "chrome-extension://test/" + path, getManifest: () => ({ version: "1" }) },
    storage: { local, session }, tabs: { sendMessage: sent, get: async () => tab },
    sidePanel: { open: vi.fn(async () => {}) },
  });
  await setAuth({ name: null, token: "offline", signedInAt: "offline", email: "demo@example.invalid" });
  await local.set({ [HOUSEHOLD_CONTEXT_STORAGE_KEY]: {
    protocolVersion: 2, minimumExtensionVersion: "1", recommendedExtensionVersion: "1",
    accountScopeId: "wallet", contextRevision: "v1", householdActivated: true, primaryMemberId: "owner",
    members: ["owner", "partner"].map(id => ({ id, isPrimary: id === "owner", displayName: id, lifecycleVersion: 1 })),
    capabilities: { householdReads: true, householdWrites: true, memberOfferReads: true, memberOfferWrites: true },
  } });
  const store = createOfferOperationStore();
  let discovery = createSignInOffers(store);
  const start = vi.fn(async () => true);
  const settings = async () => discoverySettings.parse(await discovery.handle({ type: "GET_OFFER_DISCOVERY" }, popup, start));
  const preference = async (edit: Record<string, unknown>) => await discovery.handle({
    type: "SET_OFFER_DISCOVERY", profile: (await settings()).profile, ...edit,
  }, popup, start);
  const manual = async (issuer: DiscoveryIssuer, enabled = true) => {
    const bind = await discovery.manualCheck(issuer, 42, { profile: (await settings()).profile, enabled });
    await bind?.(state.cards.map(card => ({ key: card.id, name: "Card", lastDigits: "0123",
      countStatus: "complete", availableCount: 1, offers: [{ id: "old", name: "Merchant", value: null, terms: null, details: null }] })));
  };
  const event = (issuer: DiscoveryIssuer, type = "OFFER_SIGN_IN", tabId = 42) => discovery.handle({ type, issuer, id: prompts.at(-1)?.id }, {
    id: "test", frameId: 0, tab: { ...tab, id: tabId },
    origin: issuer === "amex" ? "https://global.americanexpress.com" : "https://secure.chase.com",
  }, start);
  const next = (name: string, days = 0) => {
    state.current = name;
    vi.setSystemTime(Date.now() + days * reminderInterval / 7 + 100);
  };
  return { local, state, manual, read, post, sent, prompts, event, preference, settings, start, next, store,
    restart: () => { discovery = createSignInOffers(store); } };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("read-only sign-in discovery", () => {
  it("requires explicit permission, claims a login once across tabs and restarts, and saves active offers separately", async () => {
    const f = await fixture();
    await f.event("amex");
    f.state.cards.push(card("two", []));
    await f.manual("amex", false);
    await f.event("amex");
    expect(f.read).not.toHaveBeenCalled();
    await f.manual("amex");
    await f.event("amex");
    expect(f.read).not.toHaveBeenCalled();
    f.next("second");
    f.state.cards = [card("one", ["old", "active"], ["active"]), card("two", ["active", "old"])];
    f.state.picks = ["old", "active"];
    await Promise.all([f.event("amex"), f.event("amex", "OFFER_SIGN_IN", 43)]);
    f.restart();
    await f.event("amex");
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.post).toHaveBeenCalledTimes(2);
    expect(f.post.mock.calls.every(([url]) => url.endsWith("/extension/v2/offers-detected"))).toBe(true);
    const body = JSON.parse(String(f.post.mock.calls[0][1].body));
    expect(body.memberId).toBe("owner");
    expect(body.automatic).toBe(true);
    expect(body.legacyIssuerCardId).toBeUndefined();
    expect(body.offers.map((o: { status: string }) => o.status)).toEqual(["detected", "enrolled"]);
    expect(body.issuerCardId).toMatch(/^v1:/);
    expect(JSON.parse(String(f.post.mock.calls[1][1].body)).offers).toMatchObject([{ issuerOfferId: "old" }]);
    expect(JSON.stringify(body)).not.toContain(f.state.login);
    expect(f.prompts).toHaveLength(0);
    expect((await f.settings()).banks.find(b => b.issuer === "amex")?.available).toBe(1);
    f.next("third");
    await f.event("amex");
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.start).not.toHaveBeenCalled();
  });

  it("refreshes quietly during a shared cooldown, never repeats dismissed sets, and mutes independently", async () => {
    const f = await fixture();
    f.state.cards.push(card("two", []));
    await f.manual("amex");
    await f.manual("chase");
    f.next("new-login");
    f.state.cards = [card("one", ["old", "ordinary", "new"]), card("two", ["new"])];
    await f.event("amex");
    expect(f.prompts).toMatchObject([{ count: 2, picks: 1 }]);
    await f.event("amex", "DISMISS_SIGN_IN_OFFERS");
    f.restart();
    f.next("chase-login", 2);
    await f.event("chase");
    f.next("later", 6);
    await f.event("amex");
    expect(f.prompts).toHaveLength(1);
    f.next("other");
    f.state.cards = [card("one", ["new-pick"]), card("two", [])];
    f.state.picks = ["new-pick"];
    await f.event("chase");
    expect(f.prompts).toHaveLength(2);
    f.restart();
    await f.event("chase", "REVIEW_SIGN_IN_OFFERS");
    await f.event("chase", "REVIEW_SIGN_IN_OFFERS");
    expect(f.start).toHaveBeenCalledWith("chase");
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.local.data.get("pendingDestination")).toBe("offers");
    await f.preference({ muted: true });
    f.next("muted", 8);
    await f.event("amex");
    expect(f.prompts).toHaveLength(2);
    expect(f.read).toHaveBeenCalledTimes(5);
    expect((await f.settings()).banks.find(b => b.issuer === "amex")?.checkedAt).toBe(Date.now());
  });

  it("does not bind ambiguous identities or transfer the binding to a spouse with matching suffixes", async () => {
    const f = await fixture();
    f.state.valid = false;
    await f.manual("amex");
    expect((await f.settings()).banks.some(bank => bank.enabled)).toBe(false);
    f.state.valid = true;
    await f.manual("amex");
    f.state.login = "spouse";
    f.next("another");
    await f.event("amex");
    expect(f.read).not.toHaveBeenCalled();
    f.state.login = "verified-login";
    await f.local.set({ [HOUSEHOLD_SELECTED_MEMBER_STORAGE_KEY]: "partner" });
    await f.manual("amex");
    expect((await f.settings()).banks.some(bank => bank.enabled)).toBe(false);
    await f.event("amex");
    expect(f.post).not.toHaveBeenCalled();
  });

  it("discards partial, stale and failed checks without advancing the baseline or creating retries", async () => {
    const f = await fixture();
    await f.manual("amex");
    f.next("partial");
    f.read.mockResolvedValueOnce(null);
    await f.event("amex");
    f.state.cards = [card("one", ["new"])];
    for (const response of [Response.json({ ok: true, staleSnapshot: true }), Response.json({}, { status: 503 })]) {
      f.next("failed" + response.status);
      f.post.mockResolvedValueOnce(response);
      await f.event("amex");
    }
    expect(f.post).toHaveBeenCalledTimes(2);
    expect((await f.settings()).banks.find(b => b.issuer === "amex")?.checkedAt).toBe(baseline);
    expect(f.prompts).toHaveLength(0);
    expect([...f.local.data.keys()].some(key => key.startsWith("pendingDetectedOfferSyncs"))).toBe(false);
    f.next("recovered");
    await f.event("amex");
    expect(f.prompts).toHaveLength(1);
  });

  it.each(["revoke", "profile", "sign out", "login", "manual"])("ignores a late listing after %s", async action => {
    const f = await fixture();
    await f.manual("amex");
    f.next("pending");
    f.read.mockImplementationOnce(async () => {
      if (action === "revoke") await f.preference({ issuer: "amex" });
      if (action === "profile") await f.local.set({ [HOUSEHOLD_SELECTED_MEMBER_STORAGE_KEY]: "partner" });
      if (action === "sign out") await clearAuth();
      if (action === "login") f.state.login = "spouse";
      if (action === "manual") await f.manual("amex");
      return [card("one", ["new"])];
    });
    await f.event("amex");
    expect(f.post).not.toHaveBeenCalled();
    expect(f.prompts).toHaveLength(0);
  });

  it("checks a new login arriving during the last read without accepting the old session's offers", async () => {
    const f = await fixture();
    await f.manual("amex");
    f.next("second");
    f.read.mockImplementationOnce(async () => {
      f.next("third");
      await f.event("amex", "OFFER_SIGN_IN", 43);
      return [card("old-card", ["new"])];
    });
    await f.event("amex");
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(f.prompts).toHaveLength(0);
  });

  it("saves all chunks on older servers without inventing picks or accepting incomplete totals", async () => {
    const f = await fixture();
    await f.manual("chase");
    f.next("second");
    f.state.cards = [card("one", Array.from({ length: 11 }, (_, i) => String(i)))];
    const receipt = (n: number) => Response.json({ ok: true, inserted: n, updated: 0,
      debug: { observedDetected: n, observedEnrolled: 0, skippedAlreadyEnrolled: 0 } });
    f.post.mockResolvedValueOnce(receipt(10)).mockResolvedValueOnce(receipt(1));
    await f.event("chase");
    expect(f.post).toHaveBeenCalledTimes(2);
    const checked = Date.now();
    f.next("third");
    f.post.mockResolvedValueOnce(receipt(9));
    await f.event("chase");
    expect((await f.settings()).banks.find(b => b.issuer === "chase")).toMatchObject({ checkedAt: checked, available: 11 });
    expect(f.prompts).toHaveLength(0);
  });

  it("shares an epoch across tabs, changes it after sign-out, and rejects a different set of card IDs", async () => {
    const f = await fixture();
    const epoch = await f.event("amex", "OFFER_LOGIN_EPOCH");
    expect(typeof epoch).toBe("string");
    f.restart();
    expect(await f.event("amex", "OFFER_LOGIN_EPOCH", 43)).toBe(epoch);
    await f.event("amex", "OFFER_LOGIN_BOUNDARY");
    expect(await f.event("amex", "OFFER_LOGIN_EPOCH")).not.toBe(epoch);
    await f.manual("amex");
    f.next("other");
    f.state.cards = [card("other-with-same-suffix", ["new"])];
    await f.event("amex");
    expect(f.read).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it("refuses late detections missing from the server's availability receipt", async () => {
    const f = await fixture();
    await f.manual("amex");
    f.next("after-activation");
    f.state.cards = [card("one", ["new", "already-enrolled"])];
    f.post.mockResolvedValueOnce(Response.json({ ok: true, review: [{ issuerOfferId: "new", isNextcardPick: true }] }));
    await f.event("amex");
    expect(f.prompts).toHaveLength(0);
    expect((await f.settings()).banks.find(b => b.issuer === "amex")?.checkedAt).toBe(baseline);
  });

  it("keeps an existing review in place and cancels a pending save on revocation", async () => {
    const f = await fixture();
    await f.manual("amex");
    const active = await f.store.start("chase");
    f.next("during-review");
    await f.event("amex");
    expect(f.read).not.toHaveBeenCalled();
    await f.store.cancel(active.state.runId, false);
    f.next("after-review");
    f.post.mockImplementationOnce(async (_url, options) => {
      await f.preference({ issuer: "amex" });
      expect(options.signal?.aborted).toBe(true);
      return Response.json({ ok: true });
    });
    await f.event("amex");
    expect(f.post).toHaveBeenCalledOnce();
    expect(f.prompts).toHaveLength(0);
    expect((await f.settings()).banks.find(bank => bank.issuer === "amex")?.enabled).toBe(false);
  });
});
