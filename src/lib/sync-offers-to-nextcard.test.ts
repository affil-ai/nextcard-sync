import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAuth, getAuthGeneration } from "./auth";
import {
  getCurrentHouseholdOperationScope,
  isLegacyHouseholdOperationMode,
} from "./household-context";
import {
  retryPendingDetectedOfferSyncs,
  retryPendingOfferSyncs,
  pullOfferUrlCache,
  getCachedAmexOfferIds,
  syncDetectedOffersToNextCard,
  syncOffersToNextCard,
  type DetectedOfferSyncPayload,
  type OfferSyncPayload,
} from "./sync-offers-to-nextcard";

vi.mock("./auth", () => ({
  getAuth: vi.fn(),
  getAuthGeneration: vi.fn(() => 0),
}));

vi.mock("./household-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./household-context")>();
  return {
    ...actual,
    getCurrentHouseholdOperationScope: vi.fn(),
    isLegacyHouseholdOperationMode: vi.fn(),
  };
});

const householdScope = {
  accountScopeId: "account:owner-a",
  memberId: "member-primary",
  memberDisplayName: "Vishal",
  memberLifecycleVersion: 1,
  contextRevision: "revision-1",
};
const enrolledStorageKey =
  "pendingOfferSyncs::account%3Aowner-a::member-primary::1";
const detectedStorageKey =
  "pendingDetectedOfferSyncs::account%3Aowner-a::member-primary::1";

const payload: OfferSyncPayload = {
  runId: "run-123",
  scope: householdScope,
  issuer: "chase",
  issuerCardId: "card-123",
  issuerCardName: "Sapphire",
  issuerCardLastDigits: "1234",
  offers: [{
    issuerOfferId: "offer-1",
    merchantName: "Example",
    offerValue: "$5 back",
    category: null,
    expirationDate: null,
    rewardType: "flat_cash",
    rewardAmount: 5,
    rewardCurrency: "cash",
    maxReward: 5,
    minSpend: null,
    merchantUrl: "https://example.com",
    merchantLogoUrl: null,
    redemptionChannel: "online",
    enrolledAt: "2026-07-28T12:00:00.000Z",
  }],
};

const detectedPayload: DetectedOfferSyncPayload = {
  runId: "detected-run-123",
  scope: householdScope,
  issuer: "amex",
  issuerCardId: "card-123",
  issuerCardName: "Amex Gold",
  issuerCardLastDigits: "1234",
  offers: [{
    issuerOfferId: "detected-offer-1",
    merchantName: "Constant Contact",
    offerValue: "$30 back",
    category: null,
    expirationDate: null,
    rewardType: "flat_cash",
    rewardAmount: 30,
    rewardCurrency: "cash",
    maxReward: 30,
    minSpend: null,
    merchantUrl: "https://constantcontact.com",
    merchantLogoUrl: null,
    redemptionChannel: "online",
    status: "detected",
    detectedAt: "2026-08-11T16:00:00.000Z",
  }],
};

const storageGet = vi.fn();
const storageSet = vi.fn();
const storageRemove = vi.fn();

beforeEach(() => {
  storageGet.mockReset();
  storageSet.mockReset();
  storageRemove.mockReset();
  storageRemove.mockResolvedValue(undefined);
  vi.mocked(getAuth).mockReset();
  vi.mocked(getAuth).mockResolvedValue({
    token: "token",
    name: "Test User",
    email: "test@example.com",
    signedInAt: "2026-07-28T12:00:00.000Z",
  });
  vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(householdScope);
  vi.mocked(isLegacyHouseholdOperationMode).mockResolvedValue(false);
  vi.stubGlobal("chrome", {
    runtime: {
      getManifest: () => ({ version: "0.8.1" }),
    },
    storage: {
      local: {
        get: storageGet,
        set: storageSet,
        remove: storageRemove,
      },
    },
  });
});

