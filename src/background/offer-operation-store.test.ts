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
    expect(await store.continueAfterEnrollmentCompletion(first.state.runId)).toBeNull();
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

  it("refreshes offer lists after a saved single-card enrollment", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, {
      phase: "checking",
      ownedTabId: 42,
    });
    await store.markReady(started.state.runId, [
      {
        key: "sapphire",
        name: "Sapphire Reserve",
        lastDigits: "6949",
        availableCount: 104,
        countStatus: "complete",
      },
      {
        key: "freedom",
        name: "Freedom",
        lastDigits: "4055",
        availableCount: 111,
        countStatus: "complete",
      },
    ]);
    await store.beginEnrollment(started.state.runId, ["sapphire"], 104);
    await store.patchActiveRun("chase", started.state.runId, {
      phase: "completed",
      added: 104,
      remaining: 0,
      saveStatus: "saving",
    });
    await store.patch(started.state.runId, { saveStatus: "saved" });

    const continued = await store.continueAfterEnrollmentCompletion(
      started.state.runId,
    );
    expect(continued?.runId).not.toBe(started.state.runId);
    expect(continued).toMatchObject({
      phase: "checking",
      ownedTabId: 42,
      added: 104,
      saveStatus: "saved",
    });
    expect(continued?.cards).toEqual([
      expect.objectContaining({ key: "sapphire", availableCount: null, offers: null }),
      expect.objectContaining({ key: "freedom", availableCount: null, offers: null }),
    ]);
    expect((await store.getSnapshot()).active?.runId).toBe(continued?.runId);
  });

  it("returns to the card picker while a save is queued, and records the retry on the refreshed check", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, {
      phase: "checking",
      ownedTabId: 42,
    });
    await store.markReady(started.state.runId, [
      {
        key: "sapphire",
        name: "Sapphire Reserve",
        lastDigits: "6949",
        availableCount: 81,
        countStatus: "complete",
      },
      {
        key: "freedom",
        name: "Freedom",
        lastDigits: "4055",
        availableCount: 92,
        countStatus: "complete",
      },
    ]);
    await store.beginEnrollment(started.state.runId, ["sapphire"], 81);
    await store.patchActiveRun("chase", started.state.runId, {
      phase: "completed",
      added: 81,
      remaining: 0,
      saveStatus: "queued_for_retry",
    });

    const continued = await store.continueAfterEnrollmentCompletion(
      started.state.runId,
    );

    expect(continued).toMatchObject({
      phase: "checking",
      saveStatus: "queued_for_retry",
      pendingSaveRunId: started.state.runId,
      added: 81,
    });
    expect(continued?.runId).not.toBe(started.state.runId);

    await store.resolveQueuedSave(started.state.runId, { saveStatus: "saved", saveError: null });
    expect((await store.getSnapshot()).history.chase).toMatchObject({
      runId: continued?.runId,
      phase: "checking",
      saveStatus: "saved",
      pendingSaveRunId: null,
    });
  });

  it("keeps a failed save on its completed run instead of refreshing", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
    await store.markReady(started.state.runId, [{
      key: "sapphire",
      name: "Sapphire Reserve",
      lastDigits: "6949",
      availableCount: 81,
      countStatus: "complete",
    }]);
    await store.beginEnrollment(started.state.runId, ["sapphire"], 81);
    await store.patchActiveRun("chase", started.state.runId, {
      phase: "completed",
      added: 81,
      remaining: 0,
      saveStatus: "failed",
    });

    expect(await store.continueAfterEnrollmentCompletion(started.state.runId)).toBeNull();
    expect((await store.getSnapshot()).history.chase).toMatchObject({
      runId: started.state.runId, phase: "completed", saveStatus: "failed",
    });
  });

  it("refreshes card counts after a multi-card enrollment", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("chase");
    getTab.mockResolvedValue({ id: 42 });
    await store.patch(started.state.runId, {
      phase: "checking",
      ownedTabId: 42,
    });
    await store.markReady(started.state.runId, [
      {
        key: "sapphire",
        name: "Sapphire Reserve",
        lastDigits: "6949",
        availableCount: 81,
        countStatus: "complete",
      },
      {
        key: "freedom",
        name: "Freedom",
        lastDigits: "4055",
        availableCount: 92,
        countStatus: "complete",
      },
    ]);
    await store.beginEnrollment(
      started.state.runId,
      ["sapphire", "freedom"],
      173,
    );
    await store.patchActiveRun("chase", started.state.runId, {
      phase: "completed",
      added: 173,
      remaining: 0,
      saveStatus: "saved",
    });

    const continued = await store.continueAfterEnrollmentCompletion(
      started.state.runId,
    );

    expect(continued?.phase).toBe("checking");
    expect(continued?.cards).toEqual([
      expect.objectContaining({ key: "sapphire", availableCount: null }),
      expect.objectContaining({ key: "freedom", availableCount: null }),
    ]);
  });

  it("refreshes every Amex card instead of reusing shared-offer counts", async () => {
    const store = createOfferOperationStore();
    const started = await store.start("amex");
    getTab.mockResolvedValue({ id: 84 });
    await store.patch(started.state.runId, {
      phase: "checking",
      ownedTabId: 84,
    });
    await store.markReady(started.state.runId, [
      {
        key: "platinum",
        name: "Platinum",
        lastDigits: "1001",
        availableCount: 100,
        countStatus: "complete",
        sharedOfferCount: 80,
      },
      {
        key: "gold",
        name: "Gold",
        lastDigits: "1002",
        availableCount: 95,
        countStatus: "complete",
        sharedOfferCount: 80,
      },
    ]);
    await store.beginEnrollment(started.state.runId, ["platinum"], 100);
    await store.patchActiveRun("amex", started.state.runId, {
      phase: "completed",
      added: 100,
      remaining: 0,
      saveStatus: "saving",
    });
    await store.patch(started.state.runId, { saveStatus: "saved" });

    const continued = await store.continueAfterEnrollmentCompletion(
      started.state.runId,
    );
    expect(continued?.phase).toBe("checking");
    expect(continued?.cards).toEqual([
      expect.objectContaining({
        key: "platinum",
        availableCount: null,
        countStatus: "unknown",
        sharedOfferCount: null,
      }),
      expect.objectContaining({
        key: "gold",
        availableCount: null,
        countStatus: "unknown",
        sharedOfferCount: null,
      }),
    ]);

    await store.markReady(continued!.runId, [
      {
        key: "platinum",
        name: "Platinum",
        lastDigits: "1001",
        availableCount: 0,
        countStatus: "complete",
        sharedOfferCount: 0,
      },
      {
        key: "gold",
        name: "Gold",
        lastDigits: "1002",
        availableCount: 12,
        countStatus: "complete",
        sharedOfferCount: 0,
      },
    ]);
    const refreshed = (await store.getSnapshot()).active;
    expect(refreshed).toMatchObject({
      phase: "ready_to_add",
      added: 100,
      saveStatus: "saved",
    });
    expect(refreshed?.cards[1]).toMatchObject({
      key: "gold",
      availableCount: 12,
    });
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
