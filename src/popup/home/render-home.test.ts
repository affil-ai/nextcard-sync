// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import type {
  ExtensionRewardsSummary,
  ProviderSyncState,
} from "../../lib/types";
import {
  getConnectedTravelProviderIds,
  hasConnectedRewards,
} from "./home-state";

const summary: ExtensionRewardsSummary = {
  provider: "chase",
  loyaltyAccountId: "account-1",
  rewardsProgramId: "program-1",
  programSlug: "chase",
  programName: "Chase Ultimate Rewards",
  iconUrl: null,
  pointsBalance: 100_000,
  statusLevel: null,
  cardCount: 2,
  benefitCount: 1,
  lastSyncedAt: "2026-07-28T12:00:00.000Z",
  dashboardPath: "/dashboard/rewards?program=chase",
};

const syncedState: ProviderSyncState = {
  status: "done",
  data: null,
  error: null,
  lastSyncedAt: "2026-07-28T12:00:00.000Z",
  progressMessage: null,
};

describe("hasConnectedRewards", () => {
  it("keeps the setup intro for a true first-time user", () => {
    expect(hasConnectedRewards({}, [], false)).toBe(false);
  });

  it("recognizes server summaries after an extension reinstall", () => {
    expect(hasConnectedRewards({}, [summary], false)).toBe(true);
  });

  it("recognizes completed local sync state", () => {
    expect(
      hasConnectedRewards({ chase: syncedState }, [], false),
    ).toBe(true);
  });

  it("preserves the completed onboarding state between sessions", () => {
    expect(hasConnectedRewards({}, [], true)).toBe(true);
  });
});

describe("getConnectedTravelProviderIds", () => {
  it("returns connected airline and hotel programs in display order", () => {
    const summaries: ExtensionRewardsSummary[] = [
      { ...summary, provider: "hilton", programName: "Hilton Honors" },
      { ...summary, provider: "chase" },
      { ...summary, provider: "aa", programName: "American Airlines AAdvantage" },
      { ...summary, provider: "aa", loyaltyAccountId: "account-2" },
    ];

    expect(getConnectedTravelProviderIds(summaries, [])).toEqual([
      "hilton",
      "aa",
    ]);
  });

  it("excludes travel programs locked by the current plan", () => {
    const summaries: ExtensionRewardsSummary[] = [
      { ...summary, provider: "aa" },
      { ...summary, provider: "hilton" },
    ];

    expect(getConnectedTravelProviderIds(summaries, ["hilton"])).toEqual([
      "aa",
    ]);
  });
});


