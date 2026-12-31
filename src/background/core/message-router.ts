import { readChaseBonusResult, type ChaseBonusResult } from "../../contracts/chase-bonus";
import type { PageOverlayOperation } from "../../lib/overlay";
import { canSkipTravelStep } from "../../lib/travel-sync";
import { WELCOME_PAGE_PATH } from "../../lib/welcome";
import { readOfferSelection, readReviewOffers } from "../../lib/offer-selection";
import { getCachedAmexOfferIds } from "../../lib/sync-offers-to-nextcard";
import { validSmartSelection } from "../../lib/smart-offers";
import { readDiscoveryChoice, type SignInOffers } from "../sign-in-offers";
import type {
  ExtensionProfile,
  NextCardAuth,
  ProviderId,
  TravelSyncState,
} from "../../lib/types";
import { parseHouseholdOperationScope, type HouseholdConfirmationRequest, type HouseholdOperationScope } from "../../lib/household-context";
import {
  isOfferIssuer,
  type OfferIssuer,
  type OfferOperationCard,
  type OfferOperationPhase,
  type OfferSaveStatus,
} from "../../lib/offer-operation";
import type { ProviderDefinition, ProviderSyncStrategy } from "../../providers/provider-registry";
import type { OfferOperationStore } from "../offer-operation-store";
import type { OfferOperationCoordinator } from "../offer-operation-coordinator";
import {
  capOfferEnrollmentTotal,
  getOfferActivationUsage,
  recordOfferActivations,
  reserveOfferActivations,
} from "../../lib/offer-activation-usage";
import {
  AMEX_DEFAULT_RATE_LIMIT_DELAY_MS,
  classifyAmexEnrollmentResponse,
  evaluateAmexPrimaryResult,
  type AmexEnrollmentEndpoint,
  type AmexEnrollmentResult,
  type AmexPrimaryFallbackState,
} from "../amex-enrollment-policy";
import type { createRuntimeStateStore } from "./runtime-state";

type RuntimeStateStore = ReturnType<typeof createRuntimeStateStore>;

