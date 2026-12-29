import { describe, expect, it, vi } from "vitest";

import type { ProviderId } from "../lib/types";
import {
  TRAVEL_SYNC_RESULT_FRESHNESS_MS,
  TRAVEL_SYNC_STORAGE_KEY,
  createTravelSyncCoordinator,
} from "./travel-sync-coordinator";

function createStorage(initial?: unknown) {
  const values: Record<string, unknown> = initial === undefined
    ? {}
    : { [TRAVEL_SYNC_STORAGE_KEY]: initial };
  return {
    values,
    get: vi.fn(async (key: string) => ({ [key]: values[key] })),
    set: vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(values, patch);
    }),
    remove: vi.fn(async (key: string) => {
      delete values[key];
    }),
  };
}

function isProviderId(value: unknown): value is ProviderId {
  return value === "aa" || value === "marriott" || value === "hilton";
}

const memberScope = {
  accountScopeId: "household:one",
  memberId: "member:one",
  memberDisplayName: "Alex",
  memberLifecycleVersion: 2,
  contextRevision: "revision:one",
};

async function waitForStatus(
  coordinator: ReturnType<typeof createTravelSyncCoordinator>,
  expected: "complete" | "cancelled",
) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const state = await coordinator.getStatus();
    if (state.status === expected) return state;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Travel sync never reached ${expected}`);
}

describe("travel sync coordinator", () => {
  it("persists progress, runs sequentially, and continues after failure", async () => {
    const storage = createStorage();
    const events: string[] = [];
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      prepareProvider: async (providerId) => {
        events.push(`prepare:${providerId}`);
      },
      startProvider: async (providerId) => {
        events.push(`start:${providerId}`);
        return true;
      },
      waitForCompletion: async (providerId) => {
        events.push(`finish:${providerId}`);
        return { succeeded: providerId !== "aa" };
      },
      cancelProvider: vi.fn(async () => {}),
    });

    await coordinator.start(["aa", "marriott"]);
    const state = await waitForStatus(coordinator, "complete");

    expect(events).toEqual([
      "prepare:aa",
      "start:aa",
      "finish:aa",
      "prepare:marriott",
      "start:marriott",
      "finish:marriott",
    ]);
    expect(state).toMatchObject({
      status: "complete",
      processedCount: 2,
      failedCount: 1,
      outcomes: { aa: "failed", marriott: "synced" },
      currentProviderId: null,
    });
    expect(storage.set).toHaveBeenCalled();
  });

  it("remembers which programs were skipped, failed or completed after reopening", async () => {
    const storage = createStorage();
    const options = {
      storage, isProviderId,
      startProvider: async (provider: ProviderId) => provider !== "marriott",
      waitForCompletion: async (provider: ProviderId) => ({
        succeeded: provider === "hilton", skipped: provider === "aa",
      }),
      cancelProvider: async () => {},
    };
    const coordinator = createTravelSyncCoordinator(options);
    await coordinator.start(["aa", "marriott", "hilton"]);
    await waitForStatus(coordinator, "complete");
    expect(await createTravelSyncCoordinator(options).resume()).toMatchObject({
      status: "complete", processedCount: 3, failedCount: 2,
      outcomes: { aa: "skipped", marriott: "failed", hilton: "synced" },
    });
  });

  it("resumes the current provider after a worker restart", async () => {
    const storage = createStorage({
      status: "running",
      providerIds: ["aa", "marriott"],
      currentProviderId: "marriott",
      processedCount: 1,
      failedCount: 1,
      startedAt: "2026-08-31T10:00:00.000Z",
      updatedAt: "2026-08-31T10:01:00.000Z",
      cancelRequested: false,
      scope: memberScope,
    });
    const started: ProviderId[] = [];
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider: async (providerId) => {
        started.push(providerId);
        return true;
      },
      waitForCompletion: async () => ({ succeeded: true }),
      cancelProvider: vi.fn(async () => {}),
      getCurrentScope: vi.fn(async () => memberScope),
    });

    await coordinator.resume();
    const state = await waitForStatus(coordinator, "complete");

    expect(started).toEqual(["marriott"]);
    expect(state.processedCount).toBe(2);
    expect(state.failedCount).toBe(1);
  });

  it("refuses to resume a run for a different household member", async () => {
    const storage = createStorage({
      status: "running",
      providerIds: ["aa"],
      currentProviderId: "aa",
      processedCount: 0,
      failedCount: 0,
      startedAt: "2026-08-31T10:00:00.000Z",
      updatedAt: "2026-08-31T10:01:00.000Z",
      cancelRequested: false,
      scope: memberScope,
    });
    const startProvider = vi.fn(async () => true);
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider,
      waitForCompletion: vi.fn(async () => ({ succeeded: true })),
      cancelProvider: vi.fn(async () => {}),
      getCurrentScope: vi.fn(async () => ({
        ...memberScope,
        memberId: "member:two",
      })),
    });

    expect(await coordinator.resume()).toMatchObject({ status: "cancelled" });
    expect(startProvider).not.toHaveBeenCalled();
  });

  it("cancels an in-memory provider when its household scope changes", async () => {
    const storage = createStorage();
    let currentScope = memberScope;
    let finish = (_value: { succeeded: boolean }) => {};
    const completion = new Promise<{ succeeded: boolean }>((resolve) => {
      finish = resolve;
    });
    const cancelProvider = vi.fn(async () => {
      finish({ succeeded: false });
    });
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider: vi.fn(async () => true),
      waitForCompletion: () => completion,
      cancelProvider,
      getCurrentScope: vi.fn(async () => currentScope),
    });

    await coordinator.start(["aa", "marriott"]);
    await vi.waitFor(() => expect(storage.set).toHaveBeenCalled());
    currentScope = { ...memberScope, memberId: "member:two" };

    expect(await coordinator.getStatus()).toMatchObject({ status: "cancelled" });
    expect(cancelProvider).toHaveBeenCalledWith("aa");
  });

  it("persists the frozen household member scope when a run starts", async () => {
    const storage = createStorage();
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider: vi.fn(async () => false),
      waitForCompletion: vi.fn(async () => ({ succeeded: false })),
      cancelProvider: vi.fn(async () => {}),
      getCurrentScope: vi.fn(async () => memberScope),
    });

    await coordinator.start(["aa"]);
    await waitForStatus(coordinator, "complete");

    expect(storage.values[TRAVEL_SYNC_STORAGE_KEY]).toMatchObject({
      scope: memberScope,
    });
  });

  it("stops the batch when the next provider cannot retain the frozen scope", async () => {
    const storage = createStorage();
    const startProvider = vi.fn(async () => true);
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      prepareProvider: vi.fn(async (providerId) => providerId !== "marriott"),
      startProvider,
      waitForCompletion: vi.fn(async () => ({ succeeded: true })),
      cancelProvider: vi.fn(async () => {}),
      getCurrentScope: vi.fn(async () => memberScope),
    });

    await coordinator.start(["aa", "marriott"]);
    const state = await waitForStatus(coordinator, "cancelled");

    expect(state.processedCount).toBe(1);
    expect(startProvider).toHaveBeenCalledTimes(1);
    expect(startProvider).toHaveBeenCalledWith("aa");
  });

  it("uses one resume loop when startup and status requests race", async () => {
    const storage = createStorage({
      status: "running",
      providerIds: ["aa"],
      currentProviderId: "aa",
      processedCount: 0,
      failedCount: 0,
      startedAt: "2026-08-31T10:00:00.000Z",
      updatedAt: "2026-08-31T10:01:00.000Z",
      cancelRequested: false,
    });
    let finish = (_value: { succeeded: boolean }) => {};
    const completion = new Promise<{ succeeded: boolean }>((resolve) => {
      finish = resolve;
    });
    const startProvider = vi.fn(async () => true);
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider,
      waitForCompletion: () => completion,
      cancelProvider: vi.fn(async () => {}),
    });

    await Promise.all([coordinator.resume(), coordinator.getStatus()]);
    await vi.waitFor(() => expect(startProvider).toHaveBeenCalledTimes(1));
    expect(storage.get).toHaveBeenCalledTimes(1);
    finish({ succeeded: true });
    await waitForStatus(coordinator, "complete");
  });

  it("honors a persisted cancellation before resuming any provider", async () => {
    const storage = createStorage({
      status: "running",
      providerIds: ["aa", "marriott"],
      currentProviderId: "aa",
      processedCount: 0,
      failedCount: 0,
      startedAt: "2026-08-31T10:00:00.000Z",
      updatedAt: "2026-08-31T10:01:00.000Z",
      cancelRequested: true,
    });
    const startProvider = vi.fn(async () => true);
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider,
      waitForCompletion: vi.fn(async () => ({ succeeded: true })),
      cancelProvider: vi.fn(async () => {}),
    });

    await coordinator.resume();
    const state = await waitForStatus(coordinator, "cancelled");

    expect(startProvider).not.toHaveBeenCalled();
    expect(state.processedCount).toBe(0);
  });

  it("cancels the current provider and never starts a later provider", async () => {
    const storage = createStorage();
    let completeCurrent: ((value: { succeeded: boolean }) => void) | null = null;
    const cancelProvider = vi.fn(async () => {
      completeCurrent?.({ succeeded: false });
    });
    const started: ProviderId[] = [];
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider: async (providerId) => {
        started.push(providerId);
        return true;
      },
      waitForCompletion: () => new Promise((resolve) => {
        completeCurrent = resolve;
      }),
      cancelProvider,
    });

    await coordinator.start(["aa", "marriott"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await coordinator.cancel();
    const state = await waitForStatus(coordinator, "cancelled");

    expect(cancelProvider).toHaveBeenCalledWith("aa");
    expect(started).toEqual(["aa"]);
    expect(state.processedCount).toBe(1);
    expect(state.failedCount).toBe(1);
  });

  it("cancels a provider that starts after cancellation was requested", async () => {
    const storage = createStorage();
    let finishStart = (_started: boolean) => {};
    const startProvider = vi.fn(() => new Promise<boolean>((resolve) => {
      finishStart = resolve;
    }));
    const cancelProvider = vi.fn(async () => {});
    const waitForCompletion = vi.fn(async () => ({ succeeded: true }));
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider,
      waitForCompletion,
      cancelProvider,
    });

    await coordinator.start(["aa", "marriott"]);
    await vi.waitFor(() => expect(startProvider).toHaveBeenCalledOnce());
    const cancellation = coordinator.cancel();
    await vi.waitFor(() => expect(cancelProvider).toHaveBeenCalledOnce());
    finishStart(true);
    await cancellation;

    const state = await waitForStatus(coordinator, "cancelled");
    expect(cancelProvider).toHaveBeenCalledTimes(2);
    expect(waitForCompletion).not.toHaveBeenCalled();
    expect(state.processedCount).toBe(0);
  });

  it("expires terminal status after one hour", async () => {
    const updatedAt = "2026-08-31T10:00:00.000Z";
    const updatedAtMs = Date.parse(updatedAt);
    const storage = createStorage({
      status: "complete",
      providerIds: ["aa"],
      currentProviderId: null,
      processedCount: 1,
      failedCount: 0,
      startedAt: updatedAt,
      updatedAt,
      cancelRequested: false,
    });
    const coordinator = createTravelSyncCoordinator({
      storage,
      isProviderId,
      startProvider: vi.fn(async () => true),
      waitForCompletion: vi.fn(async () => ({ succeeded: true })),
      cancelProvider: vi.fn(async () => {}),
      now: () => updatedAtMs + TRAVEL_SYNC_RESULT_FRESHNESS_MS + 1,
    });

    expect(await coordinator.getStatus()).toMatchObject({ status: "idle" });
    expect(storage.remove).toHaveBeenCalledWith(TRAVEL_SYNC_STORAGE_KEY);
  });
});

it("clears a hung scan and ignores its late result after another scan starts", async () => {
  const storage = createStorage();
  let finishOld!: (result: { succeeded: boolean }) => void;
  const oldResult = new Promise<{ succeeded: boolean }>((resolve) => { finishOld = resolve; });
  const waitForCompletion = vi.fn((provider: ProviderId) => provider === "aa"
    ? oldResult : Promise.resolve({ succeeded: true }));
  const startProvider = vi.fn(async () => true);
  const coordinator = createTravelSyncCoordinator({
    storage, isProviderId, startProvider, waitForCompletion,
    cancelProvider: () => new Promise(() => {}),
  });
  await coordinator.start(["aa", "hilton"]);
  await vi.waitFor(() => expect(waitForCompletion).toHaveBeenCalledWith("aa", expect.any(Function)));
  await coordinator.clear();
  expect(storage.values[TRAVEL_SYNC_STORAGE_KEY]).toBeUndefined();
  await coordinator.start(["marriott"]);
  const completed = await waitForStatus(coordinator, "complete");
  finishOld({ succeeded: false });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await coordinator.getStatus()).toEqual(completed);
  expect(startProvider.mock.calls).toHaveLength(2);
});

it("does not start a provider whose preparation finishes after account cleanup", async () => {
  const storage = createStorage();
  let finishPreparation!: () => void;
  const prepareProvider = vi.fn(() => new Promise<void>((resolve) => { finishPreparation = resolve; }));
  const startProvider = vi.fn(async () => true);
  const coordinator = createTravelSyncCoordinator({
    storage, isProviderId, prepareProvider, startProvider,
    waitForCompletion: async () => ({ succeeded: true }),
    cancelProvider: async () => {},
  });
  await coordinator.start(["aa"]);
  await vi.waitFor(() => expect(prepareProvider).toHaveBeenCalled());
  await coordinator.clear();
  finishPreparation();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(startProvider).not.toHaveBeenCalled();
  expect((await coordinator.getStatus()).status).toBe("idle");
  expect(storage.values[TRAVEL_SYNC_STORAGE_KEY]).toBeUndefined();
});

it("ignores a cancellation that finishes after a new account's scan", async () => {
  const storage = createStorage();
  let finishCancel!: () => void;
  const pendingCancel = new Promise<void>((resolve) => { finishCancel = resolve; });
  const cancelProvider = vi.fn(() => pendingCancel);
  const waitForCompletion = vi.fn((provider: ProviderId) => provider === "aa"
    ? new Promise<{ succeeded: boolean }>(() => {})
    : Promise.resolve({ succeeded: true }));
  const coordinator = createTravelSyncCoordinator({
    storage, isProviderId, cancelProvider, waitForCompletion,
    startProvider: async () => true,
  });
  await coordinator.start(["aa"]);
  await vi.waitFor(() => expect(waitForCompletion).toHaveBeenCalled());
  const cancellation = coordinator.cancel();
  await vi.waitFor(() => expect(cancelProvider).toHaveBeenCalled());
  await coordinator.clear();
  await coordinator.start(["marriott"]);
  const completed = await waitForStatus(coordinator, "complete");
  finishCancel();
  await cancellation;
  expect(await coordinator.getStatus()).toEqual(completed);
});

it("rejects a start from another wallet and a late Stop all from a previous batch", async () => {
  const startProvider = vi.fn(async () => true);
  let finish!: (result: { succeeded: boolean }) => void;
  const completion = new Promise<{ succeeded: boolean }>(resolve => { finish = resolve; });
  const cancelProvider = vi.fn(async () => { finish({ succeeded: false }); });
  const coordinator = createTravelSyncCoordinator({
    storage: createStorage(), isProviderId, getCurrentScope: async () => memberScope,
    startProvider, cancelProvider, waitForCompletion: () => completion,
  });
  await expect(coordinator.start(["aa"], { ...memberScope, memberId: "different-member" }))
    .rejects.toThrow("household_scope_changed");
  expect(startProvider).not.toHaveBeenCalled();
  const active = await coordinator.start(["aa"], memberScope);
  await vi.waitFor(() => expect(startProvider).toHaveBeenCalledOnce());
  expect(await coordinator.cancel("stale")).toMatchObject({ status: "running" });
  expect(cancelProvider).not.toHaveBeenCalled();
  expect(await coordinator.cancel(active.startedAt)).toMatchObject({ status: "cancelled" });
  expect(cancelProvider).toHaveBeenCalledWith("aa");
});