it("lets a saved program cancel its active sync directly from the summary card", async () => {
  document.documentElement.innerHTML = readFileSync(`${process.cwd()}/src/popup/popup.html`, "utf8");
  vi.stubGlobal("chrome", { runtime: { getURL: (path: string) => path }, storage: { local: { set: vi.fn() } } });
  try {
    const { createHomeRenderer } = await import("./render-home");
    const { createRuntimeStateStore } = await import("../../background/core/runtime-state");
    const states = createRuntimeStateStore().states;
    states.capitalone = { ...states.capitalone, ...syncedState, status: "waiting_for_login" };
    const onSummaryCancelRequested = vi.fn();
    const onSummarySyncRequested = vi.fn();
    const onAccountReady = vi.fn(async () => true);
    const providerList = document.createElement("div");
    const render = createHomeRenderer({
      providerList, tourTooltip: document.createElement("div"),
      getFirstSyncCompleted: () => true, getExtensionProfile: () => null,
      getRewardsSummaries: () => [{ ...summary, provider: "capitalone", programName: "Capital One Miles" }],
      markFirstSyncCompleted() {}, onProviderSelected() {}, onLockedProviderSelected() {},
      onSummaryRemoveRequested: async () => ({ ok: true }), onSummarySelected() {}, onSummarySyncRequested, onSummaryCancelRequested, onAccountReady,
      onSyncAllRequested() {},
    });
    render(states);
    expect(providerList.querySelector(".rewards-summary-sync")).toBeNull();
    expect(providerList.querySelector(".rewards-sync-progress")?.textContent).toContain("Finish sign-in and verification in the Capital One tab");
    states.capitalone.accountPreparation = { attemptId: "member-run", memberDisplayName: "Mom" };
    render(states);
    const continueButton = providerList.querySelector(".rewards-sync-progress button");
    if (!(continueButton instanceof HTMLButtonElement)) throw new Error("Missing account preparation action");
    expect(continueButton.textContent).toBe("Continue sync");
    expect(providerList.querySelector(".rewards-sync-title")?.textContent).toBe("Sync for Mom");
    expect(providerList.querySelector(".rewards-sync-help")?.textContent).toBe("Sign in to Capital One, then continue when the right account is open.");
    expect(providerList.querySelector(".rewards-summary-card")?.textContent).not.toContain("Updating your saved balance");
    continueButton.click();
    expect(onAccountReady).toHaveBeenCalledWith("capitalone", "member-run");
    states.capitalone.accountPreparation = null;
    states.capitalone.status = "extracting";
    states.capitalone.progressMessage = "Reading card 2 of 4 <account>";
    render(states);
    expect(providerList.querySelector(".rewards-sync-progress")?.textContent).toContain("Reading card 2 of 4 <account>");
    expect(providerList.querySelector(".rewards-sync-progress account")).toBeNull();
    states.capitalone.progressMessage = "Reading card 3 of 4";
    render(states);
    expect(providerList.querySelector(".rewards-sync-progress")?.textContent).toContain("Reading card 3 of 4");
    expect(providerList.querySelector(".rewards-sync-progress")?.textContent).toContain("Keep the Capital One tab open");
    expect(providerList.querySelectorAll(".rewards-sync-stop")).toHaveLength(1);
    const stop = providerList.querySelector(".rewards-summary-header .rewards-sync-stop");
    if (!(stop instanceof HTMLButtonElement)) throw new Error("Missing stop icon");
    expect(stop.getAttribute("aria-label")).toBe("Stop Capital One sync");
    stop.click();
    expect(onSummaryCancelRequested).toHaveBeenCalledWith("capitalone");
    expect(onSummaryCancelRequested).toHaveBeenCalledTimes(1);
    expect(onSummarySyncRequested).not.toHaveBeenCalled();
    states.capitalone.status = "done";
    render(states);
    const retry = providerList.querySelector(".rewards-summary-sync");
    if (!(retry instanceof HTMLButtonElement)) throw new Error("Missing sync action");
    expect(retry.textContent).toBe("Sync again");
    expect(providerList.querySelector(".rewards-summary-header .rewards-sync-stop")).toBeNull();
    states.aa.status = "waiting_for_login";
    render(states);
    const firstSyncStop = providerList.querySelector(".provider-card-row > .rewards-sync-stop");
    if (!(firstSyncStop instanceof HTMLButtonElement)) throw new Error("Missing first-sync stop icon");
    firstSyncStop.click();
    expect(onSummaryCancelRequested).toHaveBeenCalledWith("aa");
    retry.click();
    expect(onSummarySyncRequested).toHaveBeenCalledWith("capitalone");
    expect(retry.classList.contains("rewards-summary-primary")).toBe(true);
    states.capitalone.status = "awaiting_confirmation";
    render(states);
    expect(providerList.querySelector(".rewards-summary-sync")).toBeNull();
    expect(providerList.querySelector(".rewards-summary-card")?.textContent).toContain("Not saved yet");
    expect(providerList.querySelector(".rewards-summary-card .rewards-sync-progress")).toBeNull();
    expect(providerList.querySelector(".rewards-summary-card .rewards-summary-details")).toBeNull();
    states.aa.status = "awaiting_confirmation";
    render(states);
    expect(providerList.querySelector('[data-sync-provider="aa"] button')?.hasAttribute("disabled")).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});


it("confirms a program removal, keeps failed requests visible, and retries the exact row", async () => {
  vi.stubGlobal("chrome", {
    runtime: { getURL: (path: string) => path },
    storage: { local: { set: vi.fn() } },
  });
  const { createHomeRenderer } = await import("./render-home");
  const { createRuntimeStateStore } =
    await import("../../background/core/runtime-state");
  const states = createRuntimeStateStore().states;
  states.chase = { ...states.chase, ...syncedState, data: { memberNumber: "ABCDE98765" } };
  const openProgram = vi.fn();
  const remove = vi
    .fn()
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true });
  const providerList = document.createElement("div");
  const render = createHomeRenderer({
    providerList,
    tourTooltip: document.createElement("div"),
    getFirstSyncCompleted: () => true,
    getExtensionProfile: () => null,
    getRewardsSummaries: () => [summary],
    markFirstSyncCompleted() {},
    onProviderSelected() {},
    onLockedProviderSelected() {},
    onSummarySelected: openProgram,
    onSummaryRemoveRequested: remove,
    onSummarySyncRequested() {},
    onSummaryCancelRequested() {},
    onAccountReady: async () => true,
    onSyncAllRequested() {},

  });
  const click = (selector: string) => {
    const button = providerList.querySelector(selector);
    if (!(button instanceof HTMLButtonElement))
      throw new Error(`Missing ${selector}`);
    button.click();
  };
  render(states);
  click(".rewards-summary-details");
  expect(openProgram).toHaveBeenCalledWith(summary);
  expect(providerList.textContent).not.toContain("98765");
  expect(providerList.textContent).not.toContain("ABCDE");
  providerList.querySelector("summary")?.click();
  expect(providerList.querySelector("details")?.open).toBe(true);
  click(".rewards-summary-remove");
  expect(providerList.querySelector(".rewards-remove-confirmation strong")?.textContent).toContain(summary.programName);
  expect(providerList.textContent).toContain("Your history stays saved");
  expect(remove).not.toHaveBeenCalled();
  click(".rewards-remove-cancel");
  expect(providerList.querySelector(".rewards-remove-confirm")).toBeNull();
  click(".rewards-summary-remove");
  click(".rewards-remove-confirm");
  await vi.waitFor(() =>
    expect(providerList.querySelector('[role="alert"]')).not.toBeNull(),
  );
  expect(providerList.querySelector(".rewards-summary-card")).not.toBeNull();
  click(".rewards-remove-confirm");
  await vi.waitFor(() =>
    expect(providerList.querySelector(".rewards-remove-confirm")).toBeNull(),
  );
  expect(remove).toHaveBeenNthCalledWith(1, summary);
  expect(remove).toHaveBeenNthCalledWith(2, summary);
  vi.unstubAllGlobals();
});