const AMEX_ENROLL_EXECUTION_TIMEOUT_MS = 65_000;

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string) {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

function mergeOfferSaveStatus(
  current: OfferSaveStatus,
  next: OfferSaveStatus,
): OfferSaveStatus {
  if (current === "failed" || next === "failed") return "failed";
  if (current === "queued_for_retry" || next === "queued_for_retry") {
    return "queued_for_retry";
  }
  return next;
}

async function executeAmexEnrollmentRequest(
  tabId: number,
  endpoint: AmexEnrollmentEndpoint,
  cardId: string,
  offerId: string,
  locale: string,
  documentId?: string,
): Promise<AmexEnrollmentResult> {
  try {
    const injected = await withTimeout(chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      world: "MAIN",
      func: async (
        enrollmentEndpoint: AmexEnrollmentEndpoint,
        enrollmentCardId: string,
        enrollmentOfferId: string,
        enrollmentLocale: string,
      ) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 20_000);
        const userOffset = (() => {
          const offsetMinutes = -new Date().getTimezoneOffset();
          const sign = offsetMinutes >= 0 ? "+" : "-";
          const absolute = Math.abs(offsetMinutes);
          return `${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
        })();
        const requestDateTimeWithOffset = (() => {
          const date = new Date();
          const pad = (value: number) => String(value).padStart(2, "0");
          return `${date.getFullYear()}-${pad(date.getMonth() + 1)}_${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${userOffset}`;
        })();
        const request = enrollmentEndpoint === "offers_hub"
          ? {
              url: "https://functions.americanexpress.com/CreateOffersHubEnrollment.web.v1",
              headers: {
                accept: "application/json",
                "content-type": "application/json",
                "ce-source": "WEB",
              },
              body: {
                accountNumberProxy: enrollmentCardId,
                locale: enrollmentLocale,
                offerId: enrollmentOfferId,
                requestType: "OFFERSHUB_ENROLLMENT",
                offerUnencrypted: false,
                synchronizeOnly: false,
                enrollmentTrigger: "OFFERSHUB_TILE",
              },
            }
          : {
              url: "https://functions.americanexpress.com/CreateCardAccountOfferEnrollment.v1",
              headers: {
                accept: "application/json",
                "content-type": "application/json",
                "ce-source": "offers.enroll",
              },
              body: {
                accountNumberProxy: enrollmentCardId,
                identifier: enrollmentOfferId,
                locale: enrollmentLocale,
                requestDateTimeWithOffset,
                userOffset,
              },
            };

        try {
          const response = await fetch(request.url, {
            method: "POST",
            headers: request.headers,
            cache: "no-store",
            credentials: "include",
            signal: controller.signal,
            body: JSON.stringify(request.body),
          });
          let body: Record<string, unknown> | null = null;
          try { body = await response.json() as Record<string, unknown>; } catch { /* non-JSON response */ }
          return {
            status: response.status,
            body,
            retryAfter: response.headers.get("retry-after"),
          };
        } catch (error) {
          return {
            status: 0,
            body: null,
            retryAfter: null,
            error: error instanceof Error ? error.message : String(error),
          };
        } finally {
          clearTimeout(timeout);
        }
      },
      args: [endpoint, cardId, offerId, locale],
    }), AMEX_ENROLL_EXECUTION_TIMEOUT_MS, "Amex enrollment timed out before Chrome completed the request");

    const raw = injected?.[0]?.result as {
      status?: number;
      body?: Record<string, unknown> | null;
      retryAfter?: string | null;
      error?: string;
    } | undefined;
    return classifyAmexEnrollmentResponse({
      endpoint,
      status: raw?.status ?? 0,
      body: raw?.body ?? null,
      retryAfter: raw?.retryAfter,
      error: raw?.error,
    });
  } catch (error) {
    return classifyAmexEnrollmentResponse({
      endpoint,
      status: 0,
      body: null,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function waitAfterAmexRateLimit(result: AmexEnrollmentResult) {
  if (result.failureReason !== "rate_limited") return result;
  await delay(
    (result.retryAfterMs ?? AMEX_DEFAULT_RATE_LIMIT_DELAY_MS)
    + Math.floor(Math.random() * 101)
    + 50,
  );
  return result;
}

/** Counts of queued offer saves after a manual or scheduled retry. */
export type OfferSaveRetryResult = {
  saved: number;
  remaining: number;
  failed: number;
};

export interface SyncHandlers {
  generic: (providerId: ProviderId) => Promise<void>;
  atmos: () => Promise<void>;
  "chase-v1": () => Promise<void>;
  amex: () => Promise<void>;
  capitalone: () => Promise<void>;
  hyatt: () => Promise<void>;
  bilt: () => Promise<void>;
}

function startStrategy(
  strategy: ProviderSyncStrategy,
  providerId: ProviderId,
  syncHandlers: SyncHandlers,
) {
  switch (strategy) {
    case "generic":
      return syncHandlers.generic(providerId);
    case "atmos":
      return syncHandlers.atmos();
    case "chase-v1":
      return syncHandlers["chase-v1"]();
    case "amex":
      return syncHandlers.amex();
    case "capitalone":
      return syncHandlers.capitalone();
    case "hyatt":
      return syncHandlers.hyatt();
    case "bilt":
      return syncHandlers.bilt();
  }
}

export function resolveSyncStarter(
  providerId: ProviderId,
  providerRegistry: Record<ProviderId, ProviderDefinition>,
  syncHandlers: SyncHandlers,
) {
  return () => startStrategy(providerRegistry[providerId].syncStrategy, providerId, syncHandlers);
}

function isSyncStartInProgress(status: string) {
  return (
    status === "detecting_login"
    || status === "waiting_for_login"
    || status === "extracting"
    || status === "awaiting_confirmation"
  );
}

// The dashboard can prefill a search for a single confirmed activation.
// Never infer the merchant from a checked box or an attempted request.
function confirmedMerchant(message: Record<string, unknown>): string | null {
  if (message.added !== 1) return null;
  const groups: unknown[] = Array.isArray(message.enrolledByCard) ? message.enrolledByCard : [message];
  let merchant: string | null = null;
  for (const group of groups) {
    if (!group || typeof group !== "object" || !("enrolledOffers" in group) || !Array.isArray(group.enrolledOffers)) return null;
    for (const offer of group.enrolledOffers) {
      if (merchant || !offer || typeof offer.merchantName !== "string" || !offer.merchantName.trim()) return null;
      merchant = offer.merchantName.trim();
    }
  }
  return merchant;
}

export function createMessageRouter(options: {
  providerRegistry: Record<ProviderId, ProviderDefinition>;
  stateStore: RuntimeStateStore;
  syncHandlers: SyncHandlers;
  cancelRun: (providerId: ProviderId, error?: string | null) => Promise<void>;
  startSignIn: () => Promise<void>;
  signOut: () => Promise<void>;
  getCachedAuth: () => Promise<NextCardAuth | null>;
  recordConsent: (message: Record<string, unknown>) => Promise<void>;
  pushToNextCard: (providerId: ProviderId, data: unknown) => Promise<unknown>;
  archiveRewardsAccount: (accountId: string, expectedScope: HouseholdOperationScope | null) => Promise<{ ok: boolean; error?: string }>;
  deleteFromNextCard: (providerId: ProviderId, expectedScope?: HouseholdOperationScope) => Promise<{ ok: boolean; error?: string }>;
  prepareSyncTarget?: (providerId: ProviderId, expectedScope?: HouseholdOperationScope) => Promise<boolean>;
  confirmHouseholdSync?: (request: HouseholdConfirmationRequest) => Promise<{ ok: boolean; error?: string }>;
  cancelHouseholdSyncConfirmation?: (operationId: string) => Promise<{ ok: boolean }>;
  switchHouseholdMember?: (memberId: string) => Promise<{ ok: boolean; error?: string }>;
  getHouseholdState?: () => Promise<unknown>;
  isProviderLocked?: (providerId: ProviderId) => Promise<boolean>;
  getExtensionProfile?: () => Promise<ExtensionProfile | null>;
  refreshExtensionProfile?: () => Promise<ExtensionProfile | null>;
  openUpgrade?: () => Promise<void>;
  canWriteOffers?: () => Promise<boolean>;
  retryOfferSaves?: () => Promise<OfferSaveRetryResult>;
  refreshOfferCache?: () => Promise<void>;
  getActiveOfferCounts?: (expected: HouseholdOperationScope | null, refresh: boolean) => Promise<import("../../lib/offer-counts").OfferCounts | null>;
  getBofaPageOverlay?: (tabId: number) => Promise<PageOverlayOperation | null>;
  cancelBofaPageOverlay?: (tabId: number, operationId: string) => Promise<boolean>;
  offerOperations: OfferOperationStore;
  offerCoordinator: OfferOperationCoordinator;
  signInOffers?: SignInOffers;
  startLegacyOfferOperation?: (
    issuer: OfferIssuer,
  ) => Promise<
    Awaited<ReturnType<OfferOperationStore["start"]>>
    | { ok: false; error: string }
  >;
  travelSyncCoordinator: {
    start: (providerIds: ProviderId[], expectedScope?: HouseholdOperationScope | null) => Promise<TravelSyncState>;
    getStatus: () => Promise<TravelSyncState>;
    cancel: (startedAt?: string | null) => Promise<TravelSyncState>;
    resetResult: () => Promise<TravelSyncState>;
  };
  syncEnrolledOffers?: (
    issuer: string,
    message: Record<string, unknown>,
  ) => void | OfferSaveStatus | Promise<void | OfferSaveStatus>;
  syncDetectedOffers?: (
    issuer: string,
    message: Record<string, unknown>,
  ) => void | OfferSaveStatus | Promise<void | OfferSaveStatus>;
}) {
  const amexEnrollmentFallbackRuns = new Map<string, AmexPrimaryFallbackState>();
  const pendingDetectedSaves = new Map<string, number>();
  const startingEnrollments = new Set<string>();

  async function saveDetectedForRun(
    issuer: "chase" | "amex" | "citi" | "capitalone",
    runId: string,
    message: Record<string, unknown>,
  ) {
    const run = await options.offerOperations.getRun(issuer, runId);
    if (!run) return "failed";
    // Discovery and enrollment share a run ID. Several cards can still be
    // sending detected offers when the member finishes one activation.
    // Check ownership at mutation time, including on a late rejection.
    function reportDiscovery(status: OfferSaveStatus, error?: string) {
      return options.offerOperations.patch(runId, (current) => {
        if (current.selectedCardKeys.length || current.phase === "adding" || current.added > 0) return null;
        const outcome = mergeOfferSaveStatus(current.saveStatus, status);
        return {
          saveStatus: outcome === "saved" && pendingDetectedSaves.has(runId) ? "saving" : outcome,
          ...(error ? { saveError: error } : {}),
        };
      });
    }
    pendingDetectedSaves.set(runId, (pendingDetectedSaves.get(runId) ?? 0) + 1);
    let saveStatus: OfferSaveStatus = "saved";
    let saveError: string | undefined;
    try {
      await reportDiscovery("saving");
      const result = await options.syncDetectedOffers?.(issuer, message);
      if (result === "queued_for_retry" || result === "failed") saveStatus = result;
    } catch (error) {
      saveStatus = "failed";
      saveError = error instanceof Error ? error.message : "Couldn’t save detected offers to nextcard.";
    } finally {
      const pending = (pendingDetectedSaves.get(runId) ?? 1) - 1;
      if (pending > 0) pendingDetectedSaves.set(runId, pending);
      else pendingDetectedSaves.delete(runId);
    }
    await reportDiscovery(saveStatus, saveError);
    return saveStatus;
  }

  async function sidebarGuidesOperation(windowId: number, operation: PageOverlayOperation) {
    try {
      const reply: unknown = await chrome.runtime.sendMessage({
        type: "IS_SIDEBAR_GUIDING",
        windowId,
        kind: operation.kind,
        provider: operation.provider,
        operationId: operation.operationId,
      });
      return reply === true;
    } catch {
      return false;
    }
  }

  async function getPageOverlayOperation(tabId: number): Promise<PageOverlayOperation | null> {
    for (const provider of Object.keys(options.providerRegistry)) {
      if (!options.stateStore.isProviderId(provider)) continue;
      const state = options.stateStore.states[provider];
      const run = options.stateStore.getRun(provider);
      if (state.tabId !== tabId || !run || run.cancelled) continue;
      if (state.status !== "detecting_login" && state.status !== "waiting_for_login"
        && state.status !== "extracting") continue;
      return {
        provider, kind: "rewards", operationId: run.attemptId,
        status: state.accountPreparation ? "account_check"
          : state.loginState === "mfa_challenge" ? "mfa_challenge"
          : state.status === "extracting" ? "extracting" : "waiting_for_login",
        progressMessage: state.progressMessage, accountPreparation: state.accountPreparation,
      };
    }
    const { active } = await options.offerOperations.getSnapshot();
    if (active?.ownedTabId === tabId && (active.phase === "opening"
      || active.phase === "waiting_for_login" || active.phase === "checking")) {
      return {
        provider: active.issuer, kind: "offers", operationId: active.runId,
        status: active.phase === "checking" ? "extracting" : "waiting_for_login",
      };
    }
    return await options.getBofaPageOverlay?.(tabId) ?? null;
  }

  return (message: Record<string, unknown>, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
    // The BofA listener owns these replies. A synchronous fallback here wins
    // Chrome's first-response race and hides its progress and errors.
    if (typeof message.type === "string" && message.type.startsWith("BOFA_PORTAL_")) return false;
    if (typeof message.type === "string" && message.type.startsWith("DOORDASH_")) return false;
    switch (message.type) {
      case "REQUEST_SYNC": {
        const providerId = message.provider;
        if (!options.stateStore.isProviderId(providerId)) {
          sendResponse({ ok: false, error: `Unknown provider: ${String(providerId)}` });
          return true;
        }

        void (async () => {
          if (
            options.stateStore.getRun(providerId)
            || isSyncStartInProgress(options.stateStore.states[providerId].status)
          ) {
            sendResponse({ ok: true, alreadyRunning: true });
            return;
          }

          const scope = parseHouseholdOperationScope(message.expectedScope);
          if (message.expectedScope != null && !scope) throw new Error("household_scope_changed");
          await options.prepareSyncTarget?.(providerId, scope);
          if (await options.isProviderLocked?.(providerId)) {
            sendResponse({ ok: false, error: "selection_locked" });
            return;
          }

          const startSync = resolveSyncStarter(
            providerId,
            options.providerRegistry,
            options.syncHandlers,
          );
          void startSync().catch((error) => {
            const errorMessage = error instanceof Error ? error.message : "Sync failed";
            options.stateStore.updateProvider(providerId, {
              status: "error",
              error: errorMessage,
              progressMessage: null,
            });
            console.error(
              `[NextCard SW] Unhandled ${providerId} sync error:`,
              error,
            );
          });

          const started = await options.stateStore.waitForSyncStart(providerId);
          if (started) {
            sendResponse({ ok: true });
            return;
          }

          sendResponse({
            ok: false,
            error:
              options.stateStore.states[providerId].error
              ?? `Failed to open ${options.providerRegistry[providerId].name}`,
          });
        })().catch((error) => {
          const errorMessage =
            error instanceof Error ? error.message : "Failed to start sync";
          options.stateStore.updateProvider(providerId, {
            status: "error",
            error: errorMessage === "household_scope_changed"
              ? "The household profile changed. Refresh and choose the profile again before syncing."
              : errorMessage === "household_context_unavailable"
                ? "Could not verify the household profile. Check your connection and try again."
                : errorMessage,
            progressMessage: null,
          });
          sendResponse({ ok: false, error: errorMessage });
        });
        return true;
      }

      case "START_TRAVEL_SYNC": {
        void (async () => {
          const requested = Array.isArray(message.providerIds)
            ? message.providerIds.filter(options.stateStore.isProviderId)
            : [];
          const eligible: ProviderId[] = [];
          for (const providerId of requested) {
            if (options.providerRegistry[providerId].group === "Banks") continue;
            if (await options.isProviderLocked?.(providerId)) continue;
            eligible.push(providerId);
          }
          const expectedScope = message.expectedScope === null ? null : parseHouseholdOperationScope(message.expectedScope);
          if (message.expectedScope != null && !expectedScope) throw new Error("household_scope_changed");
          const state = await options.travelSyncCoordinator.start(eligible, expectedScope);
          sendResponse({ ok: eligible.length > 0 && state.status === "running", state });
        })().catch((error) => {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "Failed to start travel sync",
          });
        });
        return true;
      }

      case "GET_TRAVEL_SYNC_STATUS": {
        void options.travelSyncCoordinator.getStatus()
          .then((state) => sendResponse(state))
          .catch(() => sendResponse(null));
        return true;
      }

      case "SKIP_TRAVEL_SYNC_STEP": {
        void (async () => {
          const current = await options.travelSyncCoordinator.getStatus();
          const provider = current.currentProviderId;
          if (current.status !== "running" || !provider || provider !== message.provider
              || !current.startedAt || current.startedAt !== message.startedAt
              || !options.stateStore.getRun(provider)
              || !canSkipTravelStep(options.stateStore.states[provider])) {
            sendResponse({ ok: false });
            return;
          }
          await options.cancelRun(provider);
          sendResponse({ ok: true });
        })().catch(() => sendResponse({ ok: false }));
        return true;
      }

      case "CANCEL_TRAVEL_SYNC": {
        const startedAt = typeof message.startedAt === "string" ? message.startedAt : null;
        void options.travelSyncCoordinator.cancel(startedAt)
          .then((state) => sendResponse({ ok: state.status !== "running", state }))
          .catch((error) => sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "Failed to cancel travel sync",
          }));
        return true;
      }

      case "RESET_TRAVEL_SYNC_STATUS": {
        void options.travelSyncCoordinator.resetResult()
          .then((state) => sendResponse({ ok: true, state }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      case "GET_EXTENSION_PROFILE":
        if (options.getExtensionProfile) {
          void options.getExtensionProfile().then((profile) => sendResponse(profile));
          return true;
        }
        sendResponse(null);
        return true;

      // The welcome tab addresses its own sidebar. Do not win the reply race.
      case "IS_SETUP_PANEL_OPEN":
      case "SKIP_SETUP_PIN":
      case "SETUP_PIN_CUE":
        return false;

      case "GET_PAGE_OVERLAY_STATUS":
      case "CANCEL_PAGE_OVERLAY_OPERATION":
        void (async () => {
          const tabId = sender.tab?.id;
          const operation = tabId == null ? null : await getPageOverlayOperation(tabId);
          const matches = operation && (message.operationId === undefined
            || (operation.operationId === message.operationId && operation.provider === message.provider
              && operation.kind === message.kind));
          if (message.type === "GET_PAGE_OVERLAY_STATUS") {
            // Only the open panel in the sender's window can acknowledge this
            // operation. A closed or unavailable panel keeps the page fallback.
            if (matches && sender.tab && await sidebarGuidesOperation(sender.tab.windowId, operation)) {
              sendResponse({ status: "idle" });
              return;
            }
            sendResponse(matches ? operation : { status: "idle" });
            return;
          }
          if (!matches || tabId == null || typeof message.operationId !== "string") {
            sendResponse({ ok: false });
            return;
          }
          if (operation.kind === "offers") {
            sendResponse({ ok: Boolean(await options.offerCoordinator.cancel(operation.operationId)) });
          } else if (operation.kind === "bofa") {
            sendResponse({ ok: await options.cancelBofaPageOverlay?.(tabId, operation.operationId) === true });
          } else if (options.stateStore.isProviderId(operation.provider)) {
            if (options.stateStore.getRun(operation.provider)?.attemptId !== operation.operationId
              || options.stateStore.states[operation.provider].tabId !== tabId) {
              sendResponse({ ok: false });
              return;
            }
            await options.cancelRun(operation.provider);
            sendResponse({ ok: true });
          }
        })().catch(() => sendResponse(message.type === "GET_PAGE_OVERLAY_STATUS" ? { status: "idle" } : { ok: false }));
        return true;

      case "GET_OFFER_OPERATION_STATUS":
        void options.offerCoordinator.resume()
          .then(() => options.offerOperations.getSnapshot())
          .then((snapshot) => sendResponse(snapshot));
        return true;

      case "GET_ACTIVE_OFFER_COUNTS": {
        const expected = message.expectedScope === null ? null : parseHouseholdOperationScope(message.expectedScope);
        if (expected === undefined || !options.getActiveOfferCounts || sender.id !== chrome.runtime.id
          || sender.url !== chrome.runtime.getURL("src/popup/popup.html")) {
          sendResponse(null);
          return true;
        }
        void options.getActiveOfferCounts(expected, message.refresh === true)
          .then(sendResponse, () => sendResponse(null));
        return true;
      }

      case "GET_OFFER_ACTIVATION_USAGE":
        void Promise.all([
          options.getCachedAuth(),
          options.getExtensionProfile?.() ?? Promise.resolve(null),
        ]).then(async ([auth, profile]) => {
          const usage = await getOfferActivationUsage(
            auth?.email,
            profile?.accountLevel === "pro",
          );
          sendResponse(usage);
          if (usage.accountLevel !== profile?.accountLevel) {
            void options.refreshExtensionProfile?.().catch(() => {});
          }
        });
        return true;

      case "RESERVE_OFFER_ACTIVATION": {
        const runId = typeof message.runId === "string" ? message.runId : "";
        const requested =
          typeof message.requested === "number" && Number.isFinite(message.requested)
            ? Math.max(0, Math.floor(message.requested))
            : 0;
        if (!runId || requested === 0) {
          sendResponse({ ok: false, error: "invalid_reservation" });
          return true;
        }
        void Promise.all([
          options.getCachedAuth(),
          options.getExtensionProfile?.() ?? Promise.resolve(null),
        ]).then(async ([auth, profile]) => {
          const reservation = await reserveOfferActivations(
            auth?.email,
            profile?.accountLevel === "pro",
            runId,
            requested,
          );
          sendResponse(
            reservation.ok
              ? reservation
              : {
                  ...reservation,
                  error: reservation.error ?? "quota_unavailable",
                },
          );
        });
        return true;
      }

      case "RELEASE_OFFER_ACTIVATION": {
        const runId = typeof message.runId === "string" ? message.runId : "";
        if (!runId) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        void options.getCachedAuth().then(async (auth) => {
          await recordOfferActivations(auth?.email, runId, 0).catch(() => {});
          sendResponse({ ok: true });
        });
        return true;
      }

      case "GET_OFFER_DISCOVERY":
      case "SET_OFFER_DISCOVERY":
      case "OFFER_LOGIN_EPOCH":
      case "OFFER_LOGIN_BOUNDARY":
      case "OFFER_SIGN_IN":
      case "REVIEW_SIGN_IN_OFFERS":
      case "DISMISS_SIGN_IN_OFFERS": {
        const result = options.signInOffers?.handle(message, sender, async issuer => {
          if (options.canWriteOffers && !await options.canWriteOffers()) return;
          return options.offerCoordinator.startCheck(issuer);
        });
        void Promise.resolve(result).then(value => sendResponse(value ?? null)).catch(() => sendResponse(null));
        return true;
      }
      case "START_OFFER_CHECK": {
        if (!isOfferIssuer(message.issuer)) {
          sendResponse({ ok: false, error: "unsupported_issuer" });
          return true;
        }
        const issuer = message.issuer;
        void (async () => {
          if (options.canWriteOffers && !await options.canWriteOffers()) {
            sendResponse({ ok: false, error: "member_offer_writes_disabled" });
            return;
          }
          const choice = message.discovery == null ? undefined : readDiscoveryChoice(message.discovery);
          if (choice && (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("src/popup/popup.html"))) {
            sendResponse({ ok: false, error: "invalid_offer_source" });
            return;
          }
          sendResponse(await options.offerCoordinator.startCheck(issuer, choice));
        })();
        return true;
      }

      case "START_LEGACY_OFFER_OPERATION": {
        if (!isOfferIssuer(message.issuer) || !options.startLegacyOfferOperation) {
          sendResponse({ ok: false, error: "unsupported_issuer" });
          return true;
        }
        void options.startLegacyOfferOperation(message.issuer)
          .then((result) => sendResponse(result));
        return true;
      }

      case "REFRESH_OFFER_CHECK": {
        const runId = typeof message.runId === "string" ? message.runId : "";
        if (!runId) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        void options.offerCoordinator
          .refreshCheck(runId)
          .then((result) => sendResponse(result));
        return true;
      }

      case "PATCH_OFFER_OPERATION": {
        const runId = typeof message.runId === "string" ? message.runId : "";
        if (!runId) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        const validPhases: OfferOperationPhase[] = [
          "opening",
          "waiting_for_login",
          "checking",
          "ready_to_add",
          "adding",
          "completed",
          "cancelled",
          "interrupted",
          "failed",
        ];
        const validSaveStatuses: OfferSaveStatus[] = [
          "not_started",
          "saving",
          "saved",
          "queued_for_retry",
          "failed",
        ];
        const cards: OfferOperationCard[] | undefined = Array.isArray(message.cards)
          ? message.cards.flatMap((value) => {
              if (
                !value
                || typeof value !== "object"
                || typeof value.key !== "string"
                || typeof value.name !== "string"
              ) {
                return [];
              }
              const record = value as Record<string, unknown>;
              return [{
                key: record.key as string,
                name: record.name as string,
                lastDigits: typeof record.lastDigits === "string" ? record.lastDigits : null,
                availableCount:
                  typeof record.availableCount === "number" && record.availableCount >= 0
                    ? record.availableCount
                    : null,
                countStatus:
                  record.countStatus === "complete" || record.countStatus === "partial"
                    ? record.countStatus
                    : "unknown",
              } satisfies OfferOperationCard];
            })
          : undefined;
        const phase = validPhases.includes(message.phase as OfferOperationPhase)
          ? message.phase as OfferOperationPhase
          : undefined;
        const saveStatus = validSaveStatuses.includes(message.saveStatus as OfferSaveStatus)
          ? message.saveStatus as OfferSaveStatus
          : undefined;
        void options.offerOperations.patch(runId, {
          ...(phase ? { phase } : {}),
          ...(typeof message.ownedTabId === "number" || message.ownedTabId === null
            ? { ownedTabId: message.ownedTabId }
            : {}),
          ...(cards ? { cards } : {}),
          ...(Array.isArray(message.selectedCardKeys)
            ? { selectedCardKeys: message.selectedCardKeys.filter((key): key is string => typeof key === "string") }
            : {}),
          ...(typeof message.total === "number" || message.total === null ? { total: message.total } : {}),
          ...(typeof message.added === "number" ? { added: Math.max(0, message.added) } : {}),
          ...(typeof message.failed === "number" ? { failed: Math.max(0, message.failed) } : {}),
          ...(typeof message.remaining === "number" || message.remaining === null
            ? { remaining: message.remaining }
            : {}),
          ...(typeof message.error === "string" || message.error === null ? { error: message.error } : {}),
          ...(saveStatus ? { saveStatus } : {}),
        }).then((state) => sendResponse({ ok: Boolean(state), state }));
        return true;
      }

      case "AMEX_OFFERS_PLAN_SUBMIT": {
        const { runId, reviewId, cardId, offerId } = message;
        const tabId = sender.tab?.id;
        if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || tabId == null
          || sender.origin !== "https://global.americanexpress.com" || !sender.documentId
          || typeof runId !== "string" || typeof reviewId !== "string"
          || typeof cardId !== "string" || typeof offerId !== "string") {
          sendResponse("stop");
          return false;
        }
        const documentId = sender.documentId;
        void (async () => {
          if (!await options.offerCoordinator.consumeAssignment(runId, reviewId, tabId, cardId, offerId)) return "stop";
          const result = await executeAmexEnrollmentRequest(tabId, "card_account", cardId, offerId, "en-US", documentId);
          if (result.failureReason === "rate_limited" || result.status === 401 || result.status === 403) return "stop";
          return result.result;
        })().then(sendResponse).catch(() => sendResponse("stop"));
        return true;
      }
      case "AMEX_OFFERS_PLAN_CURRENT": {
        if (sender.id !== chrome.runtime.id || sender.frameId !== 0
          || sender.origin !== "https://global.americanexpress.com" || sender.tab?.id == null
          || typeof message.runId !== "string" || typeof message.reviewId !== "string") {
          sendResponse(false);
          return false;
        }
        void options.offerCoordinator.planIsCurrent(message.runId, message.reviewId, sender.tab.id)
          .then(sendResponse).catch(() => sendResponse(false));
        return true;
      }
      case "START_OFFER_ENROLLMENT": {
        const runId = typeof message.runId === "string" ? message.runId : "";
        if (!runId) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        const selectedCardKeys = Array.isArray(message.selectedCardKeys)
          ? message.selectedCardKeys.filter((key): key is string => typeof key === "string")
          : [];
        if (message.selectedOfferIdsByCard != null && !readOfferSelection(message.selectedOfferIdsByCard)) {
          sendResponse({ ok: false, error: "invalid_offer_selection" }); return true;
        }
        const total = typeof message.total === "number" && message.total >= 0
          ? message.total
          : null;
        const addMatchingOffersAcrossCards =
          message.addMatchingOffersAcrossCards === true;
        const smartReviewId = message.smartReviewId;
        const selection = readOfferSelection(message.selectedOfferIdsByCard);
        if (startingEnrollments.has(runId)) {
          sendResponse({ ok: false, error: "already_starting" });
          return false;
        }
        startingEnrollments.add(runId);
        void (async () => {
          if (smartReviewId !== undefined) {
            const active = await options.offerOperations.getActiveRun("amex", runId);
            if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("src/popup/popup.html")
              || !active || active.phase !== "ready_to_add" || typeof smartReviewId !== "string"
              || !smartReviewId || active.reviewId !== smartReviewId || addMatchingOffersAcrossCards
              || !selection || !validSmartSelection(active.cards, selection, total)) {
              sendResponse({ ok: false, error: "invalid_offer_selection" });
              return;
            }
          }
          if (options.canWriteOffers && !await options.canWriteOffers()) {
            sendResponse({ ok: false, error: "member_offer_writes_disabled" });
            return;
          }
          const [auth, profile] = await Promise.all([
            options.getCachedAuth(),
            options.getExtensionProfile?.() ?? Promise.resolve(null),
          ]);
          const usage = await getOfferActivationUsage(
            auth?.email,
            profile?.accountLevel === "pro",
          );
          const requested =
            addMatchingOffersAcrossCards
              ? usage.remaining ?? total ?? 10_000
              : total ?? usage.remaining ?? 10_000;
          const reservation = await reserveOfferActivations(
            auth?.email,
            profile?.accountLevel === "pro",
            runId,
            requested,
          );
          const cappedTotal = capOfferEnrollmentTotal(total, reservation.granted);
          if (!reservation.ok || reservation.granted === 0 || cappedTotal === 0) {
            sendResponse({
              ...reservation,
              ok: false,
              accountLevel: reservation.accountLevel,
              error: reservation.error ?? "quota_unavailable",
            });
            return;
          }
          const result = await options.offerCoordinator.startEnrollment(
            runId,
            selectedCardKeys,
            cappedTotal,
            {
              addMatchingOffersAcrossCards,
              maxOffers: reservation.granted,
              selectedOfferIdsByCard: selection,
              ...(typeof smartReviewId === "string" ? { smartReviewId } : {}),
            },
          );
          if (!result.ok) {
            await recordOfferActivations(auth?.email, runId, 0).catch(() => {});
          }
          sendResponse({
            ...result,
            granted: reservation.granted,
            requested,
          });
        })().catch(() => sendResponse({ ok: false, error: "offer_run_unavailable" }))
          .finally(() => startingEnrollments.delete(runId));
        return true;
      }

      case "RETRY_OFFER_SAVES":
        void options.retryOfferSaves?.().then((result) => sendResponse({ ok: true, ...result }))
          .catch(() => sendResponse({ ok: false }));
        if (!options.retryOfferSaves) sendResponse({ ok: false });
        return true;

      case "FINISH_OFFER_REVIEW":
        void options.offerOperations.finishReview(typeof message.runId === "string" ? message.runId : "")
          .then((ok) => sendResponse({ ok }));
        return true;

      case "CANCEL_OFFER_OPERATION":
        void options.offerCoordinator.cancel(
          typeof message.runId === "string" ? message.runId : undefined,
        ).then((state) => sendResponse({ ok: Boolean(state), state }));
        return true;

      case "REFRESH_EXTENSION_PROFILE":
        if (options.refreshExtensionProfile) {
          void options.refreshExtensionProfile().then((profile) => sendResponse(profile));
          return true;
        }
        sendResponse(null);
        return true;

      case "OPEN_UPGRADE":
        if (options.openUpgrade) {
          void options.openUpgrade()
            .then(() => sendResponse({ ok: true }))
            .catch((error) => {
              const errorMessage =
                error instanceof Error ? error.message : "Failed to open upgrade page";
              sendResponse({ ok: false, error: errorMessage });
            });
          return true;
        }
        sendResponse({ ok: false });
        return true;

      case "CONTINUE_HOUSEHOLD_SYNC": {
        const providerId = message.provider;
        const attemptId = message.attemptId;
        sendResponse({ ok: options.stateStore.isProviderId(providerId)
          && typeof attemptId === "string"
          && options.stateStore.confirmAccountReady(providerId, attemptId) });
        return true;
      }

      case "CANCEL_SYNC": {
        const providerId = message.provider;
        if (!options.stateStore.isProviderId(providerId)) {
          sendResponse({ ok: false });
          return true;
        }

        options.cancelRun(providerId)
          .then(() => sendResponse({ ok: true }))
          .catch((error) => {
            const cancelMessage =
              error instanceof Error ? error.message : "Cancel failed";
            console.error(
              `[NextCard SW] Failed to cancel ${providerId} sync:`,
              error,
            );
            sendResponse({ ok: false, error: cancelMessage });
          });
        return true;
      }

      case "REMOVE_REWARDS_ACCOUNT": {
        const scope = parseHouseholdOperationScope(message.expectedScope);
        if (typeof message.loyaltyAccountId !== "string" || (message.expectedScope !== null && !scope)) {
          sendResponse({ ok: false, error: "Refresh your profile and try again." });
          return true;
        }
        void options.archiveRewardsAccount(message.loyaltyAccountId, scope ?? null)
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false, error: "Couldn't remove this program. Try again." }));
        return true;
      }

      case "CLEAR_DATA": {
        const providerId = message.provider;
        if (options.stateStore.isProviderId(providerId)) {
          const scope = parseHouseholdOperationScope(message.expectedScope);
          if (message.expectedScope != null && !scope) {
            sendResponse({ ok: false, error: "household_scope_changed" });
            return true;
          }
          void options.deleteFromNextCard(providerId, scope).then((result) => {
            if (!result.ok) {
              console.warn(
                `[NextCard SW] Delete failed for ${providerId}:`,
                result.error,
              );
            }
            sendResponse(result);
          }).catch((error) => {
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : "Delete failed",
            });
          });
          return true;
        }
        sendResponse({ ok: false, error: "unknown_provider" });
        return true;
      }

      case "GET_HOUSEHOLD_STATE": {
        if (!options.getHouseholdState) {
          sendResponse(null);
          return true;
        }
        void options.getHouseholdState()
          .then((state) => sendResponse(state))
          .catch(() => sendResponse(null));
        return true;
      }

      case "SWITCH_HOUSEHOLD_MEMBER": {
        const memberId = message.memberId;
        if (typeof memberId !== "string" || !options.switchHouseholdMember) {
          sendResponse({ ok: false, error: "invalid_member" });
          return true;
        }
        void options.switchHouseholdMember(memberId)
          .then(sendResponse)
          .catch((error) => sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "member_switch_failed",
          }));
        return true;
      }

      case "CONFIRM_HOUSEHOLD_SYNC":
        if (!options.confirmHouseholdSync) {
          sendResponse({ ok: false, error: "household_sync_unavailable" });
          return true;
        }
        if (typeof message.operationId !== "string" || !message.operationId) {
          sendResponse({ ok: false, error: "confirmation_not_found" });
          return true;
        }
        void options.confirmHouseholdSync({
          operationId: message.operationId,
          correctProfile: message.correctProfile === true,
          manualConversionRequired: message.manualConversionRequired === true,
        })
          .then(sendResponse)
          .catch((error) => sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "confirmation_failed",
          }));
        return true;

      case "CANCEL_HOUSEHOLD_SYNC_CONFIRMATION":
        if (!options.cancelHouseholdSyncConfirmation) {
          sendResponse({ ok: false, error: "household_sync_unavailable" });
          return true;
        }
        if (typeof message.operationId !== "string" || !message.operationId) {
          sendResponse({ ok: false, error: "confirmation_not_found" });
          return true;
        }
        void options.cancelHouseholdSyncConfirmation(message.operationId)
          .then(sendResponse)
          .catch((error) => sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "confirmation_cancel_failed",
          }));
        return true;

      case "GET_STATUS": {
        const providerId = message.provider;
        if (!options.stateStore.isProviderId(providerId)) {
          sendResponse({ ok: false });
          return true;
        }
        sendResponse(options.stateStore.getPublicState(providerId));
        return true;
      }

      case "GET_ALL_STATUS":
        sendResponse(options.stateStore.getAllPublicStates());
        return true;

      case "LOGIN_STATE": {
        const providerId = message.provider;
        if (
          options.stateStore.isProviderId(providerId)
          && (
            message.state === "logged_in"
            || message.state === "logged_out"
            || message.state === "mfa_challenge"
            || message.state === "unknown"
          )
        ) {
          options.stateStore.setLoginState(providerId, message.state);
        }
        sendResponse({ ok: true });
        return true;
      }

      case "SIGN_IN_NEXTCARD":
        void options.startSignIn();
        sendResponse({ ok: true });
        return true;

      case "SIGN_OUT_NEXTCARD":
        void options.signOut().then(
          () => sendResponse({ ok: true }),
          () => sendResponse({ ok: false, error: "sign_out_failed" }),
        );
        return true;

      case "GET_AUTH_STATE":
        void options.getCachedAuth().then((auth) => sendResponse(auth));
        return true;

      case "RECORD_CONSENT":
        void options.recordConsent(message).then(
          () => sendResponse({ ok: true }),
          () => sendResponse({ ok: false, error: "consent_record_failed" }),
        );
        return true;

      case "GET_PROVIDER_STATUS": {
        const providerId = message.provider;
        if (!options.stateStore.isProviderId(providerId)) {
          sendResponse({ status: "idle", progressMessage: null });
          return true;
        }
        const state = options.stateStore.states[providerId];
        if (sender.tab?.id != null && state.tabId !== sender.tab.id) {
          sendResponse({ status: "idle", progressMessage: null });
          return true;
        }
        sendResponse({ status: state.status, progressMessage: state.progressMessage, accountPreparation: state.accountPreparation });
        return true;
      }

      case "PUSH_TO_NEXTCARD": {
        const providerId = message.provider;
        if (
          !options.stateStore.isProviderId(providerId)
          || !options.stateStore.states[providerId].data
        ) {
          sendResponse({ ok: false, error: "No data to push" });
          return true;
        }

        void options.pushToNextCard(
          providerId,
          options.stateStore.states[providerId].data,
        ).then((result) => sendResponse(result));
        return true;
      }

      // ── Amex Offers relay ──────────────────────────────
      case "AMEX_OFFERS_DISCOVER": {
        (async () => {
          try {
            // Find or open an Amex tab
            let tabId = amexOffersTabId;
            if (tabId) {
              try {
                const tab = await chrome.tabs.get(tabId);
                if (!tab.url?.includes("americanexpress.com")) tabId = null;
              } catch { tabId = null; }
            }
            if (!tabId) {
              const tab = await chrome.tabs.create({ url: "https://global.americanexpress.com/offers", active: true });
              tabId = tab.id!;
              amexOffersTabId = tabId;
              // Wait for page load + content script init
              await new Promise<void>((resolve) => {
                const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
                  if (id === tabId && info.status === "complete") {
                    chrome.tabs.onUpdated.removeListener(onUpdated);
                    resolve();
                  }
                };
                chrome.tabs.onUpdated.addListener(onUpdated);
                setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpdated); resolve(); }, 30000);
              });
              await new Promise((r) => setTimeout(r, 3000));
            }

            chrome.tabs.sendMessage(tabId, { type: "AMEX_OFFERS_DISCOVER" }, (response) => {
              if (chrome.runtime.lastError) {
                sendResponse({ type: "AMEX_OFFERS_READY", cards: [], offerCount: 0, error: "content_script_unavailable" });
                return;
              }
              sendResponse(response);
            });
          } catch (e) {
            sendResponse({ type: "AMEX_OFFERS_READY", cards: [], offerCount: 0, error: String(e) });
          }
        })();
        return true;
      }

      case "AMEX_OFFERS_READ_PRODUCTS": {
        // Inject a script into MAIN world that reads digitalData.products
        // (Amex stores product data on Bootstrapper.digitalData, window.digitalData, or window.a_digitalData)
        (async () => {
          try {
            let tabId = sender.tab?.id ?? null;
            if (tabId) {
              const tab = await chrome.tabs.get(tabId).catch(() => null);
              if (!tab?.url?.includes("americanexpress.com")) tabId = null;
            }
            if (!tabId) {
              const tabs = await chrome.tabs.query({ url: "https://global.americanexpress.com/*" });
              tabId = tabs[0]?.id ?? null;
            }
            if (!tabId) { sendResponse({ products: null }); return; }

            const results = await chrome.scripting.executeScript({
              target: { tabId },
              world: "MAIN",
              func: () => {
                // Try multiple sources for products (same as CardPointers' products.js)
                let products = (window as unknown as Record<string, unknown>).Bootstrapper
                  && ((window as unknown as Record<string, Record<string, unknown>>).Bootstrapper.digitalData as Record<string, unknown> | undefined)?.products;
                if (!products) products = ((window as unknown as Record<string, Record<string, unknown>>).digitalData as Record<string, unknown> | undefined)?.products;
                if (!products) products = ((window as unknown as Record<string, Record<string, unknown>>).a_digitalData as Record<string, unknown> | undefined)?.products;
                return products ?? null;
              },
              args: [],
            });
            sendResponse({ products: results?.[0]?.result ?? null });
          } catch (e) {
            sendResponse({ products: null, error: String(e) });
          }
        })();
        return true;
      }

      case "AMEX_OFFERS_CACHED_TERMS": {
        void getCachedAmexOfferIds(message.offers).then(sendResponse).catch(() => sendResponse(null));
        return true;
      }

      case "AMEX_OFFERS_FETCH": {
        // Execute fetch in the page's MAIN world via chrome.scripting.executeScript.
        // This makes the request from the page's origin (same-site to functions.americanexpress.com),
        // so it carries all cookies and doesn't trigger CORS preflight.
        const fetchUrl = message.url as string;
        const fetchMethod = (message.method as string) ?? "GET";
        const fetchHeaders = (message.headers as Record<string, string>) ?? {};
        const fetchBody = (message.body as string) ?? undefined;

        (async () => {
          try {
            // Find the Amex tab
            let tabId = sender.tab?.id ?? null;
            if (tabId) {
              const tab = await chrome.tabs.get(tabId).catch(() => null);
              if (!tab?.url?.includes("americanexpress.com")) tabId = null;
            }
            if (!tabId) {
              const tabs = await chrome.tabs.query({ url: "https://global.americanexpress.com/*" });
              tabId = tabs[0]?.id ?? null;
            }
            if (!tabId) {
              sendResponse({ status: 0, data: null, error: "No Amex tab found" });
              return;
            }

            const results = await chrome.scripting.executeScript({
              target: { tabId },
              world: "MAIN",
              func: async (url: string, method: string, headers: Record<string, string>, body: string | undefined) => {
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 20000);
                try {
                  const resp = await fetch(url, {
                    method,
                    headers,
                    cache: "no-store",
                    credentials: "include",
                    redirect: "follow",
                    referrerPolicy: "same-origin",
                    body: body ?? undefined,
                    signal: controller.signal,
                  });
                  let data = null;
                  try { data = await resp.json(); } catch { /* */ }
                  return { status: resp.status, data };
                } catch (e) {
                  return { status: 0, data: null, error: String(e) };
                } finally {
                  clearTimeout(timeout);
                }
              },
              args: [fetchUrl, fetchMethod, fetchHeaders, fetchBody ?? ""],
            });

            const result = results?.[0]?.result;
            sendResponse(result ?? { status: 0, data: null });
          } catch (e) {
            console.error("[NextCard SW] AMEX_OFFERS_FETCH error:", e);
            sendResponse({ status: 0, data: null, error: String(e) });
          }
        })();
        return true;
      }

      case "AMEX_OFFERS_ENROLL_ONE": {
        const enrollCardId = message.cardId as string;
        const enrollOfferId = message.offerId as string;
        const enrollLocale = (message.locale as string) ?? "en-US";
        const runId = typeof message.runId === "string" ? message.runId : "legacy";

        (async () => {
          try {
            let tabId = sender.tab?.id ?? null;
            if (tabId) {
              const tab = await chrome.tabs.get(tabId).catch(() => null);
              if (!tab?.url?.includes("americanexpress.com")) tabId = null;
            }
            if (!tabId) {
              const tabs = await chrome.tabs.query({ url: "https://global.americanexpress.com/*" });
              tabId = tabs[0]?.id ?? null;
            }
            if (!tabId) {
              sendResponse({ result: "failed", error: "No open Amex tab" });
              return;
            }

            const startedAt = Date.now();
            const fallbackState = amexEnrollmentFallbackRuns.get(runId) ?? {
              consecutiveFailures: 0,
              useOffersHubFallback: false,
            };
            let result: AmexEnrollmentResult;

            if (fallbackState.useOffersHubFallback) {
              result = await waitAfterAmexRateLimit(
                await executeAmexEnrollmentRequest(
                  tabId,
                  "offers_hub",
                  enrollCardId,
                  enrollOfferId,
                  enrollLocale,
                ),
              );
            } else {
              const primaryResult = await executeAmexEnrollmentRequest(
                tabId,
                "card_account",
                enrollCardId,
                enrollOfferId,
                enrollLocale,
              );
              const evaluated = evaluateAmexPrimaryResult(fallbackState, primaryResult);
              amexEnrollmentFallbackRuns.set(runId, evaluated.state);
              result = primaryResult;

              if (evaluated.fallbackNow) {
                const fallbackDelay =
                  primaryResult.retryAfterMs
                  ?? (primaryResult.failureReason === "network_or_cors"
                    ? AMEX_DEFAULT_RATE_LIMIT_DELAY_MS
                    : 0);
                if (fallbackDelay > 0) {
                  await delay(fallbackDelay + Math.floor(Math.random() * 101) + 50);
                }
                result = await waitAfterAmexRateLimit(
                  await executeAmexEnrollmentRequest(
                    tabId,
                    "offers_hub",
                    enrollCardId,
                    enrollOfferId,
                    enrollLocale,
                  ),
                );
              }
            }

            console.info("[NextCard SW] AMEX_OFFERS_ENROLL_ONE completed:", {
              elapsedMs: Date.now() - startedAt,
              result: result.result,
              endpoint: result.endpoint,
            });
            if (result.result === "failed" || result.result === "unknown") {
              console.warn("[NextCard SW] AMEX_OFFERS_ENROLL_ONE failed:", result);
            }
            sendResponse(result);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error("[NextCard SW] AMEX_OFFERS_ENROLL_ONE error:", errorMessage);
            sendResponse({ result: "failed", error: errorMessage });
          }
        })();
        return true;
      }

      case "AMEX_OFFERS_ENROLL_GROUP": {
        const targets = Array.isArray(message.targets)
          ? message.targets.flatMap((target) => {
              if (!target || typeof target !== "object") return [];
              const record = target as Record<string, unknown>;
              return typeof record.cardId === "string" && typeof record.offerId === "string"
                && record.cardId.length > 0 && record.offerId.length > 0
                ? [{ cardId: record.cardId, offerId: record.offerId }]
                : [];
            })
          : [];
        const locale = typeof message.locale === "string" ? message.locale : "en-US";
        const useOffersHubFallback = message.useOffersHubFallback === true;
        const runId = typeof message.runId === "string" ? message.runId : "legacy-shared";

        if (targets.length === 0) {
          sendResponse({ results: [] });
          return true;
        }

        void (async () => {
          try {
            let tabId = sender.tab?.id ?? null;
            if (tabId) {
              const tab = await chrome.tabs.get(tabId).catch(() => null);
              if (!tab?.url?.includes("americanexpress.com")) tabId = null;
            }
            if (!tabId) {
              const tabs = await chrome.tabs.query({ url: "https://global.americanexpress.com/*" });
              tabId = tabs[0]?.id ?? null;
            }
            if (!tabId) {
              sendResponse({ results: targets.map(() => ({ result: "failed", error: "No open Amex tab" })) });
              return;
            }

            const fallbackState = amexEnrollmentFallbackRuns.get(runId) ?? {
              consecutiveFailures: 0,
              useOffersHubFallback: false,
            };
            const startWithFallback =
              useOffersHubFallback || fallbackState.useOffersHubFallback;

            if (startWithFallback) {
              const results = await Promise.all(targets.map((target) =>
                executeAmexEnrollmentRequest(
                  tabId,
                  "offers_hub",
                  target.cardId,
                  target.offerId,
                  locale,
                ).then(
                  waitAfterAmexRateLimit,
                )
              ));
              sendResponse({ results });
              return;
            }

            const primaryResults = await Promise.all(targets.map((target) =>
              executeAmexEnrollmentRequest(
                tabId,
                "card_account",
                target.cardId,
                target.offerId,
                locale,
              )
            ));
            let nextState = fallbackState;
            const fallbackTargets = new Set<number>();
            for (let index = 0; index < primaryResults.length; index += 1) {
              const evaluated = evaluateAmexPrimaryResult(
                nextState,
                primaryResults[index],
              );
              nextState = evaluated.state;
              if (evaluated.fallbackNow) fallbackTargets.add(index);
            }
            if (fallbackTargets.size > 0) {
              nextState = { ...nextState, useOffersHubFallback: true };
            }
            amexEnrollmentFallbackRuns.set(runId, nextState);

            const results = await Promise.all(primaryResults.map(async (result, index) => {
              if (!fallbackTargets.has(index)) return result;
              const fallbackDelay =
                result.retryAfterMs
                ?? (result.failureReason === "network_or_cors"
                  ? AMEX_DEFAULT_RATE_LIMIT_DELAY_MS
                  : 0);
              if (fallbackDelay > 0) {
                await delay(fallbackDelay + Math.floor(Math.random() * 101) + 50);
              }
              return executeAmexEnrollmentRequest(
                tabId,
                "offers_hub",
                targets[index].cardId,
                targets[index].offerId,
                locale,
              ).then(
                waitAfterAmexRateLimit,
              );
            }));
            sendResponse({ results });
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "Amex enrollment group failed";
            sendResponse({ results: targets.map(() => ({ result: "failed", error: errorMessage })) });
          }
        })();
        return true;
      }

      case "AMEX_OFFERS_RUN":
      case "AMEX_OFFERS_STOP": {
        if (amexOffersTabId) {
          chrome.tabs.sendMessage(amexOffersTabId, message, () => {
            if (chrome.runtime.lastError) { /* tab may be closed */ }
          });
        }
        sendResponse({ ok: true });
        return true;
      }

      case "AMEX_OFFERS_REVIEW_DETAILS": {
        const offers = readReviewOffers(message.offers);
        if (sender.id !== chrome.runtime.id || sender.origin !== "https://global.americanexpress.com"
          || typeof message.runId !== "string" || typeof message.cardId !== "string" || !offers) {
          sendResponse({ ok: false });
          return false;
        }
        const runId = message.runId;
        const cardId = message.cardId;
        void (async () => {
          const active = await options.offerOperations.getActiveRun("amex", runId);
          if (!active || active.phase !== "ready_to_add" || active.ownedTabId !== sender.tab?.id) {
            sendResponse({ ok: false });
            return;
          }
          const copy = new Map(offers.map(offer => [offer.id, offer]));
          await options.offerOperations.patch(runId, current => {
            if (current.phase !== "ready_to_add" || current.reviewId !== message.reviewId) return null;
            return { cards: current.cards.map(card => card.key === cardId ? {
              ...card,
              offers: card.offers?.map(offer => {
                const update = copy.get(offer.id);
                return update && update.name === offer.name && update.value === offer.value
                  ? { ...offer, details: update.details ?? offer.details, terms: update.terms ?? offer.terms }
                  : offer;
              }),
            } : card) };
          });
          sendResponse({ ok: true });
        })().catch(() => sendResponse({ ok: false }));
        return true;
      }

      case "AMEX_OFFERS_PROGRESS": {
        if (typeof message.runId !== "string") {
          sendResponse({ ok: true, legacy: true });
          return true;
        }
        const added = typeof message.added === "number" ? Math.max(0, message.added) : undefined;
        const failed = typeof message.failed === "number" ? Math.max(0, message.failed) : undefined;
        const unverified = typeof message.unverified === "number" ? Math.max(0, message.unverified) : undefined;
        const processed = typeof message.processed === "number" ? Math.max(0, message.processed)
          : added !== undefined && failed !== undefined && unverified !== undefined ? added + failed + unverified : undefined;
        const total = typeof message.total === "number" ? Math.max(0, message.total) : undefined;
        void options.offerOperations.patchActiveRun("amex", message.runId, {
          phase: "adding",
          ...(added === undefined ? {} : { added }),
          ...(failed === undefined ? {} : { failed }),
          ...(unverified === undefined ? {} : { unverified }),
          ...(processed === undefined ? {} : { processed }),
          ...(total === undefined ? {} : { total }),
          ...(typeof message.verifying === "boolean" ? { verifying: message.verifying } : {}),
          ...(total !== undefined && processed !== undefined ? { remaining: Math.max(0, total - processed) } : {}),
        });
        sendResponse({ ok: true });
        return true;
      }

      case "AMEX_OFFERS_COMPLETE": {
        if (typeof message.runId !== "string") {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        const runId = message.runId;
        const enrolledByCard = Array.isArray(message.enrolledByCard) ? message.enrolledByCard : null;
        void (async () => {
          const active = await options.offerOperations.getActiveRun("amex", runId);
          if (!active) {
            sendResponse({ ok: false, error: "stale_offer_operation" });
            return;
          }
          amexEnrollmentFallbackRuns.delete(runId);
          const auth = await options.getCachedAuth();
          await recordOfferActivations(
            auth?.email,
            runId,
            Math.max(
              0,
              (typeof message.added === "number" ? message.added : 0)
                - (typeof message.skipped === "number" ? message.skipped : 0),
            ),
          ).catch(() => {});
          const hasOffersToSave = enrolledByCard
            ? enrolledByCard.some((cardResult) => (
                cardResult
                && typeof cardResult === "object"
                && Array.isArray((cardResult as Record<string, unknown>).enrolledOffers)
                && ((cardResult as Record<string, unknown>).enrolledOffers as unknown[]).length > 0
              ))
            : Array.isArray(message.enrolledOffers) && message.enrolledOffers.length > 0;
          const processed = (typeof message.added === "number" ? message.added : 0)
            + (typeof message.failed === "number" ? message.failed : 0)
            + (typeof message.unverified === "number" ? message.unverified : 0);
          const total = typeof message.total === "number" ? message.total : active.total;
          await options.offerOperations.patchActiveRun("amex", runId, {
            activationRecordedAt: hasOffersToSave ? new Date().toISOString() : undefined,
            activatedMerchant: confirmedMerchant(message),
            phase: message.cancelled === true ? "cancelled" : message.sessionExpired === true || (typeof message.lastError === "string" && message.added === 0)
              ? "failed" : "completed",
            added: typeof message.added === "number" ? Math.max(0, message.added) : 0,
            failed: typeof message.failed === "number" ? Math.max(0, message.failed) : 0,
            cancelled: message.cancelled === true,
            unverified: typeof message.unverified === "number" ? message.unverified : 0,
            error:
              message.sessionExpired === true
                ? "Sign in to Amex again to continue."
                : typeof message.lastError === "string"
                  ? message.lastError
                  : null,
            saveStatus: hasOffersToSave ? "saving" : "saved",
            processed,
            total,
            verifying: false,
            remaining: total === null ? null : Math.max(0, total - processed),
          });

          let syncError: string | null = message.observationSaveStatus === "failed"
            ? "Some already-active offers could not be saved. Refresh offers to retry." : null;
          let completionSaveStatus: OfferSaveStatus = message.observationSaveStatus === "failed" ? "failed"
            : message.observationSaveStatus === "queued_for_retry" ? "queued_for_retry" : "saved";
          if (enrolledByCard) {
            for (const cardResult of enrolledByCard) {
              if (!cardResult || typeof cardResult !== "object") continue;
              const record = cardResult as Record<string, unknown>;
              if (!Array.isArray(record.enrolledOffers) || record.enrolledOffers.length === 0) continue;
              try {
                const result = await options.syncEnrolledOffers?.("amex", {
                  ...record,
                  runId,
                });
                if (result === "queued_for_retry") completionSaveStatus = mergeOfferSaveStatus(completionSaveStatus, result);
                if (result === "failed") completionSaveStatus = mergeOfferSaveStatus(completionSaveStatus, result);
              } catch (error) {
                syncError = error instanceof Error ? error.message : "Could not save one or more verified Amex offers";
              }
            }
          } else if (Array.isArray(message.enrolledOffers) && message.enrolledOffers.length > 0) {
            try {
              const result = await options.syncEnrolledOffers?.("amex", message);
              if (result === "queued_for_retry" || result === "failed") {
                completionSaveStatus = mergeOfferSaveStatus(completionSaveStatus, result);
              }
            } catch (error) {
              syncError = error instanceof Error ? error.message : "Could not save verified Amex offers";
            }
          }
          chrome.runtime.sendMessage({
            type: "AMEX_OFFERS_SYNCED",
            runId: message.runId,
            added: message.added,
            skipped: message.skipped,
            failed: message.failed,
            unverified: message.unverified,
            cancelled: message.cancelled,
            sessionExpired: message.sessionExpired,
            lastError: message.lastError,
            rounds: message.rounds,
            multiCard: enrolledByCard !== null,
            syncError,
          }).catch(() => {});
          await options.offerOperations.patch(runId, {
            saveStatus: syncError ? "failed" : completionSaveStatus,
            saveError: syncError,
          });
          sendResponse({ ok: true });
        })();
        return true;
      }

      // ── Chase Offers (sync only — discovery/enrollment handled by content script) ──
      case "CHASE_OFFERS_PROGRESS":
        if (typeof message.runId !== "string") {
          sendResponse({ ok: true, legacy: true });
          return true;
        }
        void options.offerOperations.patchActiveRun("chase", message.runId, {
          phase: "adding",
          processed: typeof message.processed === "number" && Number.isFinite(message.processed) ? Math.max(0, Math.floor(message.processed)) : 0,
          verifying: message.verifying === true,
          added: typeof message.added === "number" ? Math.max(0, message.added) : 0,
          total: typeof message.total === "number" ? Math.max(0, message.total) : null,
          remaining:
            typeof message.total === "number"
              ? Math.max(0, message.total - (typeof message.added === "number" ? message.added : 0))
              : null,
        });
        sendResponse({ ok: true });
        return true;

      case "CHASE_OFFERS_COMPLETE":
        void (async () => {
          const runId = typeof message.runId === "string" ? message.runId : null;
          if (!runId || !await options.offerOperations.getActiveRun("chase", runId)) {
            sendResponse({ ok: false, error: "stale_offer_operation" });
            return;
          }
          const auth = await options.getCachedAuth();
          await recordOfferActivations(
            auth?.email,
            runId,
            (typeof message.added === "number" ? message.added : 0)
              + (typeof message.unverified === "number" ? message.unverified : 0),
          ).catch(() => {});
          const enrolledByCard = Array.isArray(message.enrolledByCard)
            ? message.enrolledByCard
            : null;
          const hasOffersToSave = enrolledByCard
            ? enrolledByCard.some((cardResult) => (
                cardResult
                && typeof cardResult === "object"
                && Array.isArray((cardResult as Record<string, unknown>).enrolledOffers)
                && ((cardResult as Record<string, unknown>).enrolledOffers as unknown[]).length > 0
              ))
            : Array.isArray(message.enrolledOffers) && message.enrolledOffers.length > 0;
          if (runId) {
            await options.offerOperations.patchActiveRun("chase", runId, {
              activationRecordedAt: hasOffersToSave ? new Date().toISOString() : undefined,
              activatedMerchant: confirmedMerchant(message),
              phase: typeof message.error === "string" ? "failed" : message.cancelled === true ? "cancelled" : "completed",
              error: typeof message.error === "string" ? message.error
                : typeof message.verificationError === "string" ? message.verificationError : null,
              unverified: typeof message.unverified === "number" ? message.unverified : 0,
              added: typeof message.added === "number" ? Math.max(0, message.added) : 0,
              failed: typeof message.failed === "number" ? Math.max(0, message.failed) : 0,
              cancelled: message.cancelled === true,
              saveStatus: hasOffersToSave ? "saving" : "saved",
              remaining:
                typeof message.total === "number"
                  ? Math.max(
                      0,
                      message.total
                        - (typeof message.added === "number" ? message.added : 0)
                        - (typeof message.failed === "number" ? message.failed : 0)
                        - (typeof message.unverified === "number" ? message.unverified : 0),
                    )
                  : null,
            });
          }

          let saveStatus: OfferSaveStatus = "saved";
          let saveError: string | null = null;
          if (enrolledByCard) {
            for (const cardResult of enrolledByCard) {
              if (!cardResult || typeof cardResult !== "object") continue;
              const record = cardResult as Record<string, unknown>;
              if (!Array.isArray(record.enrolledOffers) || record.enrolledOffers.length === 0) {
                continue;
              }
              try {
                const result = await options.syncEnrolledOffers?.("chase", {
                  ...record,
                  runId,
                });
                if (result === "queued_for_retry" || result === "failed") {
                  saveStatus = mergeOfferSaveStatus(saveStatus, result);
                }
              } catch (error) {
                saveStatus = "failed";
                saveError = error instanceof Error
                  ? error.message
                  : "Couldn’t save one or more Chase cards to nextcard.";
              }
            }
          } else if (hasOffersToSave) {
            try {
              const result = await options.syncEnrolledOffers?.("chase", message);
              if (result === "queued_for_retry" || result === "failed") saveStatus = result;
            } catch (error) {
              saveStatus = "failed";
              saveError =
                error instanceof Error
                  ? error.message
                  : "Couldn’t save Chase offers to nextcard.";
            }
          }
          if (runId) {
            await options.offerOperations.patch(runId, { saveStatus, saveError });
          }
          sendResponse({ ok: true, saveStatus });
          if (hasOffersToSave && saveStatus === "saved") {
            void options.refreshOfferCache?.().catch(() => {});
          }
        })();
        return true;

      // ── Citi Offers ──────────────────────────────────
      case "CITI_OFFERS_FETCH": {
        const citiUrl = message.url as string;
        const citiMethod = (message.method as string) ?? "GET";
        const citiBody = (message.body as string) ?? null;

        (async () => {
          try {
            // Citi auth headers come from this page's cookies, so another open
            // Citi tab must never supply the session for this request.
            const tabId = sender.tab?.id;
            const senderUrl = sender.url ?? sender.tab?.url;
            if (tabId == null || !senderUrl
              || new URL(senderUrl).origin !== "https://online.citi.com"
              || new URL(citiUrl).origin !== "https://online.citi.com") {
              sendResponse({ status: 0, data: null });
              return;
            }

            const results = await chrome.scripting.executeScript({
              target: { tabId },
              world: "MAIN",
              func: async (url: string, method: string, body: string | null) => {
                // The tab may have navigated since it sent the message.
                if (location.origin !== "https://online.citi.com") return { status: 0, data: null };
                // Build auth headers from cookies
                const getCookie = (name: string) => {
                  const match = document.cookie.match(new RegExp(`(?:^|;)\\s*${name}=([^;]*)`));
                  return match ? decodeURIComponent(match[1]) : "";
                };
                const headers: Record<string, string> = {
                  Accept: "application/json",
                  "Content-Type": "application/json",
                  TMXSessionId: getCookie("tmx_sessionid"),
                  appVersion: getCookie("appVersion"),
                  businessCode: getCookie("businessCode"),
                  channelId: getCookie("channelId"),
                  client_id: getCookie("client_id"),
                  countryCode: getCookie("countryCode"),
                  environmentID: "SuperMarioPROD",
                };
                try {
                  const resp = await fetch(url, {
                    method,
                    headers,
                    credentials: "include",
                    body: body ?? undefined,
                    signal: AbortSignal.timeout(20_000),
                  });
                  let data = null;
                  try { data = await resp.json(); } catch { /* */ }
                  return { status: resp.status, data };
                } catch (e) {
                  return { status: 0, data: null, error: String(e) };
                }
              },
              args: [citiUrl, citiMethod, citiBody],
            });
            sendResponse(results?.[0]?.result ?? { status: 0, data: null });
          } catch (e) {
            sendResponse({ status: 0, data: null, error: String(e) });
          }
        })();
        return true;
      }

      case "CITI_OFFERS_PROGRESS":
        if (typeof message.runId !== "string") {
          sendResponse({ ok: true, legacy: true });
          return true;
        }
        void options.offerOperations.patchActiveRun("citi", message.runId, {
          phase: "adding",
          added: typeof message.added === "number" ? Math.max(0, message.added) : 0,
          total: typeof message.total === "number" ? Math.max(0, message.total) : null,
          remaining:
            typeof message.total === "number"
              ? Math.max(0, message.total - (typeof message.added === "number" ? message.added : 0))
              : null,
        });
        sendResponse({ ok: true });
        return true;

      case "CITI_OFFERS_COMPLETE":
        void (async () => {
          const runId = typeof message.runId === "string" ? message.runId : null;
          if (!runId || !await options.offerOperations.getActiveRun("citi", runId)) {
            sendResponse({ ok: false, error: "stale_offer_operation" });
            return;
          }
          const auth = await options.getCachedAuth();
          await recordOfferActivations(
            auth?.email,
            runId,
            typeof message.added === "number" ? message.added : 0,
          ).catch(() => {});
          const enrolledByCard = Array.isArray(message.enrolledByCard)
            ? message.enrolledByCard
            : null;
          const hasOffersToSave = enrolledByCard
            ? enrolledByCard.some((cardResult) => (
                cardResult
                && typeof cardResult === "object"
                && Array.isArray((cardResult as Record<string, unknown>).enrolledOffers)
                && ((cardResult as Record<string, unknown>).enrolledOffers as unknown[]).length > 0
              ))
            : Array.isArray(message.enrolledOffers) && message.enrolledOffers.length > 0;
          if (runId) {
            await options.offerOperations.patchActiveRun("citi", runId, {
              activationRecordedAt: hasOffersToSave ? new Date().toISOString() : undefined,
              activatedMerchant: confirmedMerchant(message),
              phase: typeof message.error === "string" ? "failed" : message.cancelled === true ? "cancelled" : "completed",
              error: typeof message.error === "string" ? message.error : null,
              added: typeof message.added === "number" ? Math.max(0, message.added) : 0,
              failed: typeof message.failed === "number" ? Math.max(0, message.failed) : 0,
              cancelled: message.cancelled === true,
              saveStatus: hasOffersToSave ? "saving" : "saved",
              remaining:
                typeof message.total === "number"
                  ? Math.max(
                      0,
                      message.total
                        - (typeof message.added === "number" ? message.added : 0)
                        - (typeof message.failed === "number" ? message.failed : 0),
                    )
                  : null,
            });
          }

          let saveStatus: OfferSaveStatus = "saved";
          let saveError: string | null = null;
          if (enrolledByCard) {
            for (const cardResult of enrolledByCard) {
              if (!cardResult || typeof cardResult !== "object") continue;
              const record = cardResult as Record<string, unknown>;
              if (!Array.isArray(record.enrolledOffers) || record.enrolledOffers.length === 0) {
                continue;
              }
              try {
                const result = await options.syncEnrolledOffers?.("citi", {
                  ...record,
                  runId,
                });
                if (result === "queued_for_retry" || result === "failed") {
                  saveStatus = mergeOfferSaveStatus(saveStatus, result);
                }
              } catch (error) {
                saveStatus = "failed";
                saveError = error instanceof Error
                  ? error.message
                  : "Couldn’t save one or more Citi cards to nextcard.";
              }
            }
          } else if (hasOffersToSave) {
            try {
              const result = await options.syncEnrolledOffers?.("citi", message);
              if (result === "queued_for_retry" || result === "failed") saveStatus = result;
            } catch (error) {
              saveStatus = "failed";
              saveError =
                error instanceof Error
                  ? error.message
                  : "Couldn’t save Citi offers to nextcard.";
            }
          }
          if (runId) {
            await options.offerOperations.patch(runId, { saveStatus, saveError });
          }
          sendResponse({ ok: true, saveStatus });
        })();
        return true;

      // ── Capital One Offers (shopping offers are detected, not enrolled) ──
      case "CAPITALONE_OFFERS_PROGRESS":
        if (typeof message.runId !== "string") {
          sendResponse({ ok: true, legacy: true });
          return true;
        }
        void options.offerOperations.patchActiveRun("capitalone", message.runId, {
          phase: "checking",
          total: typeof message.offersFound === "number"
            ? Math.max(0, message.offersFound)
            : null,
        });
        sendResponse({ ok: true });
        return true;

      case "CAPITALONE_OFFERS_COMPLETE":
        void (async () => {
          const runId = typeof message.runId === "string" ? message.runId : null;
          if (!runId || !await options.offerOperations.getActiveRun("capitalone", runId)) {
            sendResponse({ ok: false, error: "stale_offer_operation" });
            return;
          }
          const hasOffersToSave =
            Array.isArray(message.detectedOffers) && message.detectedOffers.length > 0;
          if (runId) {
            await options.offerOperations.patchActiveRun("capitalone", runId, {
              phase: "completed",
              added: 0,
              total:
                typeof message.synced === "number"
                  ? Math.max(0, message.synced)
                  : typeof message.offersFound === "number"
                    ? Math.max(0, message.offersFound)
                    : null,
              saveStatus: hasOffersToSave ? "saving" : "saved",
            });
          }

          let saveStatus: OfferSaveStatus = "saved";
          try {
            if (hasOffersToSave) {
              const result = await options.syncDetectedOffers?.("capitalone", message);
              if (result === "queued_for_retry" || result === "failed") saveStatus = result;
            }
          } catch {
            saveStatus = "failed";
          }
          if (runId) {
            await options.offerOperations.patch(runId, { saveStatus });
          }
          sendResponse({ ok: true, saveStatus });
        })();
        return true;

      // ── Detected Offers (all providers) ───────────────
      case "CHASE_OFFERS_DETECTED":
      case "AMEX_OFFERS_DETECTED":
        if (
          typeof message.runId === "string"
          && Array.isArray(message.detectedOffers) &&
          (message.detectedOffers.length > 0 || message.snapshotComplete === true)
        ) {
          void saveDetectedForRun(message.type === "CHASE_OFFERS_DETECTED" ? "chase" : "amex", message.runId, message)
            .then((saveStatus) => sendResponse({ ok: saveStatus !== "failed", saveStatus }));
          return true;
        }
        if (
          Array.isArray(message.detectedOffers)
          && (message.detectedOffers.length > 0 || message.snapshotComplete === true)
        ) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        sendResponse({ ok: true });
        return true;

      case "CITI_OFFERS_DETECTED":
        if (
          typeof message.runId === "string"
          && Array.isArray(message.detectedOffers)
          && message.detectedOffers.length > 0
        ) {
          const runId = message.runId;
          void saveDetectedForRun("citi", runId, message).then(async (saveStatus) => {
            const reviews = readReviewOffers(message.reviewOffers);
            const run = reviews ? await options.offerOperations.getRun("citi", runId) : null;
            if (run && typeof message.accountId === "string") {
              const accountId = message.accountId;
              const byId = new Map(reviews?.map(offer => [offer.id, offer]));
              await options.offerOperations.patch(runId, {
                cards: run.cards.map(card => card.key === accountId.slice(0, 160)
                  ? { ...card, offers: card.offers?.map(offer => {
                    const updated = byId.get(offer.id);
                    return updated ? { ...offer, details: updated.details ?? offer.details, terms: updated.terms ?? offer.terms } : offer;
                  }) }
                  : card),
              });
            }
            sendResponse({ ok: saveStatus !== "failed", saveStatus });
          });
          return true;
        }
        if (Array.isArray(message.detectedOffers) && message.detectedOffers.length > 0) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        sendResponse({ ok: true });
        return true;

      case "CAPITALONE_OFFERS_DETECTED":
        if (
          typeof message.runId === "string"
          && Array.isArray(message.detectedOffers)
          && message.detectedOffers.length > 0
        ) {
          void saveDetectedForRun("capitalone", message.runId, message)
            .then((saveStatus) => sendResponse({ ok: saveStatus !== "failed", saveStatus }));
          return true;
        }
        if (Array.isArray(message.detectedOffers) && message.detectedOffers.length > 0) {
          sendResponse({ ok: false, error: "missing_run_id" });
          return true;
        }
        sendResponse({ ok: true });
        return true;

      // ── Open Side Panel to Tools Tab ────────────────
      case "OPEN_TOOLS_TAB":
        chrome.storage.local.set({
          pendingDestination: "offers",
          pendingTab: "tools",
        });
        chrome.action.setBadgeText({ text: "!" });
        chrome.action.setBadgeBackgroundColor({ color: "#d4943a" });
        sendResponse({ ok: true });
        return true;

      // ── Chase Bonus Registration ─────────────────────
      case "CHASE_BONUS_ENROLL": {
        const bonusCards = message.cards as string[];
        const bonusLastName = message.lastName as string;
        const bonusZip = message.zip as string;

        (async () => {
          try {
            // Get auth token
            const auth = await options.getCachedAuth();
            if (!auth?.token) {
              sendResponse({ error: "Not signed in to NextCard" });
              return;
            }

            const convexUrl = __CONVEX_SITE_URL__;

            // Enroll each card
            const results: ChaseBonusResult[] = [];

            for (const cardLast4 of bonusCards) {
              try {
                const resp = await fetch(`${convexUrl}/extension/bonus-enroll`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${auth.token}`,
                  },
                  body: JSON.stringify({
                    issuer: "chase",
                    credentials: {
                      type: "card",
                      cardLast4,
                      zipCode: bonusZip,
                      lastName: bonusLastName,
                    },
                  }),
                });

                results.push(readChaseBonusResult(cardLast4, resp.ok ? await resp.json() : null));
              } catch {
                results.push(readChaseBonusResult(cardLast4, null));
              }
            }

            sendResponse({ ok: true, results });
          } catch (e) {
            sendResponse({ error: String(e) });
          }
        })();
        return true;
      }

      default:
        sendResponse({ ok: true });
        return true;
    }
  };
}

