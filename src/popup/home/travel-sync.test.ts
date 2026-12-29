// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { idleTravelSync, FRONTIER_PROFILE_UNAVAILABLE } from "../../lib/travel-sync";
import type { TravelSyncState } from "../../lib/types";

const running: TravelSyncState = {
  ...idleTravelSync(),
  providerIds: ["frontier", "marriott", "aa"],
  status: "running",
  startedAt: "2026-09-09T12:00:00.000Z",
  currentProviderId: "frontier",
};

async function setup(initial = idleTravelSync()) {
  vi.resetModules();
  document.documentElement.innerHTML = readFileSync(process.cwd() + "/src/popup/popup.html", "utf8");
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    if (message.type === "START_TRAVEL_SYNC") return { ok: true, state: running };
    if (message.type === "CANCEL_TRAVEL_SYNC") return { ok: true, state: { ...running, status: "cancelled" } };
    return { ok: true, state: idleTravelSync() };
  });
  vi.stubGlobal("chrome", { runtime: { getURL: (path: string) => path, sendMessage } });
  const { createRuntimeStateStore } = await import("../../background/core/runtime-state");
  const { createTravelSyncView } = await import("./travel-sync");
  const { travelElements: ui } = await import("../dom");
  const states = createRuntimeStateStore().states;
  const continueSync = vi.fn(async () => true);
  let state = initial;
  let onConsent: () => void = () => { throw new Error("No pending travel consent"); };
  const view = createTravelSyncView({
    requestConsent(start) { onConsent = start; },
    continueSync,
    setState(next) { state = next; },
    redraw() { view.render(state, states); },
  });
  const show = (next = state) => {
    state = next;
    view.render(state, states);
  };
  show();
  return { ui, view, states, sendMessage, continueSync, show, consent: () => onConsent() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("shows the itinerary before opening any site and cancels delayed consent after backing out", async () => {
  const { ui, view, sendMessage, consent } = await setup();
  expect(ui.panel.hidden).toBe(true);
  view.prepare(running.providerIds);
  expect(ui.panel.hidden).toBe(false);
  expect(ui.queue.children).toHaveLength(3);
  expect(ui.duration.textContent).toBe("About 2 min");
  expect(ui.instructions.textContent).toContain("Continue sync");
  expect(document.activeElement).toBe(ui.title);
  ui.primary.click();
  ui.exit.click();
  consent();
  expect(ui.panel.hidden).toBe(true);
  expect(sendMessage).not.toHaveBeenCalled();
  view.prepare(running.providerIds);
  ui.primary.click();
  consent();
  consent();
  await vi.waitFor(() => expect(ui.panel.dataset.phase).toBe("running"));
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "START_TRAVEL_SYNC", providerIds: ["frontier", "marriott", "aa"],
  }));
});

it("binds Continue and Skip to the current account and keeps both out of confirmation and saving", async () => {
  const { ui, states, show, continueSync, sendMessage } = await setup(running);
  states.frontier.status = "waiting_for_login";
  states.frontier.accountPreparation = { attemptId: "attempt", memberDisplayName: "Alex" };
  show();
  expect(ui.instructions.textContent).toContain("Alex");
  expect(ui.primary.hidden).toBe(false);
  ui.primary.click();
  await vi.waitFor(() => expect(ui.skip.disabled).toBe(false));
  expect(continueSync).toHaveBeenCalledWith("frontier", "attempt");
  states.frontier.accountPreparation = null;
  states.frontier.status = "extracting";
  show();
  expect(ui.primary.hidden).toBe(true);
  expect(ui.skip.hidden).toBe(false);
  ui.skip.click();
  expect(sendMessage).toHaveBeenCalledWith({
    type: "SKIP_TRAVEL_SYNC_STEP", provider: "frontier", startedAt: running.startedAt,
  });
  await vi.waitFor(() => expect(ui.skip.disabled).toBe(false));
  states.marriott.status = "extracting";
  states.marriott.progressMessage = "Saving Marriott to nextcard...";
  show({ ...running, processedCount: 1, failedCount: 1, outcomes: { frontier: "skipped" }, currentProviderId: "marriott" });
  expect(ui.actions.hidden).toBe(true);
  states.marriott.status = "awaiting_confirmation";
  show();
  expect(ui.current.dataset.syncProvider).toBe("marriott");
  expect(ui.actions.hidden).toBe(true);
  ui.skip.click();
  ui.primary.click();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(continueSync).toHaveBeenCalledTimes(1);
});

it("explains a failed step and retries only the missed programs in wallet order", async () => {
  const { ui, states, show, sendMessage, consent } = await setup(running);
  states.frontier.error = FRONTIER_PROFILE_UNAVAILABLE;
  show({ ...running, processedCount: 1, failedCount: 1, outcomes: { frontier: "failed" }, currentProviderId: "marriott" });
  expect(ui.notice.textContent).toContain("miles didn’t load");
  expect(ui.position.textContent).toBe("Program 2 of 3");
  show({ ...running, status: "complete", currentProviderId: null, processedCount: 3, failedCount: 2,
    outcomes: { frontier: "failed", marriott: "synced", aa: "skipped" }, updatedAt: "2026-09-09T12:03:18.000Z" });
  expect(ui.duration.textContent).toBe("3:18 elapsed");
  expect(ui.position.textContent).toBe("1 of 3 synced");
  expect(ui.primary.textContent).toBe("Retry 2 programs");
  ui.primary.click();
  expect(ui.queue.children).toHaveLength(2);
  expect(ui.duration.textContent).toBe("About 1–2 min");
  expect(sendMessage).not.toHaveBeenCalled();
  ui.primary.click();
  consent();
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "START_TRAVEL_SYNC", providerIds: ["frontier", "aa"],
  }));
});

it("lets a member stop a reopened batch, recover from a failed request and return to rewards", async () => {
  const { ui, sendMessage } = await setup(running);
  sendMessage.mockRejectedValueOnce(new Error("network"));
  ui.exit.click();
  await vi.waitFor(() => expect(ui.error.hidden).toBe(false));
  expect(ui.exit.disabled).toBe(false);
  ui.exit.click();
  await vi.waitFor(() => expect(ui.panel.dataset.phase).toBe("cancelled"));
  expect(ui.error.hidden).toBe(true);
  ui.exit.click();
  await vi.waitFor(() => expect(ui.panel.hidden).toBe(true));
  expect(sendMessage.mock.calls.map(([message]) => message.type)).toEqual([
    "CANCEL_TRAVEL_SYNC", "CANCEL_TRAVEL_SYNC", "RESET_TRAVEL_SYNC_STATUS",
  ]);
});

it("scales the estimate with the itinerary and distinguishes it from elapsed time", async () => {
  const { ui, view, show } = await setup();
  const providerIds: TravelSyncState["providerIds"] = ["aa", "delta", "hilton", "ihg", "marriott", "southwest", "united", "hyatt"];
  view.prepare(providerIds);
  expect(ui.duration.textContent).toBe("About 5–6 min");
  show({ ...running, currentProviderId: "aa", startedAt: new Date(Date.now() - 60000).toISOString(), providerIds });
  expect(ui.duration.textContent).toContain("elapsed · About 5–6 min total");
  show({ ...running, status: "cancelled" });
  view.prepare(["aa"]);
  expect(ui.duration.textContent).toBe("Under a minute");
});