describe("syncOffersToNextCard", () => {
  it("keeps ordinary accounts on the legacy offer route and cache", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(null);
    vi.mocked(isLegacyHouseholdOperationMode).mockResolvedValue(true);
    storageGet.mockResolvedValue({});
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncOffersToNextCard({ ...payload, scope: null, offers: payload.offers.map((offer) => ({ ...offer, detailsText: "Spend $50 online.", termsText: "Excludes gift cards." })) })).resolves.toEqual({
      status: "saved",
      error: null,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/extension/offers-sync"),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          "X-Nextcard-Protocol-Version": "2",
        }),
      }),
    );
    const request = fetchMock.mock.calls[0];
    expect(JSON.stringify(request)).toContain("Excludes gift cards.");
    expect(JSON.stringify(request)).toContain("Spend $50 online.");
    expect(storageSet).toHaveBeenCalledWith({
      offerUrlCache: {
        "example.com": [expect.objectContaining({ merchantName: "Example" })],
      },
    });
  });

  it("hashes and preserves the Amex login's activation cards on the enrollment save", async () => {
    let requestBody: BodyInit | null | undefined;
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      requestBody = init?.body;
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    storageGet.mockResolvedValue({});
    storageSet.mockResolvedValue(undefined);
    await syncOffersToNextCard({ ...payload, issuer: "amex", activationCardIds: ["card-123", "card-456", "card-123"] });
    const wire = JSON.parse(String(requestBody));
    expect(wire.activationCardIds).toHaveLength(2);
    expect(wire.activationCardIds).toContain(wire.issuerCardId);
    expect(wire.activationCardIds.every((id: string) => /^v1:[a-f0-9]{64}$/.test(id))).toBe(true);
    expect(String(requestBody)).not.toContain('"card-456"');
    expect(wire.memberId).toBe(householdScope.memberId);
    expect(wire.offers[0].enrolledAt).toBe(payload.offers[0].enrolledAt);
  });

  it("sends the frozen household target to the v2 backend request", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(householdScope);
    let requestBody: BodyInit | null | undefined;
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      requestBody = init?.body;
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    storageGet.mockResolvedValue({});
    storageSet.mockResolvedValue(undefined);

    await syncOffersToNextCard({ ...payload, scope: householdScope });

    expect(JSON.parse(String(requestBody))).toMatchObject({
      memberId: "member-primary",
      contextRevision: "revision-1",
      memberLifecycleVersion: 1,
    });
    expect(JSON.parse(String(requestBody))).not.toHaveProperty("scope");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/extension/v2/offers-sync"),
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Nextcard-Extension-Version": "0.8.1",
          "X-Nextcard-Protocol-Version": "2",
        }),
      }),
    );
  });

  it("writes a household offer map only to that member lifecycle cache", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(householdScope);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        offerMap: {
          "example.com": [{
            merchantName: "Example",
            offerValue: "$5 back",
            cardName: "Sapphire",
            cardLastDigits: "1234",
            expirationDate: null,
            issuer: "chase",
            rewardType: "flat_cash",
            rewardAmount: 5,
          }],
        },
      }),
    })));
    storageSet.mockResolvedValue(undefined);

    await expect(syncOffersToNextCard({ ...payload, scope: householdScope }))
      .resolves.toEqual({ status: "saved", error: null });

    expect(storageSet).toHaveBeenCalledWith({
      "offerUrlCache::account%3Aowner-a::member-primary::1": {
        "example.com": [expect.objectContaining({ merchantName: "Example" })],
      },
      "detectedOfferUrlCache::account%3Aowner-a::member-primary::1": {},
    });
    expect(storageSet.mock.calls[0]?.[0]).not.toHaveProperty("offerUrlCache");
  });

  it("stops an in-flight save when the selected member changed", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue({
      ...householdScope,
      memberId: "member-secondary",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncOffersToNextCard({ ...payload, scope: householdScope }))
      .resolves.toEqual({
        status: "failed",
        error: "stale_offer_operation",
      });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("fails closed when the authenticated account scope cannot be resolved", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncOffersToNextCard(payload)).resolves.toEqual({
      status: "failed",
      error: "stale_offer_operation",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not repopulate an old member cache after a switch during the request", async () => {
    vi.mocked(getCurrentHouseholdOperationScope)
      .mockResolvedValueOnce(householdScope)
      .mockResolvedValueOnce({
        ...householdScope,
        memberId: "member-secondary",
      });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        offerMap: { "example.com": [] },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncOffersToNextCard({ ...payload, scope: householdScope }))
      .resolves.toEqual({ status: "saved", error: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("keeps a successful remote save successful when the local cache write fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        offerMap: {
          "example.com": [{
            merchantName: "Example",
            offerValue: "$5 back",
            cardName: "Sapphire",
            cardLastDigits: "1234",
            expirationDate: null,
            issuer: "chase",
            rewardType: "flat_cash",
            rewardAmount: 5,
          }],
        },
      }),
    })));
    storageSet.mockRejectedValue(new Error("storage quota exceeded"));

    await expect(syncOffersToNextCard(payload)).resolves.toEqual({
      status: "saved",
      error: null,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("queues an authentication failure with its run id for retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "Invalid or revoked token" }),
    })));
    storageGet.mockResolvedValue({ [enrolledStorageKey]: [] });
    storageSet.mockResolvedValue(undefined);

    await expect(syncOffersToNextCard(payload)).resolves.toEqual({
      status: "queued_for_retry",
      error: "Invalid or revoked token",
    });
    expect(storageSet).toHaveBeenCalledWith({
      [enrolledStorageKey]: [expect.objectContaining({ runId: "run-123" })],
    });
  });

  it("does not queue a terminal household scope rejection", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        code: "member_offer_writes_disabled",
      }),
    })));

    await expect(syncOffersToNextCard(payload)).resolves.toEqual({
      status: "failed",
      error: "member_offer_writes_disabled",
    });
    expect(storageGet).not.toHaveBeenCalled();
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("returns an actionable error when the retry payload cannot be stored", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "Invalid or revoked token" }),
    })));
    storageGet.mockResolvedValue({ [enrolledStorageKey]: [] });
    storageSet.mockRejectedValue(new Error("storage quota exceeded"));

    await expect(syncOffersToNextCard(payload)).resolves.toEqual({
      status: "failed",
      error: "Couldn’t queue the nextcard save for retry. Reload the extension and try again.",
    });
  });

  it("does not recreate an enrolled retry queue after logout", async () => {
    let resolveResponse: ((value: {
      ok: boolean;
      status: number;
      json: () => Promise<object>;
    }) => void) | undefined;
    const response = new Promise<{
      ok: boolean;
      status: number;
      json: () => Promise<object>;
    }>((resolve) => { resolveResponse = resolve; });
    const fetchMock = vi.fn(() => response);
    vi.stubGlobal("fetch", fetchMock);

    const result = syncOffersToNextCard(payload);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    vi.mocked(getAuth).mockResolvedValue(null);
    resolveResponse?.({
      ok: false,
      status: 401,
      json: async () => ({ error: "Invalid or revoked token" }),
    });

    await expect(result).resolves.toEqual({
      status: "failed",
      error: "Couldn’t queue the nextcard save for retry. Reload the extension and try again.",
    });
    expect(storageSet).not.toHaveBeenCalled();
  });
});

