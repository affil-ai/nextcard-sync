// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOfferOperation, type OfferOperationSnapshot, type OfferOperationCard, type OfferOperationState } from "../lib/offer-operation";

let removeDocumentListeners = () => {};
beforeEach(() => {
  const listeners = vi.spyOn(document, "addEventListener");
  removeDocumentListeners = () => {
    for (const [type, listener, options] of listeners.mock.calls) {
      document.removeEventListener(type, listener, options);
    }
    listeners.mockRestore();
  };
});
afterEach(() => { removeDocumentListeners(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("keeps card-specific choices through confirmation and releases review with Cancel", async () => {
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(`${process.cwd()}/src/popup/popup.html`, "utf8");
  const cards: OfferOperationCard[] = ["one", "two"].map((key, index) => ({ key, name: `Card ${index + 1}`, lastDigits: index === 0 ? "1234" : "5678",
    availableCount: 1, countStatus: "complete",
    offers: [{ id: `${key}-offer`, name: `Merchant ${index + 1}`, value: "10% back", details: "Eligible purchases", terms: "Up to $10" }],
  }));
  const ready: OfferOperationState = { ...createOfferOperation("chase", "run"), phase: "ready_to_add",
    checkedAt: new Date().toISOString(), ownedTabId: 42, cards };
  let snapshot: OfferOperationSnapshot = { active: ready, history: { chase: ready } };
  const listeners: Array<(message: Record<string, unknown>) => void> = [];
  const usage = { accountLevel: "pro", used: 0, remaining: null, limit: null };
  let finishUsage: ((value: typeof usage) => void) | undefined;
  const usageReady = new Promise<typeof usage>((resolve) => { finishUsage = resolve; });
  let profileReady = false;
  let delayedPoll: Promise<OfferOperationSnapshot> | null = null;
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    switch (message.type) {
      case "GET_AUTH_STATE": return { token: "test-token", email: "test@example.com", signedInAt: "test" };
      case "GET_EXTENSION_PROFILE": return profileReady ? { accountLevel: "pro", offersFirstUiEnabled: true } : null;
      case "GET_OFFER_ACTIVATION_USAGE": return usageReady;
      case "GET_OFFER_OPERATION_STATUS": return delayedPoll ?? snapshot;
      case "START_OFFER_ENROLLMENT": return { ok: true };
      case "FINISH_OFFER_REVIEW": snapshot = { ...snapshot, active: null }; return { ok: true };
      default: return null;
    }
  });
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: (listener: (typeof listeners)[number]) => listeners.push(listener) }, getManifest: () => ({ version: "0.8.5" }), getURL: (path: string) => path },
    storage: { local: { get: async () => ({ disclosureAccepted: false, consentGiven: true, firstSyncCompleted: true,
      offersIntroVersion: 0, offerConsentVersion: 100 }), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {}, removeListener: () => {} } },
    tabs: { create: vi.fn(), query: async () => [] }, windows: { getCurrent: async () => ({ id: 1 }) } });
  await import("./app");
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "GET_EXTENSION_PROFILE" }));
  expect(document.getElementById("loadingView")?.classList.contains("active")).toBe(true);
  expect(document.getElementById("disclosureView")?.classList.contains("active")).toBe(false);
  // Advance the popup's 500 ms poll explicitly. Replaying nine snapshots
  // otherwise spends almost the entire test timeout in real waits.
  const nextPoll = () => vi.advanceTimersByTimeAsync(500);
  profileReady = true;
  await nextPoll();
  expect(document.querySelectorAll("#chaseOfferCardChoices .offer-card-choice")).toHaveLength(2);
  expect(document.querySelector("#chaseOffersReview input")).toBeNull();
  expect(document.getElementById("chaseOffersRunBtn")?.hidden).toBe(true);
  document.querySelector<HTMLButtonElement>("#chaseOfferCardChoices .offer-card-choice")?.click();
  expect(document.querySelectorAll("#chaseOffersReview input")).toHaveLength(1);
  expect(document.getElementById("homeView")?.classList.contains("active")).toBe(true);
  expect(document.getElementById("disclosureView")?.classList.contains("active")).toBe(false);
  const run = document.getElementById("chaseOffersRunBtn");
  if (!(run instanceof HTMLButtonElement)) throw new Error("Missing activation button");
  expect(run.disabled).toBe(true);
  expect(run.textContent).toBe("Loading activation allowance…");
  expect(document.getElementById("chaseOffersQuotaNotice")).toBeNull();
  finishUsage?.(usage);
  await vi.waitFor(() => expect(run.textContent).toContain("Activate 1"));
  const first = document.querySelector("#chaseOffersReview input");
  if (!(first instanceof HTMLInputElement)) throw new Error("Missing offer choice");
  expect(first.checked).toBe(true);
  first.click();
  expect(run.disabled).toBe(true);
  const bulk = document.getElementById("chaseOffersRunAllBtn");
  expect(bulk?.hidden).toBe(true);
  first.click();
  expect(bulk?.hidden).toBe(true);
  expect(run.textContent).toBe("Activate 1 offer"); expect(run.disabled).toBe(false);
  run.click();
  expect(document.getElementById("offerConfirmBody")?.textContent).toContain("1234");
  expect(document.getElementById("offerConfirmCards")?.hidden).toBe(true);
  const secondCard = document.querySelectorAll("#chaseOfferCardChoices button")[1];
  if (!(secondCard instanceof HTMLButtonElement)) throw new Error("Missing second card");
  secondCard.click();
  document.getElementById("offerConfirmContinue")?.click();
  expect(run.disabled).toBe(true);
  run.click();
  expect(document.getElementById("offerConfirmModal")?.classList.contains("visible")).toBe(false);
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "START_OFFER_ENROLLMENT",
    runId: "run", selectedCardKeys: ["one"], selectedOfferIdsByCard: { one: ["one-offer"] }, total: 1 })));
  // Simulate a slow ready response arriving after a more recent progress update.
  let resolvePoll: ((value: OfferOperationSnapshot) => void) | undefined;
  delayedPoll = new Promise((resolve) => { resolvePoll = resolve; });
  await vi.advanceTimersByTimeAsync(500);
  delayedPoll = null;
  const adding: OfferOperationState = { ...ready, phase: "adding", total: 119, processed: 34, added: 0 };
  snapshot = { active: adding, history: { chase: adding } };
  await nextPoll();
  expect(document.getElementById("chaseOffersProgressDetail")?.textContent).toBe("Processing 34 of 119");
  resolvePoll?.({ active: ready, history: { chase: ready } });
  await vi.advanceTimersByTimeAsync(0);
  expect(document.getElementById("chaseOffersRunning")?.style.display).not.toBe("none");
  expect(document.getElementById("chaseOffersProgressBar")?.style.width).toBe(`${34 / 119 * 100}%`);
  const verifying: OfferOperationState = { ...adding, processed: 119, verifying: true };
  snapshot = { active: verifying, history: { chase: verifying } };
  await nextPoll();
  expect(document.getElementById("chaseOffersProgressDetail")?.textContent).toBe("Verifying activations…");
  for (const listener of listeners) listener({ type: "CHASE_OFFERS_COMPLETE", runId: ready.runId, added: 1 });
  expect(document.getElementById("chaseOffersDone")?.style.display).toBe("none");
  const outcome: OfferOperationState = {
    ...verifying, phase: "completed", verifying: false, added: 1, activatedMerchant: "Coffee & Tea", activationRecordedAt: new Date(1796905800000).toISOString(), saveStatus: "saving", remaining: 0,
  };
  snapshot = { active: null, history: { chase: outcome } };
  await nextPoll();
  const resultLink = document.querySelector<HTMLButtonElement>("#chaseOffersDone [data-view-offers]");
  const milestone = document.getElementById("offersSetupMilestone");
  expect(document.getElementById("chaseOffersSummary")?.textContent).toBe("Saving to nextcard…");
  expect(resultLink?.hidden).toBe(true);
  expect(milestone?.hidden).toBe(true);
  expect(document.getElementById("chaseOffersDone")?.textContent).not.toContain("close its tab");
  expect(document.querySelector("#chaseOffersDone .is-saving")).not.toBeNull();
  document.getElementById("rewardsTab")?.click();
  const offerTab = document.getElementById("offersTab");
  expect(offerTab?.textContent).toBe("Offers · Saving");
  outcome.saveStatus = "queued_for_retry";
  await nextPoll();
  expect(document.getElementById("chaseOffersRetrySave")).not.toBeNull();
  expect(milestone?.hidden).toBe(true);
  expect(resultLink?.hidden).toBe(true);
  expect(offerTab?.textContent).toBe("Offers · Pending");
  outcome.saveStatus = "saved";
  await nextPoll();
  expect(resultLink?.hidden).toBe(false);
  expect(offerTab?.textContent).toBe("Offers · Saved");
  expect(document.querySelector("#chaseOffersDone .is-saving")).toBeNull();
  offerTab?.click();
  expect(offerTab?.textContent).toBe("Offers");
  expect(milestone?.hidden).toBe(false);
  expect(document.getElementById("chaseOffersCard")?.classList.contains("is-review")).toBe(true);
  resultLink?.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(chrome.tabs.create).toHaveBeenCalledWith({ active: true, url: expect.stringContaining("q=Coffee+%26+Tea") });
  expect(chrome.tabs.create).toHaveBeenCalledWith({ active: true, url: expect.stringContaining("activation=chase.1796905800000") });
  await vi.advanceTimersByTimeAsync(1200);
  expect(document.getElementById("chaseOffersSummary")?.textContent).toContain("1 offer activated · saved to nextcard");
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "START_OFFER_CHECK" }));
  document.querySelector<HTMLButtonElement>('[data-finish-offers="chase"]')?.click();
  expect(document.getElementById("chaseOffersCard")?.classList.contains("is-review")).toBe(false);
  snapshot = { active: ready, history: { chase: ready } };
  await nextPoll();
  expect(document.getElementById("chaseOffersReady")?.style.display).not.toBe("none");
  const view = document.querySelector<HTMLButtonElement>('#chaseOffersReady [data-view-offers]');
  view?.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(chrome.tabs.create).toHaveBeenLastCalledWith({ active: true, url: expect.stringContaining("recent") });
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({type: "FINISH_OFFER_REVIEW"}));
  const third = { ...cards[0], key: "three", name: "Card 3", offers: [
    { id: "chosen", name: "Store", value: null, details: null, terms: null },
    { id: "skipped", name: "Shop", value: null, details: null, terms: null },
  ], availableCount: 2 };
  const incomplete = { ...ready, runId: "partial", cards: [
    ...cards, { ...third, offers: [] }, { ...third, key: "four", offers: third.offers.slice(0, 1) },
  ] };
  snapshot = { active: incomplete, history: { chase: incomplete } };
  await nextPoll();
  expect(document.querySelectorAll("#chaseOfferCardChoices .offer-card-choice")).toHaveLength(4);
  const rows = document.querySelectorAll<HTMLButtonElement>("#chaseOfferCardChoices .offer-card-choice");
  expect(rows[2]?.textContent).toContain("Unavailable");
  expect(rows[3]?.textContent).toContain("1 of 2 loaded");
  expect(bulk?.hidden).toBe(true);
  rows[2]?.click();
  expect(document.getElementById("chaseOffersOfferCount")?.textContent).toContain("unavailable");
  expect(run.hidden).toBe(true);
  document.querySelector<HTMLButtonElement>("#chaseOfferCardChoices .offer-selected-card button")?.click();
  rows[3]?.click();
  expect(document.getElementById("chaseOffersOfferCount")?.textContent).toContain("1 of 2 offers loaded");
  expect(run.textContent).toBe("Activate 1 offer");
  const newReady = { ...ready, runId: "fresh", cards: [...cards, third] };
  snapshot = {active: newReady, history: {chase: newReady}};
  await nextPoll();
  expect(document.querySelectorAll("#chaseOfferCardChoices .offer-card-choice")).toHaveLength(3);
  document.querySelectorAll<HTMLButtonElement>("#chaseOfferCardChoices button")[2]?.click();
  document.querySelector<HTMLInputElement>('#chaseOffersReview [value="skipped"]')?.click();
  expect(bulk?.hidden).toBe(true);
  document.querySelector<HTMLButtonElement>(".offer-selected-card button")?.click();
  expect(document.getElementById("chaseOffersRunBtn")?.hidden).toBe(true);
  expect(bulk?.hidden).toBe(false);
  expect(bulk?.textContent).toContain("3 across 3 cards");
  expect(document.querySelectorAll("#chaseOfferCardChoices .offer-card-choice strong")[2]?.textContent).toBe("1 of 2 selected");
  bulk?.click();
  const list = document.getElementById("offerConfirmCards");
  expect(list?.hidden).toBe(false);
  expect(Array.from(document.querySelectorAll("#offerConfirmCards li"), (row) => [
    row.querySelector("span")?.textContent, row.querySelector("strong")?.textContent,
  ])).toEqual([
    ["Card 1 •••• 1234", "1 offer"], ["Card 2 •••• 5678", "1 offer"], ["Card 3 •••• 1234", "1 offer"],
  ]);
  expect(document.activeElement).toBe(list);
  list?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
  expect(document.activeElement?.id).toBe("offerConfirmCancel");
  document.getElementById("offerConfirmCancel")?.click();
  expect(document.activeElement).toBe(bulk);
  expect(list?.childElementCount).toBe(0);
  bulk?.click();
  const done = document.querySelector('[data-finish-offers="chase"]');
  if (!(done instanceof HTMLButtonElement)) throw new Error("Missing exit button");
  expect(done.textContent).toBe("Cancel");
  document.getElementById("offerConfirmContinue")?.click();
  expect(done.disabled).toBe(true);
  done.click();
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "FINISH_OFFER_REVIEW" }));
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "START_OFFER_ENROLLMENT", runId: "fresh", total: 3,
    selectedOfferIdsByCard: { one: ["one-offer"], two: ["two-offer"], three: ["chosen"] },
  })));
  await vi.waitFor(() => expect(done.disabled).toBe(false));
  done.click();
  await vi.waitFor(() => expect(document.getElementById("chaseOffersSummary")?.textContent).toContain("No offers activated"));
  expect(sendMessage).toHaveBeenCalledWith({ type: "FINISH_OFFER_REVIEW", runId: "fresh" });
  const otherIssuer = document.getElementById("amexOffersDiscoverBtn");
  if (!(otherIssuer instanceof HTMLButtonElement)) throw new Error("Missing issuer button");
  expect(otherIssuer.disabled).toBe(false);
});

