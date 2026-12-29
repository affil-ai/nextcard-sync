import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OFFER_OPERATION_STORAGE_KEY,
  OFFER_TERMINAL_HISTORY_FRESHNESS_MS,
  createOfferOperation,
  type OfferIssuer,
} from "../lib/offer-operation";
import { createOfferOperationStore } from "./offer-operation-store";
import { offerOperationAnalyticsEvent } from "./offer-operation-analytics";

const storage = new Map<string, unknown>();
const getTab = vi.fn();
const removeTab = vi.fn();

beforeEach(() => {
  storage.clear();
  getTab.mockReset();
  removeTab.mockReset();

  vi.stubGlobal("chrome", {
    storage: {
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
    },
  });
});

describe("background offer operation store", () => {
  it("reports run start and each phase milestone for analytics, but not progress within a phase", async () => {
    const events: Array<string | undefined> = [];
    const store = createOfferOperationStore({
      onPhaseChange: (previous, next) => events.push(offerOperationAnalyticsEvent(previous, next)?.event),
    });
    const started = await store.start("chase");
    if (!started.ok) throw new Error("Expected the run to start");
    await store.patch(started.state.runId, { phase: "checking" });
    await store.patch(started.state.runId, { error: null });
    await store.patch(started.state.runId, { phase: "failed", error: "Chase could not return your offers. Try checking again." });
    expect(events).toEqual(["offer_check_started", undefined, "offer_operation_failed"]);
  });


  it("freezes the household member scope for active and completed run lookups", async () => {
    const store = createOfferOperationStore();
    const scope = {
      accountScopeId: "account:owner-a",
      memberId: "member-primary",
      memberDisplayName: "Vishal",
      memberLifecycleVersion: 1,
      contextRevision: "revision-1",
    };
    const started = await store.start("chase", scope);

    expect(await store.getActiveRun("chase", started.state.runId)).toMatchObject({ scope });
    await store.patch(started.state.runId, { phase: "failed" });
    expect(await store.getActiveRun("chase", started.state.runId)).toBeNull();
    expect(await store.getRun("chase", started.state.runId)).toMatchObject({ scope });
  });

  it("enforces a single issuer operation globally", async () => {
    const store = createOfferOperationStore();
    const chase = await store.start("chase");
    const amex = await store.start("amex");
    expect(chase.ok).toBe(true);
    expect(amex.ok).toBe(false);
    if (!amex.ok) expect(amex.busy).toBe("chase");
  });

  it("enforces the global lock when starts race", async () => {
    const store = createOfferOperationStore();
    const [chase, amex] = await Promise.all([
      store.start("chase"),
      store.start("amex"),
    ]);
    expect([chase.ok, amex.ok].filter(Boolean)).toHaveLength(1);
  });

  it("rejects a late run id and keeps the active operation intact", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    expect(await store.patch("late-run", { phase: "failed" })).toBeNull();
    expect((await store.getSnapshot()).active?.runId).toBe(started.state.runId);
  });

  it("does not let a completed historical run clear a newer active run", async () => {
    const store = createOfferOperationStore();
    const first = await store.start("chase");
    await store.patch(first.state.runId, { phase: "checking" });
    await store.patch(first.state.runId, { phase: "completed", saveStatus: "saving" });
    const second = await store.start("amex");
    expect(second.ok).toBe(true);

    await store.patch(first.state.runId, { saveStatus: "saved" });

    expect((await store.getSnapshot()).active?.runId).toBe(second.state.runId);
  });

  it("interrupts an opening operation that never acquired a tab", async () => {
    const startedAt = new Date(Date.now() - 30_001).toISOString();
    storage.set(OFFER_OPERATION_STORAGE_KEY, {
      active: createOfferOperation("chase", "stale-opening", startedAt),
      history: {},
    });

    const snapshot = await createOfferOperationStore().getSnapshot();

    expect(snapshot.active).toBeNull();
    expect(snapshot.history.chase?.phase).toBe("interrupted");
  });

  it("marks an operation interrupted when its owned tab is missing", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("citi");
    await store.patch(started.state.runId, {
      phase: "waiting_for_login",
      ownedTabId: 42,
    });
    getTab.mockRejectedValue(new Error("missing"));

    const snapshot = await store.getSnapshot();
    expect(snapshot.active).toBeNull();
    expect(snapshot.history.citi?.phase).toBe("interrupted");
  });

  it("returns stale terminal results to the standard issuer state", async () => {
    const updatedAt = new Date(
      Date.now() - OFFER_TERMINAL_HISTORY_FRESHNESS_MS - 1,
    ).toISOString();
    storage.set(OFFER_OPERATION_STORAGE_KEY, {
      active: null,
      history: {
        chase: {
          ...createOfferOperation("chase", "stale-run", updatedAt),
          phase: "interrupted",
          error: "The issuer tab was closed.",
        },
      },
    });

    const snapshot = await createOfferOperationStore().getSnapshot();

    expect(snapshot.history.chase).toBeUndefined();
    expect(storage.get(OFFER_OPERATION_STORAGE_KEY)).toEqual({
      active: null,
      history: {},
    });
  });

  it("records remaining work when cancellation happens mid-enrollment", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("amex");
    await store.patch(started.state.runId, { phase: "checking" });
    await store.patch(started.state.runId, { phase: "ready_to_add" });
    await store.patch(started.state.runId, {
      phase: "adding",
      total: 18,
      added: 6,
      failed: 0,
    });
    const cancelled = await store.cancel(started.state.runId);
    expect(cancelled?.remaining).toBe(12);
    expect(cancelled?.phase).toBe("cancelled");
  });

  it("ignores late progress after completion and still updates save status", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, {
      phase: "checking",
      ownedTabId: 42,
    });
    await store.markReady(started.state.runId, [{
      key: "card-1",
      name: "Sapphire",
      lastDigits: "1234",
      availableCount: 32,
      countStatus: "complete",
    }]);
    await store.beginEnrollment(started.state.runId, ["card-1"], 32);
    await store.patchActiveRun("chase", started.state.runId, {
      phase: "completed",
      added: 32,
      remaining: 0,
      saveStatus: "saving",
    });

    expect(
      await store.patchActiveRun("chase", started.state.runId, {
        phase: "adding",
        added: 32,
      }),
    ).toBeNull();

    await store.patch(started.state.runId, { saveStatus: "saved" });
    const snapshot = await store.getSnapshot();
    expect(snapshot.active).toBeNull();
    expect(snapshot.history.chase?.phase).toBe("completed");
    expect(snapshot.history.chase?.saveStatus).toBe("saved");
  });

  it.each<OfferIssuer>(["chase", "amex", "citi"])("keeps %s results stable after a queued save and starts the next check empty", async (issuer) => {
    const store = createOfferOperationStore();
    const { state } = await store.start(issuer);
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(state.runId, { phase: "checking", ownedTabId: 42 });
    await store.markReady(state.runId, [{
      key: "one", name: "My card", lastDigits: "1234", availableCount: 2,
      countStatus: "complete", sharedOfferCount: 1,
    }]);
    await store.beginEnrollment(state.runId, ["one"], 1);
    await store.patchActiveRun(issuer, state.runId, {
      phase: "completed", added: 1, remaining: 0, saveStatus: "queued_for_retry",
    });
    await store.resolveQueuedSave(state.runId, { saveStatus: "saved", saveError: null });
    const result = await store.getSnapshot();
    expect(result.active).toBeNull();
    expect(result.history[issuer]).toMatchObject({
      phase: "completed", runId: state.runId, added: 1, ownedTabId: 42, saveStatus: "saved",
    });
    expect(await store.beginEnrollment(state.runId, ["one"], 1)).toMatchObject({ ok: false });
    const next = await store.start(issuer);
    expect(next.state.runId).not.toBe(state.runId);
    expect(next.state).toMatchObject({ phase: "opening", added: 0, cards: [], selectedCardKeys: [] });
    expect(await store.resolveQueuedSave(state.runId, { saveStatus: "failed", saveError: "late" })).toBeNull();
    expect((await store.getSnapshot()).active?.saveStatus).toBe("not_started");
  });

  it.each<OfferIssuer>(["amex", "chase"])("keeps %s active at its total until completion delivers the offers", async (issuer) => {
    getTab.mockResolvedValue({ id: 42 });
    const store = createOfferOperationStore();
    const started = await store.start(issuer);
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    await store.patch(started.state.runId, { phase: "ready_to_add" });
    await store.patch(started.state.runId, {
      phase: "adding", total: 100, added: 100, failed: 0, remaining: 0,
      saveStatus: "saving",
    });

    // Popup polling and detected-offer saves both read the snapshot before
    // the issuer sends COMPLETE with its verified enrollment payload.
    await store.getSnapshot();
    expect(await store.getActiveRun(issuer, started.state.runId)).toMatchObject({
      phase: "adding", added: 100,
    });
    expect(await store.patchActiveRun(issuer, started.state.runId, {
      phase: "completed", saveStatus: "saving",
    })).not.toBeNull();
    await store.patch(started.state.runId, { saveStatus: "saved" });
    expect((await store.getSnapshot()).history[issuer]).toMatchObject({
      phase: "completed", added: 100, saveStatus: "saved",
    });
  });

  it("releases stale ready results while retaining history", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    await store.patch(started.state.runId, { phase: "checking" });
    await store.markReady(started.state.runId, [{
      key: "card-1",
      name: "Sapphire",
      lastDigits: "1234",
      availableCount: 18,
      countStatus: "complete",
    }]);
    await store.patch(started.state.runId, {
      checkedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
    });
    const snapshot = await store.getSnapshot();
    expect(snapshot.active).toBeNull();
    expect(snapshot.history.chase?.phase).toBe("ready_to_add");
  });
});