describe("retryPendingOfferSyncs", () => {
  it("does not replay a queued payload for a different household scope", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const otherScope = { ...householdScope, memberId: "member-secondary" };
    const scopedKey = enrolledStorageKey;
    const scopedPayload = { ...payload, scope: otherScope };
    storageGet.mockImplementation(async (key: string) => (
      key === scopedKey ? { [scopedKey]: [scopedPayload] } : {}
    ));
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: [],
      remainingRunIds: [],
      failedRunIds: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storageSet).toHaveBeenCalledWith({ [scopedKey]: [] });
  });

  it("keeps a run pending until every same-run card payload is saved", async () => {
    const secondCardPayload = {
      ...payload,
      issuerCardId: "card-456",
      issuerCardName: "Freedom",
      issuerCardLastDigits: "4567",
    };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: "Temporarily unavailable" }),
      }));
    storageGet.mockImplementation(async (key: string) => (
      key === enrolledStorageKey
        ? { [enrolledStorageKey]: [payload, secondCardPayload] }
        : {}
    ));
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: [],
      remainingRunIds: ["run-123"],
      failedRunIds: [],
    });
    expect(storageSet).toHaveBeenCalledWith({
      [enrolledStorageKey]: [secondCardPayload],
    });
  });

  it("returns a run as saved after every same-run card payload succeeds", async () => {
    const secondCardPayload = {
      ...payload,
      issuerCardId: "card-456",
      issuerCardName: "Freedom",
      issuerCardLastDigits: "4567",
    };
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })));
    storageGet.mockImplementation(async (key: string) => (
      key === enrolledStorageKey
        ? { [enrolledStorageKey]: [payload, secondCardPayload] }
        : {}
    ));
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: ["run-123"],
      remainingRunIds: [],
      failedRunIds: [],
    });
    expect(storageSet).toHaveBeenCalledWith({ [enrolledStorageKey]: [] });
  });

  it("drops an enrolled retry after a terminal member-scope failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ code: "context_stale" }),
    })));
    storageGet.mockImplementation(async (key: string) => (
      key === enrolledStorageKey ? { [enrolledStorageKey]: [payload] } : {}
    ));
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: [],
      remainingRunIds: [],
      failedRunIds: ["run-123"],
    });
    expect(storageSet).toHaveBeenCalledWith({ [enrolledStorageKey]: [] });
  });

  it("treats a terminal card failure as dominant over a transient card in the same run", async () => {
    const secondCardPayload = {
      ...payload,
      issuerCardId: "card-456",
      issuerCardName: "Freedom",
      issuerCardLastDigits: "4567",
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ code: "context_stale" }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: "try again" }),
      });
    vi.stubGlobal("fetch", fetchMock);
    storageGet.mockImplementation(async (key: string) => (
      key === enrolledStorageKey
        ? { [enrolledStorageKey]: [payload, secondCardPayload] }
        : {}
    ));
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: [],
      remainingRunIds: [],
      failedRunIds: ["run-123"],
    });
    expect(storageSet).toHaveBeenCalledWith({ [enrolledStorageKey]: [] });
  });

  it("removes a transient detected payload when the enrolled half of its run fails terminally", async () => {
    const sameRunDetectedPayload = {
      ...detectedPayload,
      runId: "run-123",
    };
    vi.stubGlobal("fetch", vi.fn(async (input: string) => (
      input.includes("offers-sync")
        ? {
            ok: false,
            status: 409,
            json: async () => ({ code: "context_stale" }),
          }
        : {
            ok: false,
            status: 503,
            json: async () => ({ error: "try again" }),
          }
    )));
    storageGet.mockImplementation(async (key: string) => {
      if (key === enrolledStorageKey) {
        return { [enrolledStorageKey]: [payload] };
      }
      if (key === detectedStorageKey) {
        return { [detectedStorageKey]: [sameRunDetectedPayload] };
      }
      return {};
    });
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: [],
      remainingRunIds: [],
      failedRunIds: ["run-123"],
    });
    expect(storageSet).toHaveBeenCalledWith({ [detectedStorageKey]: [] });
  });

  it("keeps successful retries pending when the queue update cannot be persisted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })));
    storageGet.mockImplementation(async (key: string) => (
      key === enrolledStorageKey ? { [enrolledStorageKey]: [payload] } : {}
    ));
    storageSet.mockImplementation(async (values: Record<string, unknown>) => {
      if (enrolledStorageKey in values) {
        throw new Error("storage quota exceeded");
      }
    });

    await expect(retryPendingOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: [],
      remainingRunIds: ["run-123"],
      failedRunIds: [],
    });
  });

  it("does not lose a newly queued save while retry persistence is finishing", async () => {
    const nextPayload = { ...payload, runId: "run-456", issuerCardId: "card-456" };
    const backing: Record<string, unknown> = { [enrolledStorageKey]: [payload] };
    storageGet.mockImplementation(async (key: string) => ({ [key]: backing[key] }));
    storageSet.mockImplementation(async (values: Record<string, unknown>) => {
      Object.assign(backing, values);
    });
    let resolveRetry: ((value: { ok: boolean; json: () => Promise<object> }) => void) | undefined;
    const retryResponse = new Promise<{ ok: boolean; json: () => Promise<object> }>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => retryResponse)
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: "Invalid or revoked token" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const retry = retryPendingOfferSyncs(householdScope);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const newSave = syncOffersToNextCard(nextPayload);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    resolveRetry?.({ ok: true, json: async () => ({}) });

    await expect(Promise.all([retry, newSave])).resolves.toEqual([
      { savedRunIds: ["run-123"], remainingRunIds: [], failedRunIds: [] },
      { status: "queued_for_retry", error: "Invalid or revoked token" },
    ]);
    expect(backing[enrolledStorageKey]).toEqual([nextPayload]);
  });
});