it("lets the install guide own sign-in and restores sidebar sign-in when the guide closes", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(`${process.cwd()}/src/popup/popup.html`, "utf8");
  let guideOpen = true;
  const query = vi.fn(async () => guideOpen ? [{ id: 42 }] : []);
  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage: vi.fn(async (message: Record<string, unknown>) => {
        if (message.type === "GET_EXTENSION_PROFILE") return { accountLevel: "free", offersFirstUiEnabled: true };
        return null;
      }),
      onMessage: { addListener: () => {} },
      getManifest: () => ({ version: "0.8.5" }),
      getURL: (path: string) => `chrome-extension://test/${path}`,
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: { query, create: vi.fn() },
    windows: { getCurrent: async () => ({ id: 1 }) },
  });
  await import("./app");
  await vi.waitFor(() => expect(document.getElementById("authView")?.classList.contains("active")).toBe(true), { timeout: 3000 });
  expect(document.getElementById("authView")?.classList.contains("guided-setup")).toBe(true);
  expect(document.getElementById("disclosureView")?.classList.contains("active")).toBe(false);
  expect(query).toHaveBeenCalledWith({ url: "chrome-extension://test/src/welcome/index.html", currentWindow: true });
  guideOpen = false;
  await vi.waitFor(() => expect(document.getElementById("authView")?.classList.contains("guided-setup")).toBe(false), { timeout: 3000 });
  expect(document.getElementById("authView")?.classList.contains("active")).toBe(true);
});

