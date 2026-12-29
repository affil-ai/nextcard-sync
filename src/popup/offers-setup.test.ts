import { describe, expect, it } from "vitest";
import type {
  OfferIssuer,
  OfferOperationPhase,
  OfferOperationSnapshot,
  OfferOperationState,
} from "../lib/offer-operation";
import {
  getOffersSetupCompletedStorageKey,
  getOffersSetupState,
} from "./offers-setup";

function operation(
  issuer: OfferIssuer,
  phase: OfferOperationPhase,
  updatedAt = "2026-07-28T12:00:00.000Z",
): OfferOperationState {
  return {
    runId: `${issuer}-run`,
    issuer,
    scope: null,
    phase,
    ownedTabId: null,
    startedAt: updatedAt,
    updatedAt,
    checkedAt: phase === "ready_to_add" ? updatedAt : null,
    cards: [],
    selectedCardKeys: [],
    total: null,
    added: 0,
    failed: 0,
    remaining: null,
    cancelled: phase === "cancelled",
    error: null,
    saveStatus: "not_started",
    saveError: null,
  };
}

describe("getOffersSetupState", () => {
  it("only shows a review while its run is active", () => {
    const ready = operation("chase", "ready_to_add");
    const snapshot: OfferOperationSnapshot = { active: ready, history: { chase: ready } };
    expect(getOffersSetupState(snapshot).stage).toBe("review_offers");
    expect(getOffersSetupState({ ...snapshot, active: null }).stage).toBe("choose_issuer");
    expect(getOffersSetupState({ active: null, history: {} }, "chase").stage).toBe("choose_issuer");
    expect(getOffersSetupState({ active: operation("citi", "checking"), history: {} })).toMatchObject({
      stage: "check_offers", issuer: "citi",
    });
  });

  it("finishes on a verified save without requiring rewards, and never calls a pending or empty run saved", () => {
    const result = operation("chase", "completed");
    const snapshot: OfferOperationSnapshot = { active: null, history: { chase: result } };
    result.saveStatus = "saved";
    expect(getOffersSetupState(snapshot).stage).toBe("result");
    result.added = 1;
    for (const status of ["saving", "queued_for_retry", "failed"] as const) {
      result.saveStatus = status;
      expect(getOffersSetupState(snapshot).stage).toBe("result");
    }
    result.saveStatus = "saved";
    expect(getOffersSetupState(snapshot).stage).toBe("complete");
    const partial = { ...result, phase: "cancelled", cancelled: true, added: 9 } satisfies OfferOperationState;
    snapshot.history.chase = partial;
    expect(getOffersSetupState(snapshot).stage).toBe("complete");
    partial.added = 0;
    expect(getOffersSetupState(snapshot).stage).toBe("choose_issuer");
  });

  it("scopes completion to a normalized account identity", () => {
    expect(getOffersSetupCompletedStorageKey({
      email: " User@Example.com ",
      signedInAt: "2026-07-28T12:00:00.000Z",
    })).toBe("offersSetupCompleted:user@example.com");
    expect(getOffersSetupCompletedStorageKey({
      email: null,
      signedInAt: "2026-07-28T12:00:00.000Z",
    })).toBe("offersSetupCompleted:2026-07-28T12:00:00.000Z");
    expect(getOffersSetupCompletedStorageKey(null)).toBeNull();
  });
});
