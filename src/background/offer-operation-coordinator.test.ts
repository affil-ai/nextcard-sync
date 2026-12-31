import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOfferOperationCoordinator } from "./offer-operation-coordinator";
import { createOfferOperationStore } from "./offer-operation-store";

const storage = new Map<string, unknown>();
const session = new Map<string, unknown>();
const getTab = vi.fn();
const removeTab = vi.fn();
const sendMessage = vi.fn();
const createTab = vi.fn();
const updateTab = vi.fn();

beforeEach(() => {
  storage.clear();
  session.clear();
  getTab.mockReset();
  removeTab.mockReset().mockResolvedValue(undefined);
  sendMessage.mockReset();
  createTab.mockReset();
  updateTab.mockReset();
  getTab.mockResolvedValue({
    id: 42,
    url: "https://secure.chase.com/web/auth/dashboard",
    status: "complete",
  });
  sendMessage.mockImplementation(
    (_tabId: number, _message: unknown, callback: (response: unknown) => void) => {
      callback({ ok: true });
    },
  );
  vi.stubGlobal("chrome", {
    runtime: { lastError: null },
    storage: {
      session: {
        get: async (keys: string[]) => Object.fromEntries(keys.map((key) => [key, session.get(key)])),
        set: async (values: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(values)) session.set(key, value);
        },
      },
      local: {
        get: vi.fn(async (key: string) => ({ [key]: storage.get(key) })),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(values)) storage.set(key, value);
        }),
        remove: vi.fn(async (key: string) => storage.delete(key)),
      },
    },
    tabs: {
      get: getTab,
      remove: removeTab,
      sendMessage,
      create: createTab,
      update: updateTab,
      onUpdated: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  });
});

async function readyChase() {
  const store = createOfferOperationStore();
  const started = await store.start("chase");
  await store.patch(started.state.runId, {
    phase: "checking",
    ownedTabId: 42,
  });
  await store.markReady(started.state.runId, [
    {
      key: "card-id-1",
      name: "Sapphire",
      lastDigits: "1234",
      availableCount: 18,
      countStatus: "complete",
    },
    {
      key: "card-id-2",
      name: "Freedom",
      lastDigits: "5678",
      availableCount: 12,
      countStatus: "complete",
    },
  ]);
  return { store, runId: started.state.runId };
}

async function readyAmex() {
  const store = createOfferOperationStore();
  const started = await store.start("amex");
  await store.patch(started.state.runId, {
    phase: "checking",
    ownedTabId: 42,
  });
  await store.markReady(started.state.runId, [
    {
      key: "amex-card-1",
      name: "Platinum",
      lastDigits: "1002",
      availableCount: 29,
      countStatus: "complete",
      sharedOfferCount: 4,
    },
    {
      key: "amex-card-2",
      name: "Blue Business Plus",
      lastDigits: "2002",
      availableCount: 72,
      countStatus: "complete",
      sharedOfferCount: 4,
    },
  ]);
  getTab.mockResolvedValue({
    id: 42,
    url: "https://global.americanexpress.com/offers",
    status: "complete",
  });
  return { store, runId: started.state.runId };
}