describe("review exits", () => {
  it("finishes review without activating or closing the issuer tab, then permits another issuer", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase"); getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    await store.markReady(started.state.runId, [{ key: "card", name: "Card", lastDigits: "1234", availableCount: 2, countStatus: "complete" }]);
    expect(await store.finishReview(started.state.runId)).toBe(true);
    const snapshot = await store.getSnapshot();
    expect(snapshot.active).toBeNull(); expect(snapshot.history.chase?.added).toBe(0);
    expect(removeTab).not.toHaveBeenCalled();
    expect((await store.start("citi")).ok).toBe(true);
    expect((await store.beginEnrollment(started.state.runId, ["card"], 2)).ok).toBe(false);
  });
  it("allows switching from review but preserves the lock during activation", async () => {
    const store = createOfferOperationStore(); const started = await store.start("chase");
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    await store.markReady(started.state.runId, [{ key: "card", name: "Card", lastDigits: "1234", availableCount: 2, countStatus: "complete" }]);
    const other = await store.start("citi"); expect(other.ok).toBe(true);
    await store.patch(other.state.runId, { phase: "checking", ownedTabId: 42 });
    await store.markReady(other.state.runId, [{ key: "card", name: "Card", lastDigits: "1234", availableCount: 2, countStatus: "complete" }]);
    await store.beginEnrollment(other.state.runId, ["card"], 2);
    expect(await store.finishReview(other.state.runId)).toBe(false);
    expect((await store.start("amex")).ok).toBe(false);
  });
});