it("reviews the wrong profile's data removal before confirming a household correction", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(`${process.cwd()}/src/popup/popup.html`, "utf8");
  const confirmation = {
    memberDisplayName: "Vishal", provider: "atmos", operationId: "atmos-vishal-run",
    manualConversionRequired: false, collisionMemberDisplayName: "Jordan",
  };
  let pending: typeof confirmation | null = confirmation;
  let finishCorrection: ((value: { ok: boolean }) => void) | undefined;
  const correctionFinished = new Promise<{ ok: boolean }>((resolve) => { finishCorrection = resolve; });
  let correctionAttempts = 0;
  let extraMember = false;
  let selectedMemberId = "vishal";
  let switchAttempts = 0;
  let finishSwitch: ((value: { ok: boolean }) => void) | undefined;
  const switchFinished = new Promise<{ ok: boolean }>(resolve => { finishSwitch = resolve; });
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    switch (message.type) {
      case "GET_AUTH_STATE": return { token: "token", email: "owner@example.com", signedInAt: "test" };
      case "GET_EXTENSION_PROFILE": return { accountLevel: "pro", offersFirstUiEnabled: true };
      case "GET_ACTIVE_OFFER_COUNTS": return selectedMemberId === "jordan"
        ? { amex: { offers: 1, cards: null } }
        : { chase: { offers: 1250, cards: 6 } };
      case "CHASE_BONUS_ENROLL": return { ok: true, results: [
        { cardLast4: "4321", outcome: { offersFound: 0, enrollments: [] } },
      ] };
      case "GET_ALL_STATUS": return {
        chase: { status: "done", lastSyncedAt: new Date().toISOString(),
          data: { cardName: "Synthetic", lastFourDigits: "4321", availablePoints: 100, pendingPoints: null, benefits: [] } }
      };
      case "GET_HOUSEHOLD_STATE": return {
        context: {
          protocolVersion: 2, accountScopeId: "owner", contextRevision: "revision-1",
          primaryMemberId: "vishal", householdActivated: true,
          capabilities: { householdReads: true, householdWrites: true, loyaltyReads: true,
            loyaltyWrites: true, memberIssuerCardSync: true, memberOfferReads: true,
            memberOfferWrites: true, combinedReads: true },
          members: [{ id: "vishal", displayName: "Vishal", isPrimary: true, lifecycleVersion: 1 },
            { id: "jordan", displayName: "Jordan", isPrimary: false, lifecycleVersion: 1 },
            ...(extraMember ? [{ id: "new-member", displayName: "New member", isPrimary: false, lifecycleVersion: 1 }] : [])],
        }, selectedMemberId, pendingConfirmation: pending,
      };
      case "SWITCH_HOUSEHOLD_MEMBER":
        switchAttempts++;
        if (switchAttempts === 1) return { ok: false, error: "Connection lost. Try switching again." };
        await switchFinished;
        selectedMemberId = String(message.memberId);
        return { ok: true };
      case "CONFIRM_HOUSEHOLD_SYNC":
        correctionAttempts++;
        return correctionAttempts === 1 ? { ok: false, error: "Temporary network error" } : correctionFinished;
      default: return null;
    }
  });
  vi.stubGlobal("chrome", {
    runtime: { sendMessage, onMessage: { addListener: () => {} }, getManifest: () => ({ version: "0.8.6" }), getURL: (path: string) => path },
    storage: { local: { get: async () => ({ disclosureAccepted: true, consentGiven: true, firstSyncCompleted: true }), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {}, removeListener: () => {} } },
    tabs: { create: vi.fn(), query: async () => [] }, windows: { getCurrent: async () => ({ id: 1 }) },
  });
  await import("./app");
  const correct = document.getElementById("householdSyncCorrection");
  const confirm = document.getElementById("householdSyncConfirmationConfirm");
  const memberSelect = document.getElementById("householdMemberSelect");
  if (!(correct instanceof HTMLButtonElement) || !(confirm instanceof HTMLButtonElement) || !(memberSelect instanceof HTMLSelectElement)) throw new Error("Missing profile controls");
  await vi.waitFor(() => expect(correct.textContent).toBe("Sync to Vishal"));
  expect(document.getElementById("householdSyncConfirmation")?.parentElement?.dataset.syncProvider).toBe("atmos");
  extraMember = true;
  document.getElementById("refreshHouseholdProfiles")?.click();
  await vi.waitFor(() => expect(memberSelect.options.length).toBe(3));
  expect(memberSelect.value).toBe("vishal");
  expect(memberSelect.closest("#profileSettings")).not.toBeNull();
  expect(document.querySelector("#chaseOffersCard .issuer-count")?.textContent).toBe("1,250 active offers on 6 cards");
  expect(document.getElementById("chaseBonusCards")?.textContent).toContain("•••• 4321");
  const name = document.querySelector<HTMLInputElement>("#chaseBonusLastName");
  const zip = document.querySelector<HTMLInputElement>("#chaseBonusZip");
  if (!name || !zip) throw new Error("Missing registration fields");
  name.value = "Example";
  zip.value = "10001";
  document.getElementById("chaseBonusRegisterBtn")?.click();
  await vi.waitFor(() => expect(document.getElementById("chaseBonusResult")?.textContent).toContain("No matching bonuses"));
  expect(document.getElementById("chaseBonusResult")?.textContent).toContain("Auto Bonus Activation enabled");
  expect(document.querySelector<HTMLDetailsElement>("#chaseBonusBreakdown")?.open).toBe(false);
  expect(document.getElementById("chaseBonusRows")?.textContent).toContain("•••• 4321");
  document.getElementById("manageChaseBonus")?.click();
  await vi.waitFor(() => expect(chrome.tabs.create).toHaveBeenCalledWith({ active: true, url: expect.stringContaining("/dashboard/auto-bonus-activation") }));
  correct.click();
  await vi.waitFor(() => expect(confirm.textContent).toBe("Clear and sync"));
  expect(document.getElementById("householdSyncConfirmationText")?.textContent).toContain("from Jordan, then sync this login to Vishal");
  expect(sendMessage.mock.calls.some(([message]) => message.type === "CONFIRM_HOUSEHOLD_SYNC")).toBe(false);
  document.getElementById("householdSyncConfirmationCancel")?.click();
  await vi.waitFor(() => expect(confirm.textContent).toBe("Keep on Jordan"));
  correct.click();
  await vi.waitFor(() => expect(confirm.textContent).toBe("Clear and sync"));
  confirm.click();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({
    type: "CONFIRM_HOUSEHOLD_SYNC", correctProfile: true, operationId: "atmos-vishal-run",
  }));
  await vi.waitFor(() => expect(confirm.disabled).toBe(false));
  expect(confirm.textContent).toBe("Clear and sync");
  confirm.click();
  await vi.waitFor(() => expect(correctionAttempts).toBe(2));
  expect(sendMessage.mock.calls.filter(([message]) => message.type === "CONFIRM_HOUSEHOLD_SYNC")
    .every(([message]) => message.correctProfile === true)).toBe(true);
  expect(confirm.disabled).toBe(true);
  expect(memberSelect.disabled).toBe(true);
  pending = null;
  finishCorrection?.({ ok: true });
  await vi.waitFor(() => expect(document.getElementById("householdSyncConfirmation")?.hidden).toBe(true));
  memberSelect.value = "jordan";
  memberSelect.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(document.getElementById("householdProfileRefreshStatus")?.textContent).toContain("Connection lost"));
  expect(memberSelect.value).toBe("vishal");
  expect(memberSelect.disabled).toBe(false);
  memberSelect.value = "jordan";
  memberSelect.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(switchAttempts).toBe(2));
  expect(memberSelect.disabled).toBe(true);
  document.querySelector<HTMLButtonElement>('[data-sync-provider="chase"] .provider-card')?.click();
  expect(sendMessage.mock.calls.some(([message]) => message.type === "REQUEST_SYNC")).toBe(false);
  finishSwitch?.({ ok: true });
  await vi.waitFor(() => expect(memberSelect.disabled).toBe(false));
  expect(memberSelect.value).toBe("jordan");
  expect(memberSelect.closest("#profileNotice")).not.toBeNull();
  expect(document.querySelector("#chaseOffersCard .issuer-count")).toBeNull();
  expect(document.querySelector("#amexOffersCard .issuer-count")?.textContent).toBe("1 active offer");
  expect(document.getElementById("chaseBonusCards")?.textContent).not.toContain("4321");
  expect(document.getElementById("chaseBonusRows")?.textContent).toBe("");
  expect(name.value).toBe("");
  expect(zip.value).toBe("");
  expect(document.getElementById("chaseBonusInitial")?.style.display).toBe("none");
  expect(document.getElementById("householdProfileRefreshStatus")?.textContent).toContain("Provider sign-ins are unchanged");
  const loginHelp = document.getElementById("householdSyncTargetHelp");
  expect(loginHelp?.textContent).toContain("Changing profiles doesn't switch the account open in your browser.");
  expect(loginHelp?.classList.contains("visually-hidden")).toBe(false);
});