describe("syncDetectedOffersToNextCard", () => {
  it("reconciles a complete snapshot only after every smaller request is saved", async () => {
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return { ok: true, json: async () => ({}) };
    }));
    const offers = Array.from({ length: 25 }, (_, index) => ({
      ...detectedPayload.offers[0], issuerOfferId: `snapshot-${index}`,
    }));
    const snapshot = { complete: true, capturedAt: "2026-11-09T12:00:00.000Z",
      observedIssuerOfferIds: offers.map((offer) => offer.issuerOfferId) } satisfies NonNullable<DetectedOfferSyncPayload["snapshot"]>;
    await expect(syncDetectedOffersToNextCard({ ...detectedPayload, offers, snapshot })).resolves.toBe("saved");
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({ offers: offers.slice(0, 10), snapshot, reconcileSnapshot: false });
    expect(requests[1]).toMatchObject({ offers: offers.slice(10, 20), snapshot, reconcileSnapshot: false });
    expect(requests[2]).toMatchObject({ offers: offers.slice(20), snapshot, reconcileSnapshot: true });
  });

  it("keeps ordinary accounts on the legacy detected-offer route", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(null);
    vi.mocked(isLegacyHouseholdOperationMode).mockResolvedValue(true);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncDetectedOffersToNextCard({
      ...detectedPayload,
      scope: null,
    })).resolves.toBe("saved");

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/extension/offers-detected"),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          "X-Nextcard-Protocol-Version": "2",
        }),
      }),
    );
  });

  it("sends the frozen household target to the v2 detected-offer route", async () => {
    let requestBody: BodyInit | null | undefined;
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      requestBody = init?.body;
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncDetectedOffersToNextCard(detectedPayload)).resolves.toBe("saved");

    expect(JSON.parse(String(requestBody))).toMatchObject({
      memberId: "member-primary",
      contextRevision: "revision-1",
      memberLifecycleVersion: 1,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/extension/v2/offers-detected"),
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Nextcard-Extension-Version": "0.8.1",
          "X-Nextcard-Protocol-Version": "2",
        }),
      }),
    );
  });

  it("keeps the observed account and original observation time when syncing a partial Amex list", async () => {
    let requestBody: BodyInit | null | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) => {
      requestBody = init?.body;
      return { ok: true, json: async () => ({}) };
    }));
    storageGet.mockResolvedValue({});
    storageSet.mockResolvedValue(undefined);
    await syncDetectedOffersToNextCard({ ...detectedPayload, accountCardIds: ["card-123", "other-card"] });
    const wire = JSON.parse(String(requestBody));
    expect(wire.accountCardIds).toHaveLength(2);
    expect(wire.accountCardIds).toContain(wire.issuerCardId);
    expect(wire.accountCardIds.every((id: string) => /^v1:[a-f0-9]{64}$/.test(id))).toBe(true);
    expect(String(requestBody)).not.toContain('"other-card"');
    expect(wire.offers[0].detectedAt).toBe(detectedPayload.offers[0].detectedAt);
    expect(wire.snapshot).toBeUndefined();
    expect(wire.reconcileSnapshot).toBe(false);
  });

  it("serializes multi-card detected-offer saves", async () => {
    let resolveFirst: ((value: { ok: boolean; json: () => Promise<object> }) => void) | undefined;
    const firstResponse = new Promise<{ ok: boolean; json: () => Promise<object> }>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstResponse)
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    const first = syncDetectedOffersToNextCard(detectedPayload);
    const second = syncDetectedOffersToNextCard({
      ...detectedPayload,
      runId: "detected-run-456",
      issuerCardId: "card-456",
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveFirst?.({ ok: true, json: async () => ({}) });

    await expect(Promise.all([first, second])).resolves.toEqual(["saved", "saved"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("queues an authentication failure for a durable detected-offer retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "Invalid or revoked token" }),
    })));
    storageGet.mockResolvedValue({ [detectedStorageKey]: [] });
    storageSet.mockResolvedValue(undefined);

    await expect(syncDetectedOffersToNextCard(detectedPayload)).resolves.toBe("queued_for_retry");
    expect(storageSet).toHaveBeenCalledWith({
      [detectedStorageKey]: [detectedPayload],
    });
  });

  it("does not queue a detected save rejected for a stale member context", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ ok: false, code: "context_stale" }),
    })));

    await expect(syncDetectedOffersToNextCard(detectedPayload)).resolves.toBe(
      "failed",
    );
    expect(storageGet).not.toHaveBeenCalled();
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("does not recreate a detected retry queue after logout", async () => {
    let resolveResponse: ((value: {
      ok: boolean;
      status: number;
      json: () => Promise<object>;
    }) => void) | undefined;
    const response = new Promise<{
      ok: boolean;
      status: number;
      json: () => Promise<object>;
    }>((resolve) => { resolveResponse = resolve; });
    const fetchMock = vi.fn(() => response);
    vi.stubGlobal("fetch", fetchMock);

    const result = syncDetectedOffersToNextCard(detectedPayload);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    vi.mocked(getAuth).mockResolvedValue(null);
    resolveResponse?.({
      ok: false,
      status: 401,
      json: async () => ({ error: "Invalid or revoked token" }),
    });

    await expect(result).resolves.toBe("failed");
    expect(storageSet).not.toHaveBeenCalled();
  });
});