let amexOffersTabId: number | null = null;

async function returnAfterSignIn(authTab: chrome.tabs.Tab, nextCardOrigin: string) {
  const authTabId = authTab.id;
  if (authTabId === undefined) return;

  const welcomeUrl = chrome.runtime.getURL(WELCOME_PAGE_PATH);
  const guides = await chrome.tabs.query({ url: welcomeUrl });
  const guide = guides.find((tab) => tab.windowId === authTab.windowId) ?? guides[0];
  if (guide?.id !== undefined) {
    try {
      // Preserve the existing guide document and its current setup step.
      await chrome.tabs.update(guide.id, { active: true });
      await chrome.windows.update(guide.windowId, { focused: true });
      if (guide.id !== authTabId) {
        await chrome.tabs.remove(authTabId).catch(() => {
          // Returning to the guide still succeeds if Chrome already closed auth.
        });
      }
      return;
    } catch {
      // The guide may have been closed while authentication was completing.
      await chrome.tabs.update(authTabId, { url: welcomeUrl });
      return;
    }
  }

  // Sign-in outside the install guide retains the existing website handoff.
  const url = `${nextCardOrigin}/get-started-extension`;
  await chrome.tabs.update(authTabId, { url }).catch(() => chrome.tabs.create({ url }));
}

