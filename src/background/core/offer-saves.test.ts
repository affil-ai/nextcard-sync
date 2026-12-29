import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageRouter } from "./message-router";
import { createRuntimeStateStore } from "./runtime-state";
import { createOfferOperationStore } from "../offer-operation-store";
import { createOfferOperationCoordinator } from "../offer-operation-coordinator";
import { providerRegistry } from "../../providers/provider-registry";
import { savedOfferActivation, type OfferSaveStatus } from "../../lib/offer-operation";

beforeEach(() => {
  vi.stubGlobal("chrome", {
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    tabs: { get: vi.fn(async () => ({ id: 42 })) },
  });
});

async function setup(issuer: "chase" | "amex" | "citi" = "amex") {
  const unused = async () => { throw new Error("Unexpected unrelated handler"); };
  const store = createOfferOperationStore();
  const pending: Array<(status: OfferSaveStatus) => void> = [];
  const refreshOfferCache = vi.fn(async () => {});
  const router = createMessageRouter({
    refreshOfferCache,
    providerRegistry, stateStore: createRuntimeStateStore(),
    syncHandlers: { generic: unused, atmos: unused, "chase-v1": unused, amex: unused, capitalone: unused, hyatt: unused, bilt: unused },
    cancelRun: unused, startSignIn: unused, signOut: unused, getCachedAuth: async () => null,
    recordConsent: unused, pushToNextCard: unused, archiveRewardsAccount: unused, deleteFromNextCard: unused,
    offerOperations: store,
    offerCoordinator: createOfferOperationCoordinator(store, async () => null, async () => true),
    travelSyncCoordinator: { start: unused, getStatus: unused, cancel: unused, resetResult: unused },
    syncEnrolledOffers: () => new Promise<OfferSaveStatus>((resolve) => pending.push(resolve)),
    syncDetectedOffers: () => new Promise<OfferSaveStatus>((resolve) => pending.push(resolve)),
  });
  const started = await store.start(issuer);
  await store.patch(started.state.runId, { phase: "checking", ownedTabId: 42 });
  function detect() {
    return new Promise<unknown>((resolve) => router({
      type: issuer.toUpperCase() + "_OFFERS_DETECTED", runId: started.state.runId, detectedOffers: [{}],
    }, {}, resolve));
  }
  const send = (message: Record<string, unknown>) => new Promise<unknown>((resolve) => router(message, {}, resolve));
  return { store, pending, detect, send, refreshOfferCache, runId: started.state.runId };
}

describe("background discovery saves", () => {
  it("holds a verified activation in history while saving, including after the popup polls", async () => {
    const { store, pending, send, runId } = await setup("chase");
    await store.markReady(runId, [{
      key: "one", name: "Travel", lastDigits: "1234", availableCount: 1, countStatus: "complete",
    }]);
    await store.beginEnrollment(runId, ["one"], 1);
    const completion = send({
      type: "CHASE_OFFERS_COMPLETE", runId, total: 1, added: 1, failed: 0,
      enrolledOffers: [{ merchantName: "Test merchant", offerValue: "$5 back" }],
    });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(await send({ type: "GET_OFFER_OPERATION_STATUS" })).toMatchObject({
      active: null, history: { chase: { runId, phase: "completed", saveStatus: "saving", added: 1 } },
    });
    pending[0]?.("saved");
    expect(await completion).toMatchObject({ ok: true, saveStatus: "saved" });
    expect(await send({ type: "GET_OFFER_OPERATION_STATUS" })).toMatchObject({
      active: null, history: { chase: { runId, phase: "completed", saveStatus: "saved", added: 1, activatedMerchant: "Test merchant" } },
    });
  });


  it("keeps one confirmation time for a stopped Chase batch across card saves and refreshes once", async () => {
    const { store, pending, send, runId, refreshOfferCache } = await setup("chase");
    await store.markReady(runId, ["one", "two"].map((key) => ({
      key, name: key, lastDigits: null, availableCount: 1, countStatus: "complete",
    })));
    await store.beginEnrollment(runId, ["one", "two"], 2);
    const completion = send({
      type: "CHASE_OFFERS_COMPLETE", runId, total: 88, added: 2, failed: 0, cancelled: true,
      enrolledByCard: ["one", "two"].map((cardId) => ({ cardId, enrolledOffers: [{}] })),
    });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const first = await store.getRun("chase", runId);
    if (!first?.activationRecordedAt) throw new Error("Missing confirmation time");
    expect(savedOfferActivation(first)).toBeUndefined();
    pending[0]("saved");
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(refreshOfferCache).not.toHaveBeenCalled();
    pending[1]("saved");
    await expect(completion).resolves.toMatchObject({ saveStatus: "saved" });
    expect(refreshOfferCache).toHaveBeenCalledTimes(1);
    const saved = await store.getRun("chase", runId);
    if (!saved) throw new Error("Missing result");
    expect(saved.phase).toBe("cancelled");
    expect(savedOfferActivation(saved)).toEqual({ issuer: "chase", instants: [Date.parse(first.activationRecordedAt)] });
  });

  it("keeps a Chase activation independent of older card listings settling before and after its save", async () => {
    const { store, pending, send, detect, runId } = await setup("chase");
    const listings = [detect(), detect(), detect()];
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    await store.markReady(runId, [{
      key: "one", name: "Travel", lastDigits: "1234", availableCount: 1, countStatus: "complete",
    }]);
    await store.beginEnrollment(runId, ["one"], 1);
    const completion = send({
      type: "CHASE_OFFERS_COMPLETE", runId, total: 1, added: 1, failed: 0,
      enrolledOffers: [{ merchantName: "Test merchant" }],
    });
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    pending[0]("failed");
    await listings[0];
    expect((await store.getSnapshot()).history.chase?.saveStatus).toBe("saving");
    pending[3]("saved");
    await completion;
    pending[1]("saved");
    await listings[1];
    expect((await store.getSnapshot()).history.chase?.saveStatus).toBe("saved");
    pending[2]("queued_for_retry");
    await listings[2];
    await store.resolveQueuedSave(runId, { saveStatus: "failed", saveError: "old listing" });
    expect((await store.getSnapshot()).history.chase).toMatchObject({
      saveStatus: "saved", saveError: null, added: 1, activatedMerchant: "Test merchant",
    });
  });

  it("finishes saving in history after closing the review", async () => {
    const { store, pending, detect, runId } = await setup();
    const saving = detect();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await store.markReady(runId, []);
    expect((await store.getSnapshot()).active?.saveStatus).toBe("saving");
    await store.finishReview(runId);
    pending[0]?.("queued_for_retry");
    await saving;
    expect((await store.getSnapshot()).history.amex?.saveStatus).toBe("queued_for_retry");
  });

  it("does not hide one card's queued save when another card saves successfully", async () => {
    const { store, pending, detect } = await setup();
    const first = detect();
    const second = detect();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[0]?.("queued_for_retry");
    await first;
    pending[1]?.("saved");
    await second;
    expect((await store.getSnapshot()).active?.saveStatus).toBe("queued_for_retry");
  });
});