describe("pullOfferUrlCache", () => {
  const scopedEnrolledKey = "offerUrlCache::account%3Aowner-a::member-primary::1";
  const scopedDetectedKey = "detectedOfferUrlCache::account%3Aowner-a::member-primary::1";
  const scopedRevisionKey = "offerUrlCacheRevision::account%3Aowner-a::member-primary::1";
  const pulledOffer = { ...payload.offers[0], cardName: "Sapphire", cardLastDigits: "1234", issuer: "chase" };

  // chrome.storage.local round-trips values through JSON, so mirror that.
  function useMemoryStorage(initial: Record<string, unknown> = {}) {
    const data = new Map<string, unknown>(Object.entries(initial));
    storageGet.mockImplementation(async (keys: string | string[] | null) => {
      const wanted = keys === null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(wanted.filter((key) => data.has(key)).map((key) => [key, data.get(key)]));
    });
    storageSet.mockImplementation(async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, JSON.parse(JSON.stringify(value)));
    });
    storageRemove.mockImplementation(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    });
    return data;
  }

  function respondWith(...bodies: Array<unknown | (() => unknown)>) {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      const next = bodies.length > 1 ? bodies.shift() : bodies[0];
      const body = typeof next === "function" ? (next as () => unknown)() : next;
      if (body instanceof Error) throw body;
      if (body === "http-500") return { ok: false, status: 500, json: async () => ({}) };
      if (body === "bad-json") return { ok: true, json: async () => { throw new SyntaxError("bad json"); } };
      return { ok: true, json: async () => body };
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function sentRevision(fetchMock: ReturnType<typeof respondWith>, call: number) {
    return new URL(String(fetchMock.mock.calls[call][0])).searchParams.get("offerRevision");
  }

  it("caches merchant destinations without treating BofA portal URLs as merchants", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ offers: [
        { ...payload.offers[0], merchantUrl: "https://deals.merchant-rewards.com/offers/123", portalAction: "ready" },
        { ...payload.offers[0], merchantUrl: "https://secure.bankofamerica.com/", portalAction: "ready" },
        { ...payload.offers[0], merchantUrl: "https://example.com/", portalAction: "ready" },
      ] }),
    })));
    const data = useMemoryStorage();
    await pullOfferUrlCache(householdScope);
    expect(data.get(scopedEnrolledKey)).toEqual({
      "example.com": [expect.objectContaining({ merchantName: "Example", portalAction: "ready" })],
    });
    expect(data.get(scopedDetectedKey)).toEqual({});
  });

  it("keeps ordinary accounts on the legacy offer pull and cache", async () => {
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(null);
    vi.mocked(isLegacyHouseholdOperationMode).mockResolvedValue(true);
    const fetchMock = respondWith({ offers: [] });
    useMemoryStorage();

    await pullOfferUrlCache(null);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/extension/offers-pull?offerRevision=initial"),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          "X-Nextcard-Protocol-Version": "2",
        }),
      }),
    );
    expect(storageSet).toHaveBeenCalledWith({
      offerUrlCache: {},
      detectedOfferUrlCache: {},
    });
  });

  it("pulls and stores offers for the frozen household member scope", async () => {
    const fetchMock = respondWith({ offers: [] });
    useMemoryStorage();

    await pullOfferUrlCache(householdScope);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(
        "/extension/v2/offers-pull?memberId=member-primary&contextRevision=revision-1&memberLifecycleVersion=1&offerRevision=initial",
      ),
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Nextcard-Extension-Version": "0.8.1",
          "X-Nextcard-Protocol-Version": "2",
        }),
      }),
    );
    expect(storageSet).toHaveBeenCalledWith({
      [scopedEnrolledKey]: {},
      [scopedDetectedKey]: {},
    });
  });

  it("stores the revision with both caches and sends it back encoded on the next pull", async () => {
    const revision = "rev+a/b==&token=x";
    const fetchMock = respondWith(
      { offers: [pulledOffer], offerRevision: revision },
      { unchanged: true, offerRevision: revision },
    );
    const data = useMemoryStorage();

    await pullOfferUrlCache(householdScope);
    expect(sentRevision(fetchMock, 0)).toBe("initial");
    // Caches and revision land in one write so readers never see a mismatch.
    expect(storageSet).toHaveBeenCalledTimes(1);
    expect(Object.keys(storageSet.mock.calls[0][0]).sort()).toEqual(
      [scopedDetectedKey, scopedEnrolledKey, scopedRevisionKey].sort(),
    );
    const cachedBefore = data.get(scopedEnrolledKey);

    await pullOfferUrlCache(householdScope);
    const url = String(fetchMock.mock.calls[1][0]);
    expect(url).toContain(`offerRevision=${encodeURIComponent(revision).replace(/%20/g, "+")}`);
    expect(sentRevision(fetchMock, 1)).toBe(revision);
    expect(new URL(url).searchParams.get("token")).toBeNull();
    // An unchanged reply keeps both caches and writes nothing.
    expect(storageSet).toHaveBeenCalledTimes(1);
    expect(storageRemove).not.toHaveBeenCalled();
    expect(data.get(scopedEnrolledKey)).toEqual(cachedBefore);
  });

  it("never puts the auth token in the URL or uses it as the revision", async () => {
    vi.mocked(getAuth).mockResolvedValue({
      token: "secret-extension-token",
      name: null,
      email: null,
      signedInAt: "2026-07-28T12:00:00.000Z",
    });
    const fetchMock = respondWith(
      { offers: [], offerRevision: "rev-1" },
      { unchanged: true, offerRevision: "rev-1" },
    );
    const data = useMemoryStorage();

    await pullOfferUrlCache(householdScope);
    await pullOfferUrlCache(householdScope);

    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain("secret-extension-token");
    }
    expect(JSON.stringify(data.get(scopedRevisionKey))).not.toContain("secret-extension-token");
  });

  it("adopts a rotated revision from an unchanged reply without touching the caches", async () => {
    const fetchMock = respondWith(
      { offers: [pulledOffer], offerRevision: "rev-1" },
      { unchanged: true, offerRevision: "rev-2" },
      { unchanged: true, offerRevision: "rev-2" },
    );
    const data = useMemoryStorage();

    await pullOfferUrlCache(householdScope);
    const cachedBefore = data.get(scopedEnrolledKey);
    await pullOfferUrlCache(householdScope);
    expect(storageSet).toHaveBeenLastCalledWith({
      [scopedRevisionKey]: expect.objectContaining({ revision: "rev-2" }),
    });
    await pullOfferUrlCache(householdScope);

    expect(sentRevision(fetchMock, 2)).toBe("rev-2");
    expect(data.get(scopedEnrolledKey)).toEqual(cachedBefore);
  });

  it("falls back to full pulls against servers without conditional refresh", async () => {
    const fetchMock = respondWith(
      { offers: [pulledOffer], offerRevision: "rev-1" },
      { offers: [] },
      { offers: [] },
    );
    const data = useMemoryStorage();

    await pullOfferUrlCache(householdScope);
    await pullOfferUrlCache(householdScope);
    // The replaced caches no longer correspond to rev-1.
    expect(data.has(scopedRevisionKey)).toBe(false);
    expect(data.get(scopedEnrolledKey)).toEqual({});
    await pullOfferUrlCache(householdScope);

    expect(sentRevision(fetchMock, 1)).toBe("rev-1");
    expect(sentRevision(fetchMock, 2)).toBe("initial");
  });

  it.each([
    ["HTTP failure", "http-500"],
    ["network failure", new Error("offline")],
    ["unparseable JSON", "bad-json"],
    ["a non-object body", ["offers"]],
    ["offers that are not a list", { offers: "nope", offerRevision: "rev-9" }],
    ["a body with neither offers nor unchanged", { offerRevision: "rev-9" }],
    ["unchanged without a revision", { unchanged: true }],
    ["unchanged with an invalid revision", { unchanged: true, offerRevision: "has space" }],
  ])("keeps caches and revision on %s", async (_label, badReply) => {
    const fetchMock = respondWith(
      { offers: [pulledOffer], offerRevision: "rev-1" },
      badReply,
      { unchanged: true, offerRevision: "rev-1" },
    );
    const data = useMemoryStorage();
    await pullOfferUrlCache(householdScope);
    const snapshot = JSON.stringify([...data.entries()]);

    await pullOfferUrlCache(householdScope);
    expect(JSON.stringify([...data.entries()])).toBe(snapshot);
    await pullOfferUrlCache(householdScope);

    expect(sentRevision(fetchMock, 2)).toBe("rev-1");
  });

  it("ignores an unchanged reply to a request that held no revision", async () => {
    respondWith({ unchanged: true, offerRevision: "rev-1" });
    const data = useMemoryStorage({ [scopedEnrolledKey]: { "keep.com": [] } });

    await pullOfferUrlCache(householdScope);

    expect(storageSet).not.toHaveBeenCalled();
    expect(data.get(scopedEnrolledKey)).toEqual({ "keep.com": [] });
    expect(data.has(scopedRevisionKey)).toBe(false);
  });

  it.each([
    ["too long", "r".repeat(513)],
    ["the initial sentinel", "initial"],
    ["containing whitespace", "rev 1"],
    ["not a string", 42],
  ])("stores offers but no revision when the server revision is %s", async (_label, offerRevision) => {
    const fetchMock = respondWith({ offers: [pulledOffer], offerRevision });
    const data = useMemoryStorage();

    await pullOfferUrlCache(householdScope);
    await pullOfferUrlCache(householdScope);

    expect(data.get(scopedEnrolledKey)).toEqual({
      "example.com": [expect.objectContaining({ merchantName: "Example" })],
    });
    expect(data.has(scopedRevisionKey)).toBe(false);
    expect(sentRevision(fetchMock, 1)).toBe("initial");
  });

  it.each([
    ["the enrolled cache is missing", (data: Map<string, unknown>) => data.delete(scopedEnrolledKey)],
    ["the detected cache is missing", (data: Map<string, unknown>) => data.delete(scopedDetectedKey)],
    ["a cache was edited locally", (data: Map<string, unknown>) => data.set(scopedDetectedKey, { "other.com": [] })],
    ["the stored record is corrupt", (data: Map<string, unknown>) => data.set(scopedRevisionKey, { revision: "rev-1" })],
  ])("requests a full pull when %s", async (_label, mutate) => {
    const fetchMock = respondWith(
      { offers: [pulledOffer], offerRevision: "rev-1" },
      { offers: [pulledOffer], offerRevision: "rev-1" },
    );
    const data = useMemoryStorage();
    await pullOfferUrlCache(householdScope);

    mutate(data);
    await pullOfferUrlCache(householdScope);

    expect(sentRevision(fetchMock, 1)).toBe("initial");
  });

  it("does not reuse a revision across sign-ins or household contexts", async () => {
    const fetchMock = respondWith({ offers: [], offerRevision: "rev-1" });
    useMemoryStorage();
    await pullOfferUrlCache(householdScope);

    vi.mocked(getAuth).mockResolvedValue({
      token: "another-token",
      name: "Other",
      email: "other@example.com",
      signedInAt: "2026-07-29T12:00:00.000Z",
    });
    await pullOfferUrlCache(householdScope);
    expect(sentRevision(fetchMock, 1)).toBe("initial");

    const nextContext = { ...householdScope, contextRevision: "revision-2" };
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(nextContext);
    await pullOfferUrlCache(nextContext);
    expect(sentRevision(fetchMock, 2)).toBe("initial");
  });

  it("keeps each household member's revision separate", async () => {
    const otherMember = { ...householdScope, memberId: "member-two" };
    const fetchMock = respondWith(
      { offers: [], offerRevision: "rev-primary" },
      { offers: [], offerRevision: "rev-two" },
      { unchanged: true, offerRevision: "rev-primary" },
    );
    useMemoryStorage();

    await pullOfferUrlCache(householdScope);
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(otherMember);
    await pullOfferUrlCache(otherMember);
    vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue(householdScope);
    await pullOfferUrlCache(householdScope);

    expect(sentRevision(fetchMock, 1)).toBe("initial");
    expect(sentRevision(fetchMock, 2)).toBe("rev-primary");
  });

  it("drops the revision when an offer save rewrites the cache locally", async () => {
    respondWith({ offers: [pulledOffer], offerRevision: "rev-1" });
    const data = useMemoryStorage();
    await pullOfferUrlCache(householdScope);
    expect(data.has(scopedRevisionKey)).toBe(true);

    respondWith({});
    await syncOffersToNextCard({ ...payload, offers: [{ ...payload.offers[0], merchantUrl: "https://new.example" }] });

    expect(data.has(scopedRevisionKey)).toBe(false);
    expect(data.get(scopedEnrolledKey)).toHaveProperty(["new.example"]);
  });

  it("does not adopt an unchanged reply when the caches changed mid-request", async () => {
    let data = new Map<string, unknown>();
    respondWith(
      { offers: [pulledOffer], offerRevision: "rev-1" },
      () => {
        data.set(scopedEnrolledKey, { "edited.com": [] });
        return { unchanged: true, offerRevision: "rev-2" };
      },
    );
    data = useMemoryStorage();
    await pullOfferUrlCache(householdScope);

    await pullOfferUrlCache(householdScope);

    expect(data.get(scopedRevisionKey)).toEqual(expect.objectContaining({ revision: "rev-1" }));
    expect(data.get(scopedEnrolledKey)).toEqual({ "edited.com": [] });
  });

  it("discards a full reply when the household scope changed mid-request", async () => {
    respondWith(() => {
      vi.mocked(getCurrentHouseholdOperationScope).mockResolvedValue({
        ...householdScope,
        contextRevision: "revision-2",
      });
      return { offers: [pulledOffer], offerRevision: "rev-1" };
    });
    const data = useMemoryStorage();

    await pullOfferUrlCache(householdScope);

    expect(storageSet).not.toHaveBeenCalled();
    expect(data.size).toBe(0);
  });

  it("removes a full reply written as the user signed out", async () => {
    let generation = 0;
    vi.mocked(getAuthGeneration).mockImplementation(() => generation);
    respondWith({ offers: [pulledOffer], offerRevision: "rev-1" });
    const data = useMemoryStorage();
    storageSet.mockImplementation(async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, JSON.parse(JSON.stringify(value)));
      generation += 1;
    });

    try {
      await pullOfferUrlCache(householdScope);
    } finally {
      vi.mocked(getAuthGeneration).mockImplementation(() => 0);
    }

    expect(data.has(scopedEnrolledKey)).toBe(false);
    expect(data.has(scopedDetectedKey)).toBe(false);
    expect(data.has(scopedRevisionKey)).toBe(false);
  });

  it("coalesces callers that arrive while a pull is running into one follow-up pull", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async (_url: string) => {
      if (fetchMock.mock.calls.length === 1) await gate;
      return { ok: true, json: async () => ({ offers: [], offerRevision: "rev-1" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    useMemoryStorage();

    const first = pullOfferUrlCache(householdScope);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const second = pullOfferUrlCache(householdScope);
    const third = pullOfferUrlCache(householdScope);
    expect(third).toBe(second);

    release();
    await Promise.all([first, second, third]);

    // The follow-up started after the first finished, so it can send rev-1.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get("offerRevision")).toBe("rev-1");
  });

  it("does not share a pull between different household members", async () => {
    const fetchMock = respondWith({ offers: [] });
    useMemoryStorage();
    const otherMember = { ...householdScope, memberId: "member-two" };

    const pulls = [pullOfferUrlCache(householdScope), pullOfferUrlCache(otherMember)];
    expect(pulls[0]).not.toBe(pulls[1]);
    await Promise.all(pulls);

    // The non-selected member's pull runs its own scope check instead of sharing.
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("memberId")))
      .toEqual(["member-primary"]);
  });
});