it.each([true, false])("guides BofA through review and setup completion, activate=%s", async (activate) => {
  vi.resetModules(); vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(`${process.cwd()}/src/popup/popup.html`, "utf8");
  type PortalState = import("../providers/bofa-offers").BofaPortalState;
  function makeState(phase: PortalState["phase"]): PortalState {
    return { runId: "bofa-guided", phase, total: 1, checked: 1, discovered: 1, added: 0, failed: 0,
      error: null, saveStatus: "saved", offers: [{ issuerOfferId: "1", merchantName: "Merchant", offerValue: "10% cash back",
        detailsText: "Eligible purchases", termsText: "Issuer terms", category: null, expirationDate: null,
        rewardType: "percentage", rewardAmount: 10, rewardCurrency: "cash", maxReward: null, minSpend: null,
        merchantUrl: null, merchantLogoUrl: null, redemptionChannel: "online", action: "activate", activationExpiresAt: null }] };
  }
  let state: PortalState | null = null;
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    switch (message.type) {
      case "GET_AUTH_STATE": return { token: "test", email: "owner@example.com", signedInAt: "test" };
      case "GET_EXTENSION_PROFILE": return { accountLevel: "pro", offersFirstUiEnabled: true };
      case "RECORD_CONSENT": return { ok: true };
      case "GET_OFFER_OPERATION_STATUS": return { active: null, history: {} };
      case "GET_OFFER_ACTIVATION_USAGE": return { accountLevel: "pro", used: 489, remaining: null, limit: null };
      case "BOFA_PORTAL_CHECK": state = makeState("checking"); return { ok: true, state };
      case "BOFA_PORTAL_ACTIVATE": state = makeState("activating"); return { ok: true, state };
      case "BOFA_PORTAL_FINISH": state = { ...makeState("ready"), reviewFinished: true }; return { ok: true, state };
      case "BOFA_PORTAL_STATUS": return { ok: true, state };
      default: return null;
    }
  });
  vi.stubGlobal("chrome", {
    runtime: { sendMessage, onMessage: { addListener() {} }, getManifest: () => ({ version: "0.8.7" }), getURL: (path: string) => path },
    storage: { local: { get: async () => ({ disclosureAccepted: true, consentGiven: true, offerConsentVersion: activate ? 0 : 100 }), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
    tabs: { create: vi.fn(), query: async () => [] }, windows: { getCurrent: async () => ({ id: 1 }) },
  });
  const app = await import("./app");
  const { mountBofaOffers } = await import("./bofa-offers");
  mountBofaOffers({ onStateChange: app.updateBofaOffersSetup, requestCheck: app.requestBofaOfferCheck, otherToolsBusy: app.areOtherOfferToolsBusy });
  await vi.waitFor(() => expect(document.getElementById("toolsTabPanel")?.dataset.guidedStage).toBe("choose_issuer"));
  document.getElementById("bofaOffersStartBtn")?.click();
  if (activate) {
    await vi.waitFor(() => expect(document.getElementById("consentModal")?.classList.contains("visible")).toBe(true));
    expect(sendMessage.mock.calls.some(([message]) => message.type === "BOFA_PORTAL_CHECK")).toBe(false);
    expect(document.getElementById("consentBody")?.textContent).toContain("deals portal");
    document.getElementById("consentCheckbox")?.click();
    document.getElementById("consentContinueBtn")?.click();
  }
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "BOFA_PORTAL_CHECK", runId: expect.any(String) }));
  expect(document.getElementById("toolsTabPanel")?.dataset.guidedStage).toBe("check_offers");
  expect(document.getElementById("bofaOffersCard")?.classList.contains("guided-active-issuer")).toBe(true);
  expect(document.getElementById("chaseOffersCard")?.classList.contains("guided-active-issuer")).toBe(false);
  state = makeState("ready");
  await vi.advanceTimersByTimeAsync(1600);
  expect(document.getElementById("toolsTabPanel")?.dataset.guidedStage).toBe("review_offers");
  const root = document.getElementById("bofaOffersCard");
  const buttons = () => Array.from(root?.querySelectorAll("button") ?? []);
  if (activate) {
    buttons().find((button) => button.textContent === "Activate all 1 offer")?.click();
    expect(root?.querySelector("[role=dialog]")?.textContent).toContain("Activate 1 offer");
    expect(sendMessage.mock.calls.some(([message]) => message.type === "BOFA_PORTAL_ACTIVATE")).toBe(false);
    const confirm = root?.querySelector(".offer-confirm-modal .consent-btn");
    if (!(confirm instanceof HTMLButtonElement)) throw new Error("Missing confirmation");
    confirm.click();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "BOFA_PORTAL_ACTIVATE", runId: "bofa-guided", ids: ["1"] }));
    state = { ...makeState("completed"), added: 1 };
    await vi.advanceTimersByTimeAsync(1600);
  } else {
    buttons().find((button) => button.textContent === "Cancel" && !button.hidden)?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendMessage.mock.calls.some(([message]) => message.type === "BOFA_PORTAL_ACTIVATE")).toBe(false);
  }
  expect(document.getElementById("toolsTabPanel")?.dataset.guidedStage).toBe(activate ? undefined : "choose_issuer");
  expect(document.getElementById("offersSetupMilestone")?.hidden).toBe(!activate);
  expect(root?.classList.contains("guided-active-issuer")).toBe(false);
  if (!activate) {
    document.getElementById("offersSetupSkip")?.click();
    expect(document.getElementById("toolsTabPanel")?.dataset.guidedStage).toBeUndefined();
    expect(document.querySelector<HTMLDetailsElement>("#offersMore")?.open).toBe(false);
    expect(document.querySelector("#offersMore summary")?.textContent).toContain("Auto bonus activation");
    expect(document.querySelector(".offer-usage-comparison")?.textContent).toContain("100 max on Free · 389 more activated with Pro");
  }
  window.dispatchEvent(new Event("pagehide"));
});