describe("offer operation coordinator", () => {
  it("does not open an issuer when the account scope is unavailable", async () => {
    const store = createOfferOperationStore();
    const coordinator = createOfferOperationCoordinator(store, async () => null);

    await expect(coordinator.startCheck("chase")).resolves.toEqual({
      ok: false,
      error: "account_scope_unavailable",
    });
    expect(createTab).not.toHaveBeenCalled();
    expect((await store.getSnapshot()).active).toBeNull();
  });

  it("keeps legacy offer checks available for ordinary accounts", async () => {
    const store = createOfferOperationStore();
    createTab.mockResolvedValue({ id: 42 });
    const coordinator = createOfferOperationCoordinator(
      store,
      async () => null,
      async () => true,
    );

    const result = await coordinator.startCheck("chase");

    expect(result.ok).toBe(true);
    expect((await store.getSnapshot()).active?.scope).toBeNull();
    expect(createTab).toHaveBeenCalledOnce();
  });

  it("blocks enrollment when the frozen household revision changed", async () => {
    const scope = {
      accountScopeId: "account-a",
      memberId: "member-a",
      memberDisplayName: "Vishal",
      memberLifecycleVersion: 1,
      contextRevision: "revision-1",
    };
    const store = createOfferOperationStore();
    const started = await store.start("chase", scope);
    await store.patch(started.state.runId, {
      phase: "checking",
      ownedTabId: 42,
    });
    await store.markReady(started.state.runId, [{
      key: "card-id-1",
      name: "Sapphire",
      lastDigits: "1234",
      availableCount: 18,
      countStatus: "complete",
    }]);
    const coordinator = createOfferOperationCoordinator(
      store,
      async () => ({ ...scope, contextRevision: "revision-2" }),
    );

    await expect(coordinator.startEnrollment(
      started.state.runId,
      ["card-id-1"],
      18,
    )).resolves.toEqual({ ok: false, error: "stale_offer_operation" });
    expect(sendMessage).not.toHaveBeenCalled();
    expect((await store.getSnapshot()).history.chase?.phase).toBe("interrupted");
  });

  it("validates and records enrollment before sending the issuer command", async () => {
    const { store, runId } = await readyChase();
    const coordinator = createOfferOperationCoordinator(store);
    const result = await coordinator.startEnrollment(runId, ["card-id-1"], 18);
    expect(result.ok).toBe(true);
    expect((await store.getSnapshot()).active?.phase).toBe("adding");
    expect(sendMessage).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        type: "CHASE_OFFERS_RUN",
        runId,
        cardId: "card-id-1",
      }),
      expect.any(Function),
    );
  });

  it("rejects stale enrollment without messaging the issuer", async () => {
    const { store, runId } = await readyChase();
    await store.patch(runId, {
      checkedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
    });
    const coordinator = createOfferOperationCoordinator(store);
    const result = await coordinator.startEnrollment(runId, ["card-id-1"], 18);
    expect(result.ok).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("passes every selected Chase card to a bulk enrollment", async () => {
    const { store, runId } = await readyChase();
    const coordinator = createOfferOperationCoordinator(store);

    const result = await coordinator.startEnrollment(
      runId,
      ["card-id-1", "card-id-2"],
      30,
    );

    expect(result.ok).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        type: "CHASE_OFFERS_RUN",
        selectedCardKeys: ["card-id-1", "card-id-2"],
        expectedTotal: 30,
      }),
      expect.any(Function),
    );
    expect((await store.getSnapshot()).active?.selectedCardKeys).toEqual([
      "card-id-1",
      "card-id-2",
    ]);
  });

  it("requires a fresh Amex preflight before multi-card enrollment", async () => {
    const { store, runId } = await readyAmex();
    sendMessage.mockImplementation(
      (
        _tabId: number,
        message: unknown,
        callback: (response: unknown) => void,
      ) => {
        if ((message as { type?: string }).type === "AMEX_OFFERS_SHARED_PREFLIGHT") {
          callback({
            ok: true,
            preflightId: "preflight-1",
            matchingOfferCount: 4,
          });
          return;
        }
        callback({ ok: true });
      },
    );
    const coordinator = createOfferOperationCoordinator(store);
    const result = await coordinator.startEnrollment(
      runId,
      ["amex-card-1"],
      29,
      { addMatchingOffersAcrossCards: true },
    );

    expect(result.ok).toBe(true);
    expect(sendMessage.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      type: "AMEX_OFFERS_SHARED_PREFLIGHT",
      cardId: "amex-card-1",
    }));
    expect(sendMessage.mock.calls[1]?.[1]).toEqual(expect.objectContaining({
      type: "AMEX_OFFERS_RUN",
      addMatchingOffersAcrossCards: true,
      sharedPreflightId: "preflight-1",
    }));
  });

  it("does not begin Amex multi-card enrollment when no shared match remains", async () => {
    const { store, runId } = await readyAmex();
    sendMessage.mockImplementation(
      (
        _tabId: number,
        _message: unknown,
        callback: (response: unknown) => void,
      ) => {
        callback({ ok: true, preflightId: "preflight-1", matchingOfferCount: 0 });
      },
    );
    const coordinator = createOfferOperationCoordinator(store);
    const result = await coordinator.startEnrollment(
      runId,
      ["amex-card-1"],
      29,
      { addMatchingOffersAcrossCards: true },
    );

    expect(result).toEqual({ ok: false, error: "no_matching_offers" });
    expect((await store.getSnapshot()).active?.phase).toBe("ready_to_add");
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("requests a run-scoped stop without closing an adding tab", async () => {
    const { store, runId } = await readyChase();
    const coordinator = createOfferOperationCoordinator(store);
    await coordinator.startEnrollment(runId, ["card-id-1"], 18);
    await coordinator.cancel(runId);
    expect(sendMessage).toHaveBeenLastCalledWith(
      42,
      { type: "CHASE_OFFERS_STOP", runId },
      expect.any(Function),
    );
    expect(removeTab).not.toHaveBeenCalled();
    expect((await store.getSnapshot()).active?.cancelled).toBe(true);
  });

  it("refreshes a ready result through the owned issuer tab", async () => {
    vi.useFakeTimers();

    try {
      const { store, runId } = await readyChase();
      sendMessage.mockImplementation(
        (
          _tabId: number,
          message: unknown,
          callback: (response: unknown) => void,
        ) => {
          if ((message as { type?: string }).type === "CHASE_OFFERS_DISCOVER") {
            callback({
              cards: [{
                id: "card-id-1",
                name: "Sapphire",
                lastDigits: "1234",
              }],
              offerCounts: { "card-id-1": 20 },
            });
            return;
          }

          callback({ ok: true });
        },
      );

      const coordinator = createOfferOperationCoordinator(store);
      const result = await coordinator.refreshCheck(runId);

      expect(result.ok).toBe(true);
      expect((await store.getSnapshot()).active?.phase).toBe("checking");

      await vi.runAllTimersAsync();

      expect(sendMessage).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          type: "CHASE_OFFERS_DISCOVER",
          runId,
        }),
        expect.any(Function),
      );
      expect((await store.getSnapshot()).active?.phase).toBe("ready_to_add");
      expect(
        (await store.getSnapshot()).active?.cards[0]?.availableCount,
      ).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("clears an old account even when its issuer tab never responds or closes", async () => {
  const { store, runId } = await readyChase();
  await store.patch(runId, { phase: "adding" });
  sendMessage.mockImplementation(() => {});
  removeTab.mockImplementation(() => new Promise(() => {}));
  const coordinator = createOfferOperationCoordinator(store);
  await coordinator.clearAccountState();
  expect((await store.getSnapshot()).active).toBeNull();
  expect(storage.has("nextcard_offer_operation_snapshot_v1")).toBe(false);
});

describe("explicit offer selection", () => {
  it("validates offer ownership and passes the chosen IDs to the issuer", async () => {
    const { store, runId } = await readyChase();
    const snapshot = await store.getSnapshot();
    await store.markReady(runId, snapshot.active?.cards.map((card) => ({ ...card,
      offers: [{ id: `${card.key}-offer`, name: "Merchant", value: "10%", details: null, terms: null }],
    })) ?? []);
    const coordinator = createOfferOperationCoordinator(store);
    expect(await coordinator.startEnrollment(runId, ["card-id-1"], 1, {
      selectedOfferIdsByCard: { "card-id-1": ["card-id-2-offer"] },
    })).toMatchObject({ ok: false, error: "invalid_offer_selection" });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(await coordinator.startEnrollment(runId, ["card-id-1"], 1, {
      selectedOfferIdsByCard: { "card-id-1": ["card-id-1-offer"] },
    })).toMatchObject({ ok: true });
    expect(sendMessage).toHaveBeenCalledWith(42, expect.objectContaining({
      selectedCardKeys: ["card-id-1"], selectedOfferIdsByCard: { "card-id-1": ["card-id-1-offer"] },
    }), expect.any(Function));
  });
});

it("blocks another bank's checks and activation while the portal engine owns a run", async () => {
  const { store, runId } = await readyChase();
  const coordinator = createOfferOperationCoordinator(store, undefined, undefined, () => true);
  expect(await coordinator.startCheck("amex")).toMatchObject({ ok: false, error: "another_offer_run_active" });
  expect(await coordinator.startEnrollment(runId, ["card-id-1"], 1)).toMatchObject({ ok: false, error: "another_offer_run_active" });
  expect(await coordinator.refreshCheck(runId)).toMatchObject({ ok: false, error: "another_offer_run_active" });
  expect((await store.getSnapshot()).active?.phase).toBe("ready_to_add");
  expect(createTab).not.toHaveBeenCalled();
  expect(sendMessage).not.toHaveBeenCalled();
});

it.each([
  ["session_expired", "Sign in to Citi again, then check offers."],
  ["request_failed", "Citi could not return your offers. Try checking again."],
  ["invalid_response", "Citi returned an unexpected response. Try checking again."],
])("surfaces Citi %s without presenting an empty offer review", async (code, message) => {
  vi.useFakeTimers();
  try {
    getTab.mockResolvedValue({ id: 42, url: "https://online.citi.com/US/ag/products-offers/merchantoffers", status: "complete" });
    sendMessage.mockImplementation((_tabId: number, _message: unknown, callback: (response: unknown) => void) => callback({ cards: [], error: code }));
    const store = createOfferOperationStore();
    const started = await store.start("citi");
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    const coordinator = createOfferOperationCoordinator(store);
    await coordinator.resume();
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await store.getSnapshot()).history.citi).toMatchObject({ phase: "failed", error: message, cards: [] });
    expect((await store.getSnapshot()).active).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["https://citi.com", "https://www.citi.com"])("waits through the %s login redirect and resumes in the same tab", async origin => {
  vi.useFakeTimers();
  try {
    getTab.mockResolvedValue({ id: 42, url: `${origin}/login?nextRoute=products-offers%2Fmerchantoffers`, status: "complete" });
    const store = createOfferOperationStore();
    const started = await store.start("citi");
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    const coordinator = createOfferOperationCoordinator(store);
    await coordinator.resume();
    await vi.advanceTimersByTimeAsync(61_500);
    expect((await store.getSnapshot()).active).toMatchObject({ phase: "waiting_for_login", ownedTabId: 42, error: null });
    expect(sendMessage).not.toHaveBeenCalled();
    getTab.mockResolvedValue({ id: 42, url: "https://online.citi.com/US/ag/products-offers/merchantoffers", status: "complete" });
    sendMessage.mockImplementation((_id: number, _message: unknown, reply: (response: unknown) => void) => reply({ cards: [{ id: "card", name: "Citi card" }], offerCounts: { card: 2 } }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await store.getSnapshot()).active).toMatchObject({ phase: "ready_to_add", ownedTabId: 42, cards: [{ key: "card", availableCount: 2 }] });
    expect(sendMessage).toHaveBeenCalledWith(42, expect.objectContaining({ type: "CITI_OFFERS_DISCOVER" }), expect.any(Function));
  } finally {
    vi.useRealTimers();
  }
});

it("still interrupts Citi discovery when the owned tab leaves Citi", async () => {
  vi.useFakeTimers();
  try {
    getTab.mockResolvedValue({ id: 42, url: "https://example.com/login", status: "complete" });
    const store = createOfferOperationStore();
    const started = await store.start("citi");
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    await createOfferOperationCoordinator(store).resume();
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await store.getSnapshot()).history.citi).toMatchObject({ phase: "interrupted", error: "The issuer tab is no longer available." });
    expect(sendMessage).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { issuer: "citi", url: "https://citi.com/login" },
  { issuer: "chase", url: "https://secure05a.chase.com/web/auth/dashboard" },
  { issuer: "amex", url: "https://global.americanexpress.com/offers" },
  { issuer: "capitalone", url: "https://myaccounts.capitalone.com/accountSummary" },
] satisfies { issuer: import("../lib/offer-operation").OfferIssuer; url: string }[])("reuses the same $issuer tab after review without navigating it", async ({ issuer, url }) => {
  vi.useFakeTimers();
  try {
    const tab = { id: 42, url, status: "complete" };
    getTab.mockResolvedValue(tab);
    updateTab.mockResolvedValue(tab);
    const store = createOfferOperationStore();
    const previous = await store.start(issuer);
    await store.patch(previous.state.runId, { phase: "checking", ownedTabId: 42 });
    await store.markReady(previous.state.runId, []);
    await store.finishReview(previous.state.runId);
    // Simulate a service worker wake within the same browser session.
    const coordinator = createOfferOperationCoordinator(createOfferOperationStore());
    expect(await coordinator.startCheck(issuer)).toMatchObject({ ok: true, state: { ownedTabId: 42 } });
    expect(chrome.tabs.update).toHaveBeenCalledWith(42, { active: true });
    expect(createTab).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    if (issuer === "chase") {
      expect(sendMessage).toHaveBeenCalledWith(42, expect.objectContaining({ type: "CHASE_OFFERS_DISCOVER" }), expect.any(Function));
    } else {
      expect(sendMessage).not.toHaveBeenCalled();
    }
    await coordinator.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["closed", "unrelated", "navigating away", "different-profile", "new browser session"])("opens a fresh Citi tab when the previous tab is %s", async reason => {
  vi.useFakeTimers();
  try {
    const store = createOfferOperationStore();
    const scope = { accountScopeId: "account", memberId: "member", memberDisplayName: "Member", memberLifecycleVersion: 1, contextRevision: "revision" };
    const previous = await store.start("citi", reason === "different-profile" ? scope : null);
    await store.patch(previous.state.runId, { phase: "failed", ownedTabId: 42 });
    getTab.mockImplementation(async (id: number) => id === 42
      ? reason === "closed" ? null : { id: 42, url: reason === "unrelated" ? "https://example.com/" : "https://citi.com/login", pendingUrl: reason === "navigating away" ? "https://example.com/" : undefined, status: "complete" }
      : { id: 43, url: "https://citi.com/login", status: "complete" });
    createTab.mockResolvedValue({ id: 43 });
    if (reason === "new browser session") session.clear();
    const coordinator = createOfferOperationCoordinator(createOfferOperationStore());
    expect(await coordinator.startCheck("citi")).toMatchObject({ ok: true, state: { ownedTabId: 43 } });
    expect(createTab).toHaveBeenCalledOnce();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    await coordinator.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["cancel", "switch profile"])("does not submit to or close a tab that navigated away before %s", async (action) => {
  const { store, runId } = await readyChase();
  getTab.mockResolvedValue({
    id: 42,
    url: "https://secure.chase.com/web/auth/dashboard",
    pendingUrl: "https://example.org/",
  });
  const coordinator = createOfferOperationCoordinator(store);
  expect(await coordinator.startEnrollment(runId, ["card-id-1"], 1))
    .toMatchObject({ ok: false, error: "issuer_session_unavailable" });
  expect(await coordinator.refreshCheck(runId)).toMatchObject({ ok: false });
  if (action === "cancel") await coordinator.cancel(runId);
  else await coordinator.clearAccountState();
  expect((await store.getSnapshot()).active).toBeNull();
  expect(sendMessage).not.toHaveBeenCalled();
  expect(removeTab).not.toHaveBeenCalled();
});

it("keeps successful Citi cards reviewable while a failed card has no count or activatable list", async () => {
  vi.useFakeTimers();
  try {
    getTab.mockResolvedValue({ id: 42, url: "https://online.citi.com/US/ag/products-offers/merchantoffers", status: "complete" });
    sendMessage.mockImplementation((_id: number, _message: unknown, reply: (response: unknown) => void) => reply({
      cards: [{ id: "personal", name: "Personal card" }, { id: "business", name: "Business card" }],
      offerCounts: { personal: 1 },
      offersByCard: { personal: [{ id: "offer", name: "Merchant", value: "10% back", details: null, terms: null }] },
    }));
    const store = createOfferOperationStore();
    const started = await store.start("citi");
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    const coordinator = createOfferOperationCoordinator(store);
    await coordinator.resume();
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await store.getSnapshot()).active).toMatchObject({ phase: "ready_to_add", cards: [
      { key: "personal", availableCount: 1, countStatus: "complete", offers: [{ id: "offer" }] },
      { key: "business", availableCount: null, countStatus: "unknown", offers: null },
    ] });
    expect(await coordinator.startEnrollment(started.state.runId, ["business"], 1, { selectedOfferIdsByCard: { business: ["offer"] } })).toMatchObject({ ok: false, error: "invalid_offer_selection" });
    await store.finishReview(started.state.runId);
  } finally { vi.useRealTimers(); }
});

describe("confirmed Smart assignments", () => {
  async function review() {
    const { store, runId } = await readyAmex();
    const rows = (await store.getSnapshot()).active?.cards.map(card => ({ ...card, availableCount: 2,
      offers: ["shared", card.key].map(id => ({ id, name: id, terms: null, details: null, value: null })) })) ?? [];
    await store.patch(runId, { phase: "checking", reviewId: "review" });
    await store.addReviewFacts(runId, "review", rows[0].key, new Map([["shared", { isNextcardPick: true }]]));
    await store.markReady(runId, rows);
    const selected = { "amex-card-1": ["shared"], "amex-card-2": ["amex-card-2"] };
    return { store, runId, rows, selected, coordinator: createOfferOperationCoordinator(store) };
  }

  it("accepts facts that arrived before the card listing and ignores responses after refresh", async () => {
    const { store, runId, rows } = await review();
    expect((await store.getSnapshot()).active?.cards[0].offers?.[0].evidence?.isNextcardPick).toBe(true);
    await store.patch(runId, { phase: "checking", reviewId: "next" });
    await store.markReady(runId, rows);
    await store.addReviewFacts(runId, "review", rows[0].key, new Map([["shared", { isNextcardPick: true }]]));
    expect((await store.getSnapshot()).active?.cards[0].offers?.[0].evidence).toBeUndefined();
  });

  it("rejects changed, duplicate or truncated assignments", async () => {
    const { runId, selected, coordinator } = await review();
    const options = { smartReviewId: "review", selectedOfferIdsByCard: selected };
    const keys = Object.keys(selected);
    expect(await coordinator.startEnrollment(runId, keys, 1, options)).toMatchObject({ ok: false });
    expect(await coordinator.startEnrollment(runId, keys, 2, { ...options, smartReviewId: "old" })).toMatchObject({ ok: false });
    expect(await coordinator.startEnrollment(runId, keys, 2, {
      ...options, selectedOfferIdsByCard: { ...selected, "amex-card-2": ["shared"] },
    })).toMatchObject({ ok: false, error: "invalid_offer_selection" });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("sends only the confirmed plan after a successful recheck, separate from the matching-offers path", async () => {
    const { store, runId, selected, coordinator } = await review();
    const options = { smartReviewId: "review", selectedOfferIdsByCard: selected };
    const keys = Object.keys(selected);
    expect(await coordinator.startEnrollment(runId, keys, 2, options)).toMatchObject({ error: "selection_changed" });
    expect((await store.getSnapshot()).active?.phase).toBe("ready_to_add");
    sendMessage.mockImplementationOnce((_tab, _request, reply) => reply({ planId: "confirmed" }));
    expect(await coordinator.startEnrollment(runId, keys, 2, options)).toMatchObject({ ok: true });
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual([
      { type: "AMEX_OFFERS_VALIDATE_PLAN", runId, reviewId: "review", selection: selected },
      { type: "AMEX_OFFERS_VALIDATE_PLAN", runId, reviewId: "review", selection: selected },
      { type: "AMEX_OFFERS_APPLY_PLAN", runId, reviewId: "review", planId: "confirmed" },
    ]);
    expect(await coordinator.planIsCurrent(runId, "review", 42)).toBe(true);
    expect(await coordinator.planIsCurrent(runId, "review", 99)).toBe(false);
    expect(await coordinator.consumeAssignment(runId, "review", 42, keys[1], "shared")).toBe(false);
    expect(await coordinator.consumeAssignment(runId, "review", 42, keys[0], "shared")).toBe(true);
    expect(await coordinator.consumeAssignment(runId, "review", 42, keys[0], "shared")).toBe(false);
    await store.patch(runId, { cancelled: true });
    expect(await coordinator.planIsCurrent(runId, "review", 42)).toBe(false);
  });
});