describe("retryPendingDetectedOfferSyncs", () => {
  it("replays detected payloads and returns saved run ids", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })));
    storageGet.mockImplementation(async (key: string) => (
      key === detectedStorageKey
        ? { [detectedStorageKey]: [detectedPayload] }
        : {}
    ));
    storageSet.mockResolvedValue(undefined);

    await expect(retryPendingDetectedOfferSyncs(householdScope)).resolves.toEqual({
      savedRunIds: ["detected-run-123"],
      remainingRunIds: [],
      failedRunIds: [],
    });
    expect(storageSet).toHaveBeenCalledWith({ [detectedStorageKey]: [] });
  });
});


describe("shared Amex terms lookup", () => {
  const offers = [{ issuerOfferId: "one", merchantName: "Example", offerValue: "$10 back", expirationDate: "2026-12-31" }];
  it("distinguishes a cache miss from an unavailable lookup", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ cachedOfferIds: ["one"] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ cachedOfferIds: [] }) })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ cachedOfferIds: [false] }) });
    vi.stubGlobal("fetch", fetchMock);
    expect(await getCachedAmexOfferIds(offers)).toEqual(["one"]);
    expect(await getCachedAmexOfferIds(offers)).toEqual([]);
    expect(await getCachedAmexOfferIds(offers)).toBeNull();
    expect(await getCachedAmexOfferIds(offers)).toBeNull();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ offers });
    expect(await getCachedAmexOfferIds([{ issuerOfferId: 1 }])).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});


describe("bounded offer saves", () => {
  it.each(["headers", "body"])("queues enrolled and detected saves when response %s never arrive", async (stage) => {
    vi.useFakeTimers();
    const digest = vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
    storageGet.mockResolvedValue({});
    storageSet.mockResolvedValue(undefined);
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const waitForAbort = () => new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
      return stage === "headers" ? waitForAbort() : Promise.resolve({
        ok: true, json: waitForAbort,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const enrolled = syncOffersToNextCard(payload);
      await vi.advanceTimersByTimeAsync(64_001);
      await expect(enrolled).resolves.toEqual({
        status: "queued_for_retry", error: "Saving offers to nextcard timed out.",
      });
      expect(storageSet).toHaveBeenCalledWith({
        [enrolledStorageKey]: [expect.objectContaining({ runId: payload.runId })],
      });
      const detected = syncDetectedOffersToNextCard(detectedPayload);
      await vi.advanceTimersByTimeAsync(64_001);
      await expect(detected).resolves.toBe("queued_for_retry");
      expect(storageSet).toHaveBeenCalledWith({
        [detectedStorageKey]: [expect.objectContaining({ runId: detectedPayload.runId })],
      });
      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      digest.mockRestore();
      vi.useRealTimers();
    }
  });
});