it.each(["ended", "exhausted", "pro-mislabeled"])("handles the %s reservation without activating offers", async (reason) => {
  vi.resetModules(); vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(`${process.cwd()}/src/popup/popup.html`, "utf8");
  const card: OfferOperationCard = { key: "one", name: "Card", lastDigits: "1234", availableCount: 1,
    countStatus: "complete", offers: [{ id: "offer", name: "Merchant", value: "10% back", details: null, terms: null }] };
  const ready: OfferOperationState = { ...createOfferOperation("chase", "ended-run"), phase: "ready_to_add",
    checkedAt: new Date().toISOString(), ownedTabId: 42, cards: [card] };
  let snapshot: OfferOperationSnapshot = { active: ready, history: { chase: ready } };
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    switch (message.type) {
      case "GET_AUTH_STATE": return { token: "test", email: "test@example.com", signedInAt: "test" };
      case "GET_EXTENSION_PROFILE": return { accountLevel: "pro", offersFirstUiEnabled: true };
      case "GET_OFFER_ACTIVATION_USAGE": return { accountLevel: "pro", used: 628, remaining: null, limit: null };
      case "GET_OFFER_OPERATION_STATUS": return snapshot;
      case "START_OFFER_ENROLLMENT": return reason === "ended"
        ? { ok: false, error: "offer_run_unavailable", accountLevel: "pro", limit: null, remaining: null }
        : { ok: false, error: "monthly_offer_limit_reached", used: 100,
            accountLevel: reason === "exhausted" ? "free" : "pro",
            limit: reason === "exhausted" ? 100 : null, remaining: reason === "exhausted" ? 0 : null };
      case "CANCEL_OFFER_OPERATION": snapshot = { ...snapshot, active: null }; return { ok: true };
      case "START_OFFER_CHECK": return { ok: true, state: { runId: "fresh-run" } };
      default: return null;
    }
  });
  vi.stubGlobal("chrome", {
    runtime: { sendMessage, onMessage: { addListener() {} }, getManifest: () => ({ version: "0.9.1" }), getURL: (path: string) => path },
    storage: { local: { get: async () => ({ disclosureAccepted: true, consentGiven: true, firstSyncCompleted: true, offerConsentVersion: 100 }),
      set: async () => {}, remove: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
    tabs: { create: vi.fn(), query: async () => [] }, windows: { getCurrent: async () => ({ id: 1 }) },
  });
  await import("./app");
  await vi.waitFor(() => expect(document.querySelector("#chaseOfferCardChoices .offer-card-choice")).not.toBeNull());
  document.querySelector<HTMLButtonElement>("#chaseOfferCardChoices .offer-card-choice")?.click();
  await vi.waitFor(() => expect(document.getElementById("chaseOffersRunBtn")?.textContent).toContain("Activate 1"));
  document.getElementById("chaseOffersRunBtn")?.click();
  await vi.waitFor(() => expect(document.getElementById("offerConfirmModal")?.classList.contains("visible")).toBe(true));
  document.getElementById("offerConfirmContinue")?.click();
  await vi.waitFor(() => expect(document.getElementById("offerLimitModal")?.classList.contains("visible")).toBe(true));
  const primary = document.getElementById("offerLimitUpgrade");
  expect(document.getElementById("offerLimitTitle")?.textContent).toBe(reason === "ended"
    ? "This offer check has ended" : reason === "exhausted" ? "Monthly limit reached" : "Couldn’t verify your monthly limit");
  if (reason === "ended") {
    expect(primary?.textContent).toBe("Check again");
    primary?.click();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "START_OFFER_CHECK", issuer: "chase" }));
    const requests = sendMessage.mock.calls.map(([message]) => message.type);
    expect(requests.indexOf("CANCEL_OFFER_OPERATION")).toBeLessThan(requests.indexOf("START_OFFER_CHECK"));
    expect(sendMessage.mock.calls.filter(([message]) => message.type === "START_OFFER_ENROLLMENT")).toHaveLength(1);
  } else if (reason === "exhausted") {
    expect(primary?.textContent).toBe("Upgrade to Pro");
    expect(primary?.hidden).toBe(false);
  } else {
    expect(primary?.hidden).toBe(true);
    expect(document.getElementById("offerLimitBody")?.textContent).not.toContain("100");
  }
});