export function createExternalMessageRouter(options: {
  nextCardOrigin: string;
  setAuth: (auth: NextCardAuth) => Promise<void>;
  resetAuthCache: () => void;
  hydrateFromNextCard: () => Promise<void>;
  pullOfferUrlCache: () => Promise<void>;
}) {
  return (message: Record<string, unknown>, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
    const origin = sender.url ? new URL(sender.url).origin : "";
    const allowedOrigins = [
      options.nextCardOrigin,
      "https://nextcard.com",
      "https://www.nextcard.com",
    ];
    if (!allowedOrigins.includes(origin)) {
      console.warn("[NextCard SW] Rejected external message from:", origin);
      sendResponse({ ok: false });
      return;
    }

    if (message.type === "AUTH_TOKEN" && typeof message.token === "string") {
      const auth: NextCardAuth = {
        token: message.token,
        name: typeof message.name === "string" ? message.name : null,
        email: typeof message.email === "string" ? message.email : null,
        signedInAt: new Date().toISOString(),
      };

      void options.setAuth(auth).then(async () => {
        options.resetAuthCache();
        sendResponse({ ok: true });

        if (sender.tab?.id !== undefined) {
          try {
            await returnAfterSignIn(sender.tab, options.nextCardOrigin);
          } catch (error) {
            console.warn("[NextCard SW] Could not return after sign-in:", error);
          }
        }

        try {
          await options.hydrateFromNextCard();
        } catch (error) {
          console.warn("[NextCard SW] Hydrate after login failed:", error);
        }

        try {
          await options.pullOfferUrlCache();
        } catch (error) {
          console.warn("[NextCard SW] Offer cache pull after login failed:", error);
        }
      }, () => {
        sendResponse({ ok: false, error: "sign_in_failed" });
      }).catch(() => {
        console.warn("[NextCard SW] Post-login setup failed");
      });
      // Keep the response channel alive until credentials are persisted.
      return true;
    }

    sendResponse({ ok: false });
  };
}