it("keeps Amex progress truthful when live events and background polling overlap", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(
    `${process.cwd()}/src/popup/popup.html`,
    "utf8",
  );
  const state: OfferOperationState = {
    ...createOfferOperation("amex", "amex-progress"),
    phase: "adding",
    total: 14,
    processed: 3,
    added: 0,
    failed: 1,
    unverified: 2,
    remaining: 11,
  };
  const listeners: Array<(message: Record<string, unknown>) => void> = [];
  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage: vi.fn(async (message: Record<string, unknown>) => {
        if (message.type === "GET_AUTH_STATE")
          return {
            token: "test-token",
            email: "test@example.com",
            signedInAt: "test",
          };
        if (message.type === "GET_EXTENSION_PROFILE")
          return { accountLevel: "pro", offersFirstUiEnabled: true };
        if (message.type === "GET_OFFER_ACTIVATION_USAGE")
          return { accountLevel: "pro", used: 0, remaining: null, limit: null };
        if (message.type === "GET_OFFER_OPERATION_STATUS")
          return { active: state, history: { amex: state } };
        return null;
      }),
      onMessage: {
        addListener: (listener: (typeof listeners)[number]) =>
          listeners.push(listener),
      },
      getManifest: () => ({ version: "0.9.5" }),
      getURL: (path: string) => path,
    },
    storage: {
      local: {
        get: async () => ({
          consentGiven: true,
          firstSyncCompleted: true,
          offerConsentVersion: 100,
        }),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: { create: vi.fn(), query: async () => [] },
    windows: { getCurrent: async () => ({ id: 1 }) },
  });
  await import("./app");
  const detail = document.getElementById("amexOffersProgressDetail");
  await vi.waitFor(() =>
    expect(detail?.textContent).toContain("Processing 3 of 14"),
  );
  const expected = detail?.textContent;
  expect(expected).toContain("1 failed");
  expect(expected).toContain("2 unverified");
  listeners.forEach((listener) =>
    listener({
      type: "AMEX_OFFERS_PROGRESS",
      runId: state.runId,
      added: 0,
      failed: 1,
      unverified: 2,
      processed: 3,
      total: 14,
    }),
  );
  expect(detail?.textContent).toBe(expected);
  await vi.advanceTimersByTimeAsync(500);
  expect(detail?.textContent).toBe(expected);
});

it.each(["confirm", "skip"])("routes a travel owner check to the displayed operation on %s", async (action) => {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(process.cwd() + "/src/popup/popup.html", "utf8");
  let finish!: (result: { ok: boolean }) => void;
  const request = new Promise(resolve => { finish = resolve; });
  let pending = true;
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    switch (message.type) {
      case "GET_AUTH_STATE": return { token: "test", signedInAt: "test" };
      case "GET_EXTENSION_PROFILE": return { accountLevel: "pro", offersFirstUiEnabled: true };
      case "GET_TRAVEL_SYNC_STATUS": return {
        status: pending ? "running" : "complete", providerIds: ["marriott"], currentProviderId: pending ? "marriott" : null,
        startedAt: "2026-09-09T12:00:00.000Z", processedCount: pending ? 0 : 1, failedCount: 0,
      };
      case "GET_ALL_STATUS": return { marriott: { status: pending ? "awaiting_confirmation" : "done" } };
      case "GET_HOUSEHOLD_STATE": return {
        context: {
          protocolVersion: 2, accountScopeId: "household", contextRevision: "first",
          householdActivated: true, capabilities: { householdReads: true, loyaltyWrites: true },
          members: [
            { id: "one", displayName: "Alex", isPrimary: true, lifecycleVersion: 1 },
            { id: "two", displayName: "Jordan", isPrimary: false, lifecycleVersion: 1 },
          ],
        },
        selectedMemberId: "one",
        pendingConfirmation: pending ? {
          provider: "marriott", memberDisplayName: "Alex", operationId: "check-A",
          manualConversionRequired: false, collisionMemberDisplayName: null,
        } : null,
      };
      case "CONFIRM_HOUSEHOLD_SYNC":
      case "CANCEL_HOUSEHOLD_SYNC_CONFIRMATION":
        return request;
      default: return null;
    }
  });
  vi.stubGlobal("chrome", {
    runtime: { sendMessage, onMessage: { addListener: vi.fn() }, getManifest: () => ({ version: "0.9.11" }), getURL: (path: string) => path },
    storage: {
      local: { get: async () => ({ lastHomeDestination: "rewards", firstSyncCompleted: true, consentGiven: true }), set: vi.fn(), remove: vi.fn() },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: { create: vi.fn(), query: async () => [] }, windows: { getCurrent: async () => ({ id: 1 }) },
  });
  await import("./app");
  const confirm = document.querySelector<HTMLButtonElement>("#householdSyncConfirmationConfirm");
  const skip = document.querySelector<HTMLButtonElement>("#householdSyncConfirmationCancel");
  const exit = document.querySelector<HTMLButtonElement>("#travelExit");
  if (!confirm || !skip || !exit) throw new Error("Missing travel confirmation");
  await vi.waitFor(() => expect(skip.closest("#travelCurrent")).not.toBeNull());
  expect(skip.textContent).toBe("Skip program");
  const messageType = action === "confirm" ? "CONFIRM_HOUSEHOLD_SYNC" : "CANCEL_HOUSEHOLD_SYNC_CONFIRMATION";
  (action === "confirm" ? confirm : skip).click();
  expect(sendMessage).toHaveBeenCalledWith({ type: messageType, operationId: "check-A" });
  expect(skip.disabled && confirm.disabled && exit.disabled).toBe(true);
  pending = false;
  finish({ ok: true });
  await vi.waitFor(() => expect(document.getElementById("householdSyncConfirmation")?.hidden).toBe(true));
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "CANCEL_TRAVEL_SYNC" }));
});

it.each([
  { issuer: "chase", enabled: false, agreed: false },
  { issuer: "amex", enabled: true, agreed: false },
  { issuer: "chase", enabled: true, agreed: true },
])("offers one optional sign-in checkbox for $issuer, automatic=$enabled, prior consent=$agreed", async ({ issuer, enabled, agreed }) => {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync(process.cwd() + "/src/popup/popup.html", "utf8");
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    switch (message.type) {
      case "GET_AUTH_STATE": return { token: "test", email: "owner@example.com", signedInAt: "test" };
      case "GET_EXTENSION_PROFILE": return { accountLevel: "pro", offersFirstUiEnabled: true };
      case "GET_OFFER_OPERATION_STATUS": return { active: null, history: {} };
      case "GET_OFFER_DISCOVERY": return { profile: "owner", muted: false,
        banks: [{ issuer, asked: false, supported: true, enabled: false }] };
      case "RECORD_CONSENT": return { ok: true };
      case "START_OFFER_CHECK": return { ok: true, state: { runId: "check" } };
      default: return null;
    }
  });
  vi.stubGlobal("chrome", {
    runtime: { sendMessage, onMessage: { addListener() {} }, getManifest: () => ({ version: "0.9.11" }), getURL: (path: string) => path },
    storage: { local: { get: async () => ({ disclosureAccepted: true, consentGiven: true, offerConsentVersion: agreed ? 100 : 0 }),
      set: async () => {}, remove: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
    tabs: { create: vi.fn(), query: async () => [] }, windows: { getCurrent: async () => ({ id: 1 }) },
  });
  await import("./app");
  await vi.waitFor(() => expect(document.getElementById("signInOfferSettings")?.hidden).toBe(false));
  const open = document.getElementById(issuer + "OffersDiscoverBtn");
  open?.click();
  const modal = document.getElementById("consentModal");
  expect(modal?.classList.contains("visible")).toBe(true);
  expect(modal?.querySelectorAll('label:not([hidden]) input[type="checkbox"]')).toHaveLength(1);
  expect(modal?.querySelector("#consentCheckbox")).toMatchObject({ disabled: true });
  expect(modal?.querySelector("#consentContinueBtn")).toMatchObject({ disabled: false });
  expect(modal?.querySelector("#checkOffersAtLogin")).toMatchObject({ checked: false });
  modal?.querySelector<HTMLInputElement>("#checkOffersAtLogin")?.click();
  document.getElementById("consentCancelBtn")?.click();
  expect(sendMessage.mock.calls.some(([m]) => m.type === "RECORD_CONSENT" || m.type === "START_OFFER_CHECK")).toBe(false);
  open?.click();
  const option = modal?.querySelector<HTMLInputElement>("#checkOffersAtLogin");
  expect(option?.checked).toBe(false);
  if (enabled) option?.click();
  document.getElementById("consentContinueBtn")?.click();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({
    type: "START_OFFER_CHECK", issuer, discovery: { profile: "owner", enabled },
  }));
  expect(sendMessage.mock.calls.filter(([m]) => m.type === "RECORD_CONSENT")).toHaveLength(agreed ? 0 : 1);
  expect(sendMessage.mock.calls.some(([m]) => m.type === "START_OFFER_ENROLLMENT")).toBe(false);
});
