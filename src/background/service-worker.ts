import { createRewardsSummaryCache } from "./core/rewards-cache";
import { createProviderSyncTabOpener, createSyncRunCanceller } from "./core/tab-utils";
import { registerBofaOffers } from "./bofa-offers";
import { registerDoorDashTest } from "./doordash";
registerDoorDashTest();
import { registerInstallWelcome } from "../lib/welcome";
import { captureError, captureEvent } from "../lib/analytics";
import { ANALYTICS_CAPTURE_MESSAGE, installGlobalErrorReporting } from "../lib/analytics-events";
import type { NextCardAuth, ProviderId, PushToNextCardResult } from "../lib/types";
import {
  clearAuth,
  getAuth,
  getAuthGeneration,
  setAuth,
  startSignIn,
  verifyAuth,
} from "../lib/auth";
import {
  fetchExtensionProfile,
  getBestAvailableExtensionProfile,
  getStoredExtensionProfile,
  getUpgradeUrl,
  isProviderLocked,
  selectExtensionSyncProvider,
  setStoredExtensionProfile,
} from "../lib/extension-profile";
import {
  archiveRewardsAccountFromNextCard,
  deleteFromNextCard,
  deleteHouseholdProviderFromNextCard,
  pullFromNextCard,
  pullHouseholdMemberFromNextCard,
  pushToNextCard,
  validateProviderData,
} from "../lib/sync-to-nextcard";
import {
  createHouseholdSyncTarget,
  type HouseholdConfirmationRequest,
  matchesHouseholdConfirmation,
  getRewardsArchiveScope,
  getCurrentHouseholdMemberScope,
  getCurrentHouseholdOperationScope,
  getSelectedHouseholdMember,
  getHouseholdRewardsSummariesStorageKey,
  getStoredHouseholdContext,
  householdOperationScopesMatch,
  householdProviderPushScopeIsCurrent,
  isLegacyHouseholdOperationMode,
  refreshHouseholdContext,
  setSelectedHouseholdMember,
  type HouseholdOperationScope,
  type HouseholdSyncTarget,
} from "../lib/household-context";
import { normalizeRewardsSummaries, REWARDS_SUMMARIES_STORAGE_KEY } from "../lib/rewards-summary";
import { syncOffersToNextCard, syncDetectedOffersToNextCard, retryPendingOfferSyncs, pullOfferUrlCache, readOfferCounts } from "../lib/sync-offers-to-nextcard";
import type { OfferSyncPayload, DetectedOfferSyncPayload } from "../lib/sync-offers-to-nextcard";
import { retryPendingOfferActivationCompletions } from "../lib/offer-activation-usage";
import { isOfferIssuer, offerOperationScopeMatches } from "../lib/offer-operation";
import { providerRegistry } from "../providers/provider-registry";
import {
  createMessageRouter,
  createExternalMessageRouter,
  resolveSyncStarter,
  type OfferSaveRetryResult,
} from "./core/message-router";
import { createRuntimeStateStore } from "./core/runtime-state";
import {
  createExtensionNavigationState,
  registerNavigationGuard,
  sendToTab,
} from "./core/tab-utils";
import { createAmexSync } from "./syncs/amex";
import { createBiltSync } from "./syncs/bilt";
import { createCapitalOneSync } from "./syncs/capitalone";
import { createChaseSync } from "./syncs/chase";
import { createGenericSyncHandlers } from "./syncs/generic";
import { createHyattSync } from "./syncs/hyatt";
import {
  clearInjectedOfferAlerts,
  initializeMerchantOfferAlertMonitor,
} from "./merchant-offer-alerts";
import { createOfferOperationStore } from "./offer-operation-store";
import type { OfferEvidence } from "../lib/offer-selection";
import { createSignInOffers } from "./sign-in-offers";
import { offerOperationAnalyticsEvent } from "./offer-operation-analytics";
import { providerSyncAnalyticsEvent } from "./provider-sync-analytics";
import { createOfferOperationCoordinator } from "./offer-operation-coordinator";
import { canSkipTravelStep } from "../lib/travel-sync";
import { createTravelSyncCoordinator } from "./travel-sync-coordinator";

const VERIFY_INTERVAL_MS = 5 * 60 * 1000;
const BACKEND_PUSH_RETRY_COOLDOWN_MS = 30 * 1000;
type EnrolledOfferSyncMessage = Omit<OfferSyncPayload["offers"][number], "enrolledAt">;

let lastVerifyAt = 0;
let lastVerifyResult: NextCardAuth | null = null;
let pendingProviderRetryPromise: Promise<void> | null = null;
const providersRetriedThisSession = new Set<ProviderId>();
const activeHouseholdTargets = new Map<ProviderId, HouseholdSyncTarget>();
const PENDING_HOUSEHOLD_CONFIRMATION_KEY =
  "pending_household_sync_confirmation_v2";

const stateStore = createRuntimeStateStore({
  onStatusChange: (providerId, previous, next) => {
    const tracked = providerSyncAnalyticsEvent(providerId, previous, next);
    if (!tracked) return;
    void captureEvent(tracked.event, tracked.properties);
    if (next.status === "error") {
      const error = new Error(next.error ?? "Sync failed");
      error.name = "ProviderSyncFailed";
      void captureError(error, {
        source: "provider_sync",
        provider: providerId,
        fingerprint: `provider_sync_failed:${providerId}:${tracked.properties.error ?? "unknown"}`,
      });
    }
  },
});
const cancelRun = createSyncRunCanceller(stateStore);
const offerOperations = createOfferOperationStore({
  onPhaseChange: (previous, next) => {
    signInOffers.onPhaseChange(next);
    const tracked = offerOperationAnalyticsEvent(previous, next);
    if (tracked) void captureEvent(tracked.event, tracked.properties);
    if (next.phase === "failed") {
      // One error tracking issue per issuer and failure message, so a broken issuer read alerts.
      const error = new Error(next.error ?? "Offer run failed");
      error.name = "OfferOperationFailed";
      void captureError(error, {
        source: "offer_operation",
        issuer: next.issuer,
        previous_phase: previous?.phase ?? null,
        fingerprint: `offer_operation_failed:${next.issuer}:${next.error ?? "unknown"}`,
      });
    }
  },
});
let bofaOffers: ReturnType<typeof registerBofaOffers> | null = null;
let legacyOfferStarting = false;
const signInOffers = createSignInOffers(offerOperations, pullPrimaryOfferUrlCache);
const offerCoordinator = createOfferOperationCoordinator(
  offerOperations,
  getCurrentHouseholdOperationScope,
  isLegacyHouseholdOperationMode,
  () => bofaOffers?.isBusy() ?? false,
  signInOffers,
);
const extensionNavigatingTabs = createExtensionNavigationState();
const capitalOneTravelRedirects = new Map<number, (url: string) => boolean>();

const rewardsCache = createRewardsSummaryCache({ storage: chrome.storage.local, getAuthGeneration });

const persistedStateHydrated = (async () => {
  const read = rewardsCache.capture();
  const context = await getStoredHouseholdContext();
  const selectedMember = context
    ? await getSelectedHouseholdMember(context)
    : null;
  if (
    context?.capabilities.householdReads
    && context.members.length > 1
    && selectedMember
  ) {
    await stateStore.setHouseholdScope({
      accountScopeId: context.accountScopeId,
      memberId: selectedMember.id,
      memberLifecycleVersion: selectedMember.lifecycleVersion,
      isPrimary: selectedMember.isPrimary,
    });
    const scopedSummaryKey = getHouseholdRewardsSummariesStorageKey(
      context.accountScopeId,
      selectedMember.id,
      selectedMember.lifecycleVersion,
    );
    const stored = await chrome.storage.local.get(scopedSummaryKey);
    await rewardsCache.publish(read, normalizeRewardsSummaries(stored[scopedSummaryKey]), {
      accountScopeId: context.accountScopeId, memberId: selectedMember.id,
      memberLifecycleVersion: selectedMember.lifecycleVersion,
    });
    return;
  }
  await stateStore.hydratePersistedState();
})();
void offerCoordinator.resume();

async function getCachedAuth() {
  await accountTransition;
  const generation = getAuthGeneration();
  const now = Date.now();
  if (now - lastVerifyAt < VERIFY_INTERVAL_MS) return lastVerifyResult;

  const valid = await verifyAuth();
  if (!valid) {
    const verifiedGeneration = getAuthGeneration();
    await transitionAccount(async () => {
      // Verification can finish after a new login. Only clean up a still signed-out account.
      if (verifiedGeneration === getAuthGeneration() && !(await getAuth())) {
        await onSignOut();
      }
    });
  }
  const auth = await getAuth();
  if (generation !== getAuthGeneration()) return auth;
  lastVerifyAt = now;
  lastVerifyResult = auth;
  return auth;
}

function resetAuthCache() {
  lastVerifyAt = 0;
  lastVerifyResult = null;
}

function isProviderAttemptMessage(
  message: Record<string, unknown>,
  providerId: ProviderId,
  attemptId: string,
  type?: string,
) {
  if (message.provider !== providerId) {
    return false;
  }
  if (message.attemptId !== attemptId) {
    return false;
  }
  if (type && message.type !== type) {
    return false;
  }
  return true;
}

let householdProfileSwitching = false;

async function hydrateFromNextCard() {
  if (householdProfileSwitching) return;
  const read = rewardsCache.capture();
  const context = await refreshHouseholdContext()
    ?? await getStoredHouseholdContext();
  const selectedMember = context
    ? await getSelectedHouseholdMember(context)
    : null;
  const useHousehold = Boolean(
    context?.capabilities.householdReads
    && context.members.length > 1
    && selectedMember,
  );
  if (!rewardsCache.isCurrent(read)) return;
  if (context && selectedMember && useHousehold) {
    await stateStore.setHouseholdScope({
      accountScopeId: context.accountScopeId,
      memberId: selectedMember.id,
      memberLifecycleVersion: selectedMember.lifecycleVersion,
      isPrimary: selectedMember.isPrimary,
    });
  } else {
    await stateStore.setHouseholdScope(null);
  }
  if (!rewardsCache.isCurrent(read)) return;
  const result = useHousehold && selectedMember
    ? await pullHouseholdMemberFromNextCard(selectedMember.id)
    : await pullFromNextCard();
  if (!result.ok || !rewardsCache.isCurrent(read)) {
    return;
  }

  if (result.summaries) {
    const published = await rewardsCache.publish(read, result.summaries,
      context && selectedMember && useHousehold ? {
        accountScopeId: context.accountScopeId, memberId: selectedMember.id,
        memberLifecycleVersion: selectedMember.lifecycleVersion,
      } : null);
    if (!published) return;
  }

  if (!Array.isArray(result.accounts) || result.accounts.length === 0) {
    return;
  }

  // Existing server data means the user has already completed the extension onboarding.
  await chrome.storage.local.set({
    disclosureAccepted: true,
    consentGiven: true,
    firstSyncCompleted: true,
  });

  if (!rewardsCache.isCurrent(read)) return;
  let hydratedCount = 0;
  for (const account of result.accounts) {
    const providerValue: unknown = account.provider;
    if (!stateStore.isProviderId(providerValue)) {
      continue;
    }

    const providerId = providerValue;
    const currentState = stateStore.states[providerId];
    if (currentState.pendingBackendPush && currentState.data) {
      continue;
    }
    if (currentState.status === "done" && currentState.lastSyncedAt) {
      const localTime = new Date(currentState.lastSyncedAt).getTime();
      const serverTime = new Date(account.lastSyncedAt).getTime();
      if (localTime >= serverTime) {
        continue;
      }
    }

    stateStore.updateProvider(providerId, {
      status: "done",
      data: account.providerData ?? null,
      error: null,
      lastSyncedAt: account.lastSyncedAt,
    });
    hydratedCount += 1;
  }

  if (hydratedCount > 0) {
  }
}

async function prepareHouseholdSyncTarget(
  providerId: ProviderId,
  expectedScope?: HouseholdOperationScope,
) {
  const target = await createHouseholdSyncTarget(providerId, expectedScope);
  if (!target) {
    activeHouseholdTargets.delete(providerId);
    await stateStore.updateProvider(providerId, { syncTarget: null });
    return null;
  }
  const context = await getStoredHouseholdContext();
  const member = context?.members.find((candidate) => candidate.id === target.memberId);
  if (context && member) {
    await stateStore.setHouseholdScope({
      accountScopeId: context.accountScopeId,
      memberId: member.id,
      memberLifecycleVersion: member.lifecycleVersion,
      isPrimary: member.isPrimary,
    });
  }
  activeHouseholdTargets.set(providerId, target);
  await stateStore.updateProvider(providerId, { syncTarget: target });
  return target;
}

async function getHouseholdPopupState() {
  const context = await refreshHouseholdContext()
    ?? await getStoredHouseholdContext();
  if (!context) return null;
  const selectedMember = await getSelectedHouseholdMember(context);
  const pending = await chrome.storage.local.get(
    PENDING_HOUSEHOLD_CONFIRMATION_KEY,
  );
  const pendingValue = pending[PENDING_HOUSEHOLD_CONFIRMATION_KEY];
  const pendingTarget =
    typeof pendingValue === "object"
    && pendingValue !== null
    && "target" in pendingValue
    && typeof pendingValue.target === "object"
    && pendingValue.target !== null
      ? pendingValue.target
      : null;
  return {
    context,
    selectedMemberId: selectedMember?.id ?? null,
    pendingConfirmation: pendingTarget
      && "memberDisplayName" in pendingTarget
      && typeof pendingTarget.memberDisplayName === "string"
      && "provider" in pendingTarget
      && typeof pendingTarget.provider === "string"
      ? {
          memberDisplayName: pendingTarget.memberDisplayName,
          provider: pendingTarget.provider,
          operationId: "operationId" in pendingTarget && typeof pendingTarget.operationId === "string" ? pendingTarget.operationId : null,
          manualConversionRequired:
            "manualConversionRequired" in pendingValue
            && pendingValue.manualConversionRequired === true,
          collisionMemberDisplayName:
            "collisionMemberDisplayName" in pendingValue
            && typeof pendingValue.collisionMemberDisplayName === "string"
              ? pendingValue.collisionMemberDisplayName
              : null,
        }
      : null,
  };
}

async function switchHouseholdMember(memberId: string) {
  signInOffers.interrupt();
  if (householdProfileSwitching) return { ok: false, error: "household_scope_changed" };
  householdProfileSwitching = true;
  const result = await applyHouseholdMemberSwitch(memberId).finally(() => {
    householdProfileSwitching = false;
  });
  if (result.ok) await hydrateFromNextCard();
  return result;
}

async function applyHouseholdMemberSwitch(memberId: string) {
  await rewardsCache.invalidateProfile();
  const read = rewardsCache.capture();
  const context = await refreshHouseholdContext()
    ?? await getStoredHouseholdContext();
  const member = context?.members.find((candidate) => candidate.id === memberId);
  if (!context || !member) return { ok: false, error: "member_unavailable" };
  await clearInjectedOfferAlerts();
  await travelSyncCoordinator.cancel();
  await travelSyncCoordinator.resetResult();
  for (const providerKey of Object.keys(stateStore.states)) {
    if (!stateStore.isProviderId(providerKey)) continue;
    const providerId = providerKey;
    if (stateStore.getRun(providerId)) {
      await cancelRun(providerId, "Household wallet changed.");
    }
  }
  await offerCoordinator.clearAccountState();
  activeHouseholdTargets.clear();
  await cancelPendingHouseholdSync();
  await chrome.storage.local.remove([
    "offerUrlCache",
    "detectedOfferUrlCache",
  ]);
  if (!await rewardsCache.publish(read, [], null)) return {ok:false,error:"household_scope_changed"};
  await setSelectedHouseholdMember(member.id);
  if (!rewardsCache.isCurrent(read)) return {ok:false,error:"household_scope_changed"};
  await stateStore.setHouseholdScope({
    accountScopeId: context.accountScopeId,
    memberId: member.id,
    memberLifecycleVersion: member.lifecycleVersion,
    isPrimary: member.isPrimary,
  });
  const scopedSummaryKey = getHouseholdRewardsSummariesStorageKey(
    context.accountScopeId,
    member.id,
    member.lifecycleVersion,
  );
  const scopedSummaries = await chrome.storage.local.get(scopedSummaryKey);
  await rewardsCache.publish(read, normalizeRewardsSummaries(scopedSummaries[scopedSummaryKey]), {
    accountScopeId: context.accountScopeId, memberId: member.id,
    memberLifecycleVersion: member.lifecycleVersion,
  });
  await clearInjectedOfferAlerts();
  return { ok: true };
}

async function cancelPendingHouseholdSync(expectedProvider?: ProviderId, expectedOperationId?: string) {
  const stored = await chrome.storage.local.get(
    PENDING_HOUSEHOLD_CONFIRMATION_KEY,
  );
  const pending = stored[PENDING_HOUSEHOLD_CONFIRMATION_KEY];
  const target = pending && typeof pending === "object" && "target" in pending
    && pending.target && typeof pending.target === "object" ? pending.target : null;
  if (expectedOperationId && (!target || !("operationId" in target)
      || target.operationId !== expectedOperationId)) return { ok: false };
  if (expectedProvider && (!target || !("provider" in target)
      || target.provider !== expectedProvider)) return { ok: false };
  if (target && "provider" in target && stateStore.isProviderId(target.provider)) {
    stateStore.updateProvider(target.provider, {
      status: "idle",
      error: null,
      backendSyncStatus: null,
      backendSyncError: null,
      pendingBackendPush: false,
      syncTarget: null,
    });
    activeHouseholdTargets.delete(target.provider);
  }
  await chrome.storage.local.remove(PENDING_HOUSEHOLD_CONFIRMATION_KEY);
  return { ok: true };
}

let householdConfirmationInFlight: Promise<{ ok: boolean; error?: string }> | null = null;

async function confirmPendingHouseholdSync(request: HouseholdConfirmationRequest) {
  const stored = await chrome.storage.local.get(
    PENDING_HOUSEHOLD_CONFIRMATION_KEY,
  );
  const pending = stored[PENDING_HOUSEHOLD_CONFIRMATION_KEY];
  if (!matchesHouseholdConfirmation(pending, request)) {
    return { ok: false, error: "This confirmation changed. Check the current account and try again." };
  }
  if (
    typeof pending !== "object"
    || pending === null
    || !("target" in pending)
    || typeof pending.target !== "object"
    || pending.target === null
    || !("provider" in pending.target)
    || !stateStore.isProviderId(pending.target.provider)
    || !("memberId" in pending.target)
    || typeof pending.target.memberId !== "string"
    || !("memberDisplayName" in pending.target)
    || typeof pending.target.memberDisplayName !== "string"
    || !("accountScopeId" in pending.target)
    || typeof pending.target.accountScopeId !== "string"
    || !("memberLifecycleVersion" in pending.target)
    || typeof pending.target.memberLifecycleVersion !== "number"
    || !("contextRevision" in pending.target)
    || typeof pending.target.contextRevision !== "string"
    || !("operationId" in pending.target)
    || typeof pending.target.operationId !== "string"
    || !("data" in pending)
  ) {
    return { ok: false, error: "confirmation_not_found" };
  }
  const target: HouseholdSyncTarget = {
    provider: pending.target.provider,
    memberId: pending.target.memberId,
    memberDisplayName: pending.target.memberDisplayName,
    accountScopeId: pending.target.accountScopeId,
    memberLifecycleVersion: pending.target.memberLifecycleVersion,
    contextRevision: pending.target.contextRevision,
    operationId: pending.target.operationId,
  };
  const validated = validateProviderData(target.provider, pending.data);
  if (!validated.ok) return { ok: false, error: validated.error };
  // Confirm the profile the user reviewed is still selected before any write.
  if (!await createHouseholdSyncTarget(target.provider, target)) {
    return { ok: false, error: "household_scope_changed" };
  }
  if (request.correctProfile) {
    if (!("collisionMemberId" in pending) || typeof pending.collisionMemberId !== "string" ||
        !("collisionMemberLifecycleVersion" in pending) || typeof pending.collisionMemberLifecycleVersion !== "number" ||
        !("correctionDeleteOperationId" in pending) || typeof pending.correctionDeleteOperationId !== "string") {
      return { ok: false, error: "Scan again to review the profile correction." };
    }
    const authGeneration = getAuthGeneration();
    const currentTarget = await createHouseholdSyncTarget(target.provider, target);
    const context = await getStoredHouseholdContext();
    const source = context?.members.find((member) => member.id === pending.collisionMemberId);
    if (!currentTarget || !context || !source ||
        source.lifecycleVersion !== pending.collisionMemberLifecycleVersion ||
        context.accountScopeId !== target.accountScopeId ||
        context.contextRevision !== target.contextRevision || getAuthGeneration() !== authGeneration) {
      return { ok: false, error: "household_scope_changed" };
    }
    const deleted = await deleteHouseholdProviderFromNextCard({
      ...currentTarget,
      memberId: source.id,
      memberDisplayName: source.displayName,
      memberLifecycleVersion: source.lifecycleVersion,
      operationId: pending.correctionDeleteOperationId,
    });
    if (!deleted.ok) return deleted;
    if (getAuthGeneration() !== authGeneration) return { ok: false, error: "household_scope_changed" };
    // Save the cleared state before retrying, including when a balance conversion
    // requires another confirmation or the save must be retried after a failure.
    await chrome.storage.local.set({
      [PENDING_HOUSEHOLD_CONFIRMATION_KEY]: { target: currentTarget, data: validated.data },
    });
    return confirmPendingHouseholdSync({
      operationId: currentTarget.operationId, correctProfile: false, manualConversionRequired: false,
    });
  }
  if (
    "collisionMemberId" in pending
    && typeof pending.collisionMemberId === "string"
  ) {
    const switched = await switchHouseholdMember(pending.collisionMemberId);
    if (!switched.ok) return switched;
    const collisionTarget = await prepareHouseholdSyncTarget(target.provider);
    if (!collisionTarget) {
      return { ok: false, error: "member_unavailable" };
    }
    const authGeneration = getAuthGeneration();
    const isContextCurrent = () => providerPushContextIsCurrent(target.provider, collisionTarget, null, authGeneration, null);
    const collisionResult = await pushToNextCard(
      target.provider,
      validated.data,
      { target: collisionTarget, isContextCurrent },
    );
    if (!await isContextCurrent()) return { ok: false, error: "sync_cancelled" };
    updateProviderFromBackendPush(target.provider, collisionResult);
    if (!collisionResult.ok) return collisionResult;
    await hydrateFromNextCard();
    return { ok: true };
  }
  activeHouseholdTargets.set(target.provider, target);
  const authGeneration = getAuthGeneration();
  const isContextCurrent = () => providerPushContextIsCurrent(target.provider, target, null, authGeneration, null);
  const result = await pushToNextCard(target.provider, validated.data, {
    target,
    isContextCurrent,
    identityConfirmed: true,
    manualConversionConfirmed:
      "manualConversionRequired" in pending &&
      pending.manualConversionRequired === true,
  });
  if (!await isContextCurrent()) return { ok: false, error: "sync_cancelled" };
  if (result.manualConversionRequired) {
    await chrome.storage.local.set({
      [PENDING_HOUSEHOLD_CONFIRMATION_KEY]: {
        ...pending,
        manualConversionRequired: true,
      },
    });
    stateStore.updateProvider(target.provider, {
      status: "awaiting_confirmation",
      error: null,
      progressMessage:
        `Review the saved balance conversion for ${target.memberDisplayName}.`,
      backendSyncStatus: null,
      backendSyncError: null,
      pendingBackendPush: false,
    });
    return {
      ok: false,
      error: result.error,
      manualConversionRequired: true,
    };
  }
  updateProviderFromBackendPush(target.provider, result);
  if (!result.ok) {
    return {
      ok: false,
      error: result.error,
      manualConversionRequired: false,
    };
  }
  await chrome.storage.local.remove(PENDING_HOUSEHOLD_CONFIRMATION_KEY);
  await hydrateFromNextCard();
  return { ok: true };
}

async function refreshExtensionProfile() {
  try {
    const profile = await fetchExtensionProfile();
    if (profile?.accountLevel === "pro") {
      void retryPendingProviderPushes({ includeBlocked: true });
    }
    return profile;
  } catch (error) {
    console.warn("[NextCard SW] Extension profile refresh failed:", error);
    const storedProfile = await getStoredExtensionProfile();
    if (storedProfile?.accountLevel === "pro") {
      void retryPendingProviderPushes({ includeBlocked: true });
    }
    return storedProfile;
  }
}

function formatProgramNames(programs: PushToNextCardResult["skippedRewardsPrograms"]) {
  if (!programs?.length) return "some rewards programs";
  const names = programs.map((program) => program.name).filter(Boolean);
  if (names.length === 0) return "some rewards programs";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function getBackendSyncError(result: PushToNextCardResult) {
  const skippedNames = formatProgramNames(result.skippedRewardsPrograms);
  if (!result.ok && result.error === "selection_locked") {
    return `${skippedNames} were captured but not saved to nextcard because your current plan limits synced rewards programs. Upgrade to Pro or retry after upgrading.`;
  }
  const messages: Record<string, string> = {
    identity_conflict:
      "This provider account is already assigned to another Household profile. Switch profiles or manage the assignment on nextcard.",
    assignment_conflict:
      "This provider account is already assigned to another Household profile. Switch profiles or manage the assignment on nextcard.",
    context_stale:
      "Your Household profiles changed during this sync. Start the sync again with the intended profile.",
    member_unavailable:
      "This Household profile is no longer available for syncing. Choose another profile.",
    member_gone:
      "This Household profile was permanently removed. Choose another profile.",
    extension_writes_disabled:
      "Household rewards sync is temporarily unavailable. Your existing data was not changed.",
    extension_reads_disabled:
      "Household rewards sync is temporarily unavailable. Your existing data was not changed.",
    household_capability_disabled:
      "Household rewards sync is temporarily unavailable. Your existing data was not changed.",
    issuer_member_sync_unsupported:
      "Bank sync for this Household profile is not enabled yet. Switch to Primary or update the extension and try again.",
    extension_upgrade_required:
      "Update the nextcard extension before syncing another Household profile.",
    operation_expired:
      "This sync confirmation expired. Start the sync again.",
    preflight_expired:
      "This sync confirmation expired. Start the sync again.",
    operation_mismatch:
      "The saved sync no longer matches this request. Start the sync again.",
  };
  if (!result.ok && result.error && messages[result.error]) {
    return messages[result.error];
  }
  if (!result.ok) {
    return result.error ?? "Could not save this sync to nextcard.";
  }
  return `${skippedNames} were captured but not saved to nextcard because your current plan limits synced rewards programs. Upgrade to Pro or retry after upgrading.`;
}

function updateProviderFromBackendPush(
  providerId: ProviderId,
  result: PushToNextCardResult,
) {
  const skippedCount = result.skippedRewardsPrograms?.length ?? 0;
  const syncedCount = result.syncedRewardsPrograms?.length ?? 0;
  const attemptedAt = new Date().toISOString();

  if (result.ok && skippedCount === 0) {
    stateStore.updateProvider(providerId, {
      status: "done",
      error: null,
      backendSyncStatus: "saved",
      cardSync: result.cardSync,
      backendSyncError: null,
      pendingBackendPush: false,
      lastBackendPushAttemptAt: attemptedAt,
      lastSyncedAt: new Date().toISOString(),
    });
    providersRetriedThisSession.delete(providerId);
    return;
  }

  if (result.isLimited === true && skippedCount === 0) {
    result = {
      ...result,
      skippedRewardsPrograms: [
        {
          id: "unknown",
          slug: "unknown",
          name: "Some rewards programs",
        },
      ],
    };
  }

  const backendSyncError = getBackendSyncError(result);
  if (result.ok && skippedCount > 0 && syncedCount > 0) {
    stateStore.updateProvider(providerId, {
      status: "done",
      error: backendSyncError,
      backendSyncStatus: "partial",
      backendSyncError,
      pendingBackendPush: true,
      lastBackendPushAttemptAt: attemptedAt,
    });
    return;
  }

  const nonRetryableErrors = new Set([
    "assignment_conflict",
    "identity_conflict",
    "context_stale",
    "member_unavailable",
    "member_gone",
    "extension_writes_disabled",
    "extension_reads_disabled",
    "household_capability_disabled",
    "issuer_member_sync_unsupported",
    "extension_upgrade_required",
    "operation_expired",
    "preflight_expired",
    "operation_mismatch",
    "manual_conversion_required",
  ]);
  const blocked = result.error === "selection_locked"
    || skippedCount > 0
    || (result.error ? nonRetryableErrors.has(result.error) : false);
  const backendSyncStatus = blocked ? "blocked" : "failed";
  stateStore.updateProvider(providerId, {
    status: "error",
    error: backendSyncError,
    lastSyncedAt: null,
    backendSyncStatus,
    backendSyncError,
    pendingBackendPush: !blocked,
    lastBackendPushAttemptAt: attemptedAt,
  });
}

async function recordConsent(message: Record<string, unknown>) {
  const auth = await getCachedAuth();
  if (!auth?.token) {
    console.warn(
      "[NextCard SW] Consent: no auth token available, skipping API call",
    );
    throw new Error("No authenticated nextcard account");
  }

  try {
    const response = await fetch(`${__CONVEX_SITE_URL__}/extension/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
      },
      body: JSON.stringify({
        consentType: message.consentType,
        extensionVersion: message.extensionVersion,
        userAgent: message.userAgent,
      }),
    });
    if (!response.ok) throw new Error(`Consent API returned ${response.status}`);
  } catch {
    console.warn("[NextCard SW] Consent API call failed");
    throw new Error("Consent API call failed");
  }
}

let accountTransition: Promise<void> = Promise.resolve();
function transitionAccount(action: () => Promise<void>): Promise<void> {
  const previousPublications = rewardsCache.invalidateProfile();
  const next = accountTransition.then(async () => {
    await previousPublications;
    await action();
  });
  accountTransition = next.catch(() => undefined);
  return next;
}

async function onSignOut() {
  signInOffers.interrupt();
  resetAuthCache();
  void clearInjectedOfferAlerts().catch(() => undefined);
  for (const providerKey of Object.keys(stateStore.states)) {
    if (stateStore.isProviderId(providerKey) && stateStore.getRun(providerKey)) {
      await cancelRun(providerKey, "nextcard account changed.");
    }
  }
  stateStore.resetAllStates();
  activeHouseholdTargets.clear();
  const cleanup = await Promise.allSettled([
    setStoredExtensionProfile(null),
    offerCoordinator.clearAccountState(),
    travelSyncCoordinator.clear(),
  ]);
  // Keep account transitions serialized even when one storage operation fails.
  const failed = cleanup.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

function householdSyncTargetsMatch(
  left: HouseholdSyncTarget | null,
  right: HouseholdSyncTarget | null,
) {
  if (!left || !right) return left === right;
  return left.provider === right.provider
    && left.operationId === right.operationId
    && householdOperationScopesMatch(left, right);
}

function providerRunIsCurrent(providerId: ProviderId, attemptId: string | null) {
  return attemptId === null
    ? stateStore.getRun(providerId) === null
    : stateStore.isRunActive(providerId, attemptId);
}

async function providerPushContextIsCurrent(
  providerId: ProviderId,
  target: HouseholdSyncTarget | null,
  fallbackScope: HouseholdOperationScope | null,
  authGeneration: number,
  attemptId: string | null,
) {
  const currentTarget = activeHouseholdTargets.get(providerId)
    ?? stateStore.states[providerId].syncTarget
    ?? null;
  if (
    getAuthGeneration() !== authGeneration
    || !providerRunIsCurrent(providerId, attemptId)
    || !householdSyncTargetsMatch(target, currentTarget)
  ) return false;

  const currentScope = await getCurrentHouseholdMemberScope();
  const legacyMode = target || fallbackScope
    ? false
    : await isLegacyHouseholdOperationMode();
  const scopeIsCurrent = householdProviderPushScopeIsCurrent(
    target,
    fallbackScope,
    currentScope,
    legacyMode,
  );
  const latestTarget = activeHouseholdTargets.get(providerId)
    ?? stateStore.states[providerId].syncTarget
    ?? null;
  return scopeIsCurrent
    && getAuthGeneration() === authGeneration
    && providerRunIsCurrent(providerId, attemptId)
    && householdSyncTargetsMatch(target, latestTarget);
}

async function pushScrapedData(providerId: ProviderId, data: unknown) {
  const authGeneration = getAuthGeneration();
  const attemptId = stateStore.getRun(providerId)?.attemptId ?? null;
  const target = activeHouseholdTargets.get(providerId)
    ?? stateStore.states[providerId].syncTarget
    ?? null;
  const fallbackScope = target
    ? null
    : await getCurrentHouseholdMemberScope();
  const validated = validateProviderData(providerId, data);
  if (!validated.ok) {
    const attemptedAt = new Date().toISOString();
    stateStore.updateProvider(providerId, {
      status: "error",
      error: validated.error,
      backendSyncStatus: "failed",
      backendSyncError: validated.error,
      pendingBackendPush: false,
      lastBackendPushAttemptAt: attemptedAt,
    });
    return { ok: false, error: validated.error };
  }

  const result = await pushToNextCard(providerId, validated.data, {
    target,
    isContextCurrent: () => providerPushContextIsCurrent(providerId, target, fallbackScope, authGeneration, attemptId),
  });
  if (!await providerPushContextIsCurrent(
    providerId,
    target,
    fallbackScope,
    authGeneration,
    attemptId,
  )) {
    return { ok: false, error: "sync_cancelled" };
  }
  if (
    target
    && (result.error === "identity_conflict"
      || result.error === "assignment_conflict")
    && result.existingMemberId
  ) {
    const context = await getStoredHouseholdContext();
    const collisionMember = context?.members.find(
      (member) => member.id === result.existingMemberId,
    );
    if (collisionMember) {
      await chrome.storage.local.set({
        [PENDING_HOUSEHOLD_CONFIRMATION_KEY]: {
          target,
          data: validated.data,
          collisionMemberId: collisionMember.id,
          collisionMemberDisplayName: collisionMember.displayName,
          collisionMemberLifecycleVersion: collisionMember.lifecycleVersion,
          correctionDeleteOperationId: crypto.randomUUID(),
        },
      });
      stateStore.updateProvider(providerId, {
        status: "awaiting_confirmation",
        error: null,
        progressMessage:
          `This account appears to belong to ${collisionMember.displayName}.`,
        backendSyncStatus: null,
        backendSyncError: null,
        pendingBackendPush: false,
        lastBackendPushAttemptAt: new Date().toISOString(),
      });
      return { ...result, awaitingConfirmation: true };
    }
  }
  if (
    target
    && (result.confirmationRequired || result.manualConversionRequired)
  ) {
    await chrome.storage.local.set({
      [PENDING_HOUSEHOLD_CONFIRMATION_KEY]: {
        target,
        data: validated.data,
        manualConversionRequired: result.manualConversionRequired === true,
      },
    });
    const confirmationMessage = result.manualConversionRequired
      ? `Confirm converting the saved balance and syncing ${providerId} for ${target.memberDisplayName}.`
      : `Confirm this ${providerId} account belongs to ${target.memberDisplayName}.`;
    stateStore.updateProvider(providerId, {
      status: "awaiting_confirmation",
      error: null,
      progressMessage: confirmationMessage,
      backendSyncStatus: null,
      backendSyncError: null,
      pendingBackendPush: false,
      lastBackendPushAttemptAt: new Date().toISOString(),
    });
    return { ...result, awaitingConfirmation: true };
  }
  updateProviderFromBackendPush(providerId, result);
  if (result.ok) {
    try {
      await hydrateFromNextCard();
    } catch (error) {
      console.warn(
        "[NextCard SW] Rewards summary refresh after sync failed:",
        error,
      );
    }
  }
  if (!result.ok && result.error === "selection_locked") {
    await refreshExtensionProfile();
  }
  return result;
}

async function archiveRewardsAccount(accountId: string, expectedScope: HouseholdOperationScope | null) {
  const read = rewardsCache.capture();
  const generation = getAuthGeneration();
  const scope = await getRewardsArchiveScope(expectedScope);
  if (generation !== getAuthGeneration()) return {ok:false,error:"Your account changed. Refresh and try again."};
  const result = await archiveRewardsAccountFromNextCard(accountId, scope ?? undefined);
  if (result.ok) await rewardsCache.remove(read, accountId, scope);
  return result;
}

async function deleteProviderFromNextCard(providerId: ProviderId, expectedScope?: HouseholdOperationScope) {
  // Deletion is its own immutable operation. Never reuse the operation ID from
  // the sync that originally created the provider account.
  const target = await createHouseholdSyncTarget(providerId, expectedScope);
  const result = target
    ? await deleteHouseholdProviderFromNextCard(target)
    : await deleteFromNextCard(providerId);
  if (result.ok) {
    stateStore.updateProvider(providerId, {
      status: "idle",
      data: null,
      error: null,
      lastSyncedAt: null,
      progressMessage: null,
      backendSyncStatus: null,
      backendSyncError: null,
      pendingBackendPush: false,
      lastBackendPushAttemptAt: null,
    });
    try {
      await hydrateFromNextCard();
    } catch (error) {
      console.warn(
        "[NextCard SW] Rewards summary refresh after delete failed:",
        error,
      );
    }
  }
  return result;
}

async function retryPendingProviderPushes(
  options: { includeBlocked?: boolean } = {},
) {
  if (pendingProviderRetryPromise) {
    return pendingProviderRetryPromise;
  }

  pendingProviderRetryPromise = (async () => {
    const now = Date.now();
    const householdContext = await getStoredHouseholdContext();
    const householdRetryRequiresTarget = Boolean(
      householdContext?.capabilities.householdReads
      && householdContext.members.length > 1,
    );
    for (const providerId of Object.keys(stateStore.states) as ProviderId[]) {
      const state = stateStore.states[providerId];
      if (!state.pendingBackendPush || !state.data) continue;
      if (stateStore.getRun(providerId)) continue;
      if (providersRetriedThisSession.has(providerId)) continue;
      if (state.backendSyncStatus === "blocked" && !options.includeBlocked) continue;
      if (householdRetryRequiresTarget && !state.syncTarget) continue;

      const lastAttemptMs = state.lastBackendPushAttemptAt
        ? Date.parse(state.lastBackendPushAttemptAt)
        : 0;
      if (
        Number.isFinite(lastAttemptMs) &&
        lastAttemptMs > 0 &&
        now - lastAttemptMs < BACKEND_PUSH_RETRY_COOLDOWN_MS
      ) {
        continue;
      }

      providersRetriedThisSession.add(providerId);
      await pushScrapedData(providerId, state.data);
      if (stateStore.states[providerId].pendingBackendPush) {
        providersRetriedThisSession.delete(providerId);
      }
    }
  })().finally(() => {
    pendingProviderRetryPromise = null;
  });

  return pendingProviderRetryPromise;
}

let upgradeTabPromise: Promise<void> | null = null;

function samePageUrl(left: string, right: string) {
  try {
    const leftUrl = new URL(left);
    const rightUrl = new URL(right);
    return (
      leftUrl.origin === rightUrl.origin
      && leftUrl.pathname === rightUrl.pathname
      && leftUrl.search === rightUrl.search
    );
  } catch {
    return false;
  }
}

async function openUpgradeTab() {
  if (upgradeTabPromise) {
    return upgradeTabPromise;
  }

  upgradeTabPromise = (async () => {
    const profile = await getStoredExtensionProfile();
    const upgradeUrl = getUpgradeUrl(profile);
    const existingTab = (await chrome.tabs.query({})).find((tab) =>
      tab.url ? samePageUrl(tab.url, upgradeUrl) : false
    );

    if (existingTab?.id != null) {
      if (existingTab.windowId != null) {
        await chrome.windows.update(existingTab.windowId, { focused: true });
      }
      await chrome.tabs.update(existingTab.id, { active: true, url: upgradeUrl });
      return;
    }

    await chrome.tabs.create({ url: upgradeUrl, active: true });
  })();

  try {
    await upgradeTabPromise;
  } finally {
    upgradeTabPromise = null;
  }
}

const openSyncTab = createProviderSyncTabOpener({
  providerRegistry,
  stateStore,
  getReservedTabIds: async () => {
    const active = (await offerOperations.getSnapshot()).active;
    return active?.ownedTabId != null ? [active.ownedTabId] : [];
  },
});

const genericHandlers = createGenericSyncHandlers({
  openSyncTab,
  providerRegistry,
  stateStore,
  extensionNavigatingTabs,
  isProviderAttemptMessage,
  pushToNextCard: pushScrapedData,
});

const syncHandlers = {
  generic: genericHandlers.startSync,
  atmos: genericHandlers.startAtmosSync,
  "chase-v1": createChaseSync({
    openSyncTab,
    stateStore,
    extensionNavigatingTabs,
    isProviderAttemptMessage,
    pushToNextCard: pushScrapedData,
    refreshOfferUrlCache: pullPrimaryOfferUrlCache,
  }),
  amex: createAmexSync({
    openSyncTab,
    stateStore,
    waitForGenericLoginAndExtract: genericHandlers.waitForGenericLoginAndExtract,
    isProviderAttemptMessage,
    pushToNextCard: pushScrapedData,
  }),
  capitalone: createCapitalOneSync({
    openSyncTab,
    providerRegistry,
    stateStore,
    extensionNavigatingTabs,
    capitalOneTravelRedirects,
    waitForGenericLoginAndExtract: genericHandlers.waitForGenericLoginAndExtract,
    isProviderAttemptMessage,
    pushToNextCard: pushScrapedData,
  }),
  hyatt: createHyattSync({
    openSyncTab,
    providerRegistry,
    stateStore,
    extensionNavigatingTabs,
    waitForGenericLoginAndExtract: genericHandlers.waitForGenericLoginAndExtract,
    isProviderAttemptMessage,
    pushToNextCard: pushScrapedData,
  }),
  bilt: createBiltSync({
    openSyncTab,
    providerRegistry,
    stateStore,
    extensionNavigatingTabs,
    waitForGenericLoginAndExtract: genericHandlers.waitForGenericLoginAndExtract,
    isProviderAttemptMessage,
    pushToNextCard: pushScrapedData,
  }),
};

async function providerIsLocked(providerId: ProviderId) {
  const profile = await getBestAvailableExtensionProfile();
  if (isProviderLocked(profile, providerId)) {
    return true;
  }

  if (profile?.accountLevel === "pro") {
    return false;
  }

  try {
    const selection = await selectExtensionSyncProvider(providerId);
    return !selection.ok;
  } catch (error) {
    console.warn("[NextCard SW] Extension provider selection failed:", error);
    return true;
  }
}

async function startProviderForTravelSync(providerId: ProviderId) {
  await persistedStateHydrated;
  const status = stateStore.states[providerId].status;
  if (
    stateStore.getRun(providerId)
    || status === "awaiting_confirmation"
    || status === "detecting_login"
    || status === "waiting_for_login"
    || status === "extracting"
  ) {
    return true;
  }
  if (await providerIsLocked(providerId)) return false;

  const startSync = resolveSyncStarter(providerId, providerRegistry, syncHandlers);
  void startSync().catch((error) => {
    const errorMessage = error instanceof Error ? error.message : "Sync failed";
    stateStore.updateProvider(providerId, {
      status: "error",
      error: errorMessage,
      progressMessage: null,
    });
  });
  return stateStore.waitForSyncStart(providerId);
}

async function waitForTravelProviderCompletion(providerId: ProviderId, stopped: () => boolean) {
  while (true) {
    const state = stateStore.states[providerId];
    const active = state.status === "detecting_login"
      || state.status === "waiting_for_login"
      || state.status === "extracting"
      || state.status === "awaiting_confirmation";
    if (!active) {
      return {
        skipped: state.status === "idle" || (state.status === "cancelled" && !state.error),
        succeeded:
          state.status === "done"
          && state.pendingBackendPush !== true
          && state.backendSyncStatus !== "partial"
          && state.backendSyncStatus !== "blocked"
          && state.backendSyncStatus !== "failed",
      };
    }
    // Stop waiting even if a different pending confirmation replaced this
    // one. Do not touch that confirmation or interrupt an acknowledged write.
    if (stopped() && (state.status === "awaiting_confirmation" || canSkipTravelStep(state))) {
      return { succeeded: false, skipped: true };
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

const travelSyncCoordinator = createTravelSyncCoordinator({
  storage: chrome.storage.local,
  isProviderId: stateStore.isProviderId,
  prepareProvider: async (providerId, scope) => {
    // Resuming an existing batch must leave the account confirmation intact.
    if (stateStore.states[providerId].status === "awaiting_confirmation") return true;
    try {
      await prepareHouseholdSyncTarget(providerId, scope ?? undefined);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === "household_scope_changed") {
        return false;
      }
      throw error;
    }
  },
  startProvider: startProviderForTravelSync,
  waitForCompletion: waitForTravelProviderCompletion,
  cancelProvider: async (providerId) => {
    if (stateStore.states[providerId].status === "awaiting_confirmation") {
      await cancelPendingHouseholdSync(providerId, stateStore.states[providerId].syncTarget?.operationId);
    } else if (stateStore.getRun(providerId) && canSkipTravelStep(stateStore.states[providerId])) {
      await cancelRun(providerId);
    }
  },
  getCurrentScope: getCurrentHouseholdMemberScope,
});

void persistedStateHydrated.then(() => travelSyncCoordinator.resume());

async function pullPrimaryOfferUrlCache() {
  const context = await getStoredHouseholdContext();
  const selectedMember = context
    ? await getSelectedHouseholdMember(context)
    : null;
  if (
    context &&
    selectedMember &&
    !selectedMember.isPrimary &&
    !context.capabilities.memberOfferReads
  ) {
    await chrome.storage.local.remove(["offerUrlCache", "detectedOfferUrlCache"]);
    return;
  }
  return pullOfferUrlCache(await getCurrentHouseholdOperationScope());
}

async function canCurrentMemberWriteOffers() {
  const context = await getStoredHouseholdContext();
  const selectedMember = context
    ? await getSelectedHouseholdMember(context)
    : null;
  return !context || !selectedMember || selectedMember.isPrimary
    || context.capabilities.memberOfferWrites;
}

registerInstallWelcome();
bofaOffers = registerBofaOffers({
  canWriteOffers: canCurrentMemberWriteOffers,
  isOtherBusy: async () => {
    if (offerCoordinator.isStarting() || legacyOfferStarting) return true;
    const active = (await offerOperations.getSnapshot()).active;
    return Boolean(active && active.phase !== "ready_to_add");
  },
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.windowId) {
    chrome.sidePanel.open({ windowId: tab.windowId });
  }
});

registerNavigationGuard({
  extensionNavigatingTabs,
  capitalOneTravelRedirects,
  providerRegistry,
  stateStore,
  cancelRun,
});
void initializeMerchantOfferAlertMonitor();

installGlobalErrorReporting(self, "service_worker", (error, context) => void captureError(error, context));
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install" && details.reason !== "update") return;
  void captureEvent(details.reason === "install" ? "extension_installed" : "extension_updated", {
    previous_version: details.previousVersion,
  });
});
// Extension pages forward their events here so all events share the service worker's identity.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || message?.type !== ANALYTICS_CAPTURE_MESSAGE) return;
  if (typeof message.event !== "string" || typeof message.properties !== "object" || message.properties === null) return;
  void captureEvent(message.event, message.properties);
});

chrome.runtime.onMessage.addListener(
  createMessageRouter({
    getBofaPageOverlay: async tabId => await bofaOffers?.getPageOverlay(tabId) ?? null,
    cancelBofaPageOverlay: async (tabId, operationId) => await bofaOffers?.cancelPageOverlay(tabId, operationId) ?? false,
    providerRegistry,
    stateStore,
    syncHandlers,
    cancelRun,
    startSignIn,
    signOut: () => transitionAccount(async () => {
      await clearAuth();
      await onSignOut();
    }),
    getCachedAuth,
    recordConsent,
    pushToNextCard: pushScrapedData,
    archiveRewardsAccount,
    deleteFromNextCard: deleteProviderFromNextCard,
    isProviderLocked: providerIsLocked,
    prepareSyncTarget: async (providerId, expectedScope) =>
      Boolean(await prepareHouseholdSyncTarget(providerId, expectedScope)),
    confirmHouseholdSync: (request) => {
      if (householdConfirmationInFlight) return Promise.resolve({ ok: false, error: "A confirmation is already in progress." });
      householdConfirmationInFlight = confirmPendingHouseholdSync(request)
        .finally(() => { householdConfirmationInFlight = null; });
      return householdConfirmationInFlight;
    },
    cancelHouseholdSyncConfirmation: (operationId) => householdConfirmationInFlight
      ? Promise.resolve({ ok: false }) : cancelPendingHouseholdSync(undefined, operationId),
    switchHouseholdMember,
    getHouseholdState: getHouseholdPopupState,
    getExtensionProfile: getStoredExtensionProfile,
    refreshExtensionProfile,
    openUpgrade: openUpgradeTab,
    canWriteOffers: canCurrentMemberWriteOffers,
    offerOperations,
    offerCoordinator,
    signInOffers,
    retryOfferSaves: retryQueuedOfferSyncs,
    refreshOfferCache: pullPrimaryOfferUrlCache,
    getActiveOfferCounts: async (expected, refresh) => {
      const context = await getStoredHouseholdContext();
      if (!context) return null;
      const member = await getSelectedHouseholdMember(context);
      if (expected) {
        if (context.accountScopeId !== expected.accountScopeId || context.contextRevision !== expected.contextRevision
          || !member || member.id !== expected.memberId || member.lifecycleVersion !== expected.memberLifecycleVersion) return null;
      } else if (context.householdActivated) return null;
      if (member && !member.isPrimary && !context.capabilities.memberOfferReads) return null;
      const scope = await getCurrentHouseholdOperationScope();
      if (scope ? !expected || !householdOperationScopesMatch(expected, scope) : member && !member.isPrimary) return null;
      return readOfferCounts(scope, refresh);
    },
    startLegacyOfferOperation: async (issuer) => {
      if (bofaOffers?.isBusy()) return { ok: false, error: "another_offer_run_active" };
      legacyOfferStarting = true;
      try {
        const scope = await getCurrentHouseholdOperationScope();
        if (scope || await isLegacyHouseholdOperationMode()) {
          return await offerOperations.start(issuer, scope);
        }
        return { ok: false, error: "account_scope_unavailable" };
      } finally { legacyOfferStarting = false; }
    },
    travelSyncCoordinator,
    syncEnrolledOffers: async (issuer, message) => {
      const runId = typeof message.runId === "string" ? message.runId : null;
      const operation = runId && isOfferIssuer(issuer)
        ? await offerOperations.getRun(issuer, runId)
        : null;
      if (!operation) throw new Error("stale_offer_operation");
      if (!offerOperationScopeMatches(
        operation,
        await getCurrentHouseholdOperationScope(),
      )) {
        throw new Error("stale_offer_operation");
      }
      const context = await getStoredHouseholdContext();
      const selectedMember = context
        ? await getSelectedHouseholdMember(context)
        : null;
      if (
        context &&
        selectedMember &&
        !selectedMember.isPrimary &&
        !context.capabilities.memberOfferWrites
      ) {
        throw new Error(
          "Card-offer saving is temporarily unavailable for this household profile.",
        );
      }
      // Reuse the sync payload shape so message handlers stay aligned with backend expectations.
      const enrolledOffers = message.enrolledOffers as EnrolledOfferSyncMessage[];

      const payload: OfferSyncPayload = {
        runId: operation.runId,
        activationCardIds: issuer === "amex" ? operation.cards.map((card) => card.key) : undefined,
        scope: operation.scope,
        issuer,
        issuerCardId: String(message.cardId ?? message.accountId ?? ""),
        issuerCardName: String(message.cardName ?? ""),
        issuerCardLastDigits: (message.cardLastDigits as string) ?? null,
        offers: enrolledOffers.map((o) => ({
          ...o,
          // Group confirmed cards by the time the issuer reported completion,
          // including a partially stopped run and a later save retry.
          enrolledAt: operation.activationRecordedAt ?? new Date().toISOString(),
        })),
      };

      // The router waits for this promise so every verified card has either
      // reached NextCard or been persisted for the existing retry path before
      // the Amex run is reported complete.
      const syncResult = await syncOffersToNextCard(payload);
      if (syncResult.status === "failed") {
        throw new Error(
          syncResult.error ?? "Couldn’t save the verified offers to nextcard.",
        );
      }
      return syncResult.status;
    },
    syncDetectedOffers: async (issuer, message) => {
      const runId = typeof message.runId === "string" ? message.runId : null;
      const operation = runId && isOfferIssuer(issuer)
        ? await offerOperations.getRun(issuer, runId)
        : null;
      if (!operation) throw new Error("stale_offer_operation");
      if (!offerOperationScopeMatches(
        operation,
        await getCurrentHouseholdOperationScope(),
      )) {
        throw new Error("stale_offer_operation");
      }
      const context = await getStoredHouseholdContext();
      const selectedMember = context
        ? await getSelectedHouseholdMember(context)
        : null;
      if (
        context &&
        selectedMember &&
        !selectedMember.isPrimary &&
        !context.capabilities.memberOfferWrites
      ) {
        throw new Error(
          "Detected-offer saving is temporarily unavailable for this household profile.",
        );
      }
      type DetectedOfferMsg = Omit<DetectedOfferSyncPayload["offers"][number], "detectedAt">;
      const detectedOffers = message.detectedOffers as DetectedOfferMsg[];
      const observedIssuerOfferIds = Array.isArray(message.observedIssuerOfferIds)
        ? message.observedIssuerOfferIds.filter(
            (issuerOfferId): issuerOfferId is string => typeof issuerOfferId === "string",
          )
        : null;
      const snapshot = message.snapshotComplete === true && observedIssuerOfferIds
        ? {
            complete: true as const,
            capturedAt: typeof message.snapshotCapturedAt === "string"
              ? message.snapshotCapturedAt
              : new Date().toISOString(),
            observedIssuerOfferIds,
          }
        : undefined;

      const payload: DetectedOfferSyncPayload = {
        runId: operation.runId,
        accountCardIds: issuer === "amex" && Array.isArray(message.accountCardIds)
          && message.accountCardIds.every((id): id is string => typeof id === "string")
          ? message.accountCardIds : undefined,
        scope: operation.scope,
        issuer,
        issuerCardId: String(message.cardId ?? message.accountId ?? ""),
        issuerCardName: String(message.cardName ?? ""),
        issuerCardLastDigits: (message.cardLastDigits as string) ?? null,
        snapshot,
        offers: detectedOffers.map((o) => ({
          ...o,
          detectedAt: issuer === "amex" && typeof message.observedAt === "string"
            && Number.isFinite(Date.parse(message.observedAt))
            ? message.observedAt : new Date().toISOString(),
        })),
      };

      const reviewId = (issuer === "amex" || issuer === "chase") && typeof message.reviewId === "string" ? message.reviewId : undefined;
      if (reviewId && reviewId !== operation.reviewId) throw new Error("stale_offer_operation");
      const evidence = reviewId && snapshot ? new Map<string, OfferEvidence>() : undefined;
      const status = await syncDetectedOffersToNextCard(payload, evidence);
      if (reviewId && evidence?.size && status === "saved"
        && offerOperationScopeMatches(operation, await getCurrentHouseholdOperationScope())) {
        await offerOperations.addReviewFacts(operation.runId, reviewId, payload.issuerCardId, evidence);
      }
      return status;
    },
  }),
);

chrome.runtime.onMessageExternal.addListener(
  createExternalMessageRouter({
    nextCardOrigin: new URL(__NEXTCARD_URL__).origin,
    setAuth: (auth) => transitionAccount(async () => {
      // Invalidate old credentials and runs before accepting another account.
      await clearAuth();
      await onSignOut();
      await setAuth(auth);
    }),
    resetAuthCache,
    hydrateFromNextCard: async () => {
      await persistedStateHydrated;
      await Promise.all([hydrateFromNextCard(), refreshExtensionProfile()]);
    },
    pullOfferUrlCache: pullPrimaryOfferUrlCache,
  }),
);

chrome.alarms.create("pullOfferUrlCache", { periodInMinutes: 30 });
chrome.alarms.create("retryOfferActivationCompletions", {
  periodInMinutes: 5,
});
chrome.alarms.create("retryPendingOfferSyncs", {
  periodInMinutes: 5,
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "pullOfferUrlCache") void pullPrimaryOfferUrlCache();
  if (alarm.name === "retryPendingOfferSyncs") void retryQueuedOfferSyncs();
  if (alarm.name === "retryOfferActivationCompletions") {
    void retryPendingOfferActivationCompletions();
  }
});

async function retryQueuedOfferSyncs(): Promise<OfferSaveRetryResult> {
  const context = await getStoredHouseholdContext();
  const selectedMember = context
    ? await getSelectedHouseholdMember(context)
    : null;
  if (
    context &&
    selectedMember &&
    !selectedMember.isPrimary &&
    !context.capabilities.memberOfferWrites
  ) return { saved: 0, remaining: 0, failed: 0 };
  const result = await retryPendingOfferSyncs(
    await getCurrentHouseholdOperationScope(),
  );
  await Promise.all(result.savedRunIds.map(async (runId) => {
    await offerOperations.resolveQueuedSave(runId, {
      saveStatus: "saved",
      saveError: null,
    });
  }));
  await Promise.all(result.failedRunIds.map((runId) =>
    offerOperations.resolveQueuedSave(runId, {
      saveStatus: "failed",
      saveError:
        "This offer save no longer matches the selected household profile. Check offers again.",
    })
  ));
  return {
    saved: result.savedRunIds.length,
    remaining: result.remainingRunIds.length,
    failed: result.failedRunIds.length,
  };
}

void getAuth().then((auth) => {
  if (auth) {
    void persistedStateHydrated.then(() =>
      Promise.all([hydrateFromNextCard(), refreshExtensionProfile()])
    ).catch((error) => {
      console.warn("[NextCard SW] Startup hydrate failed:", error);
    });
    void retryQueuedOfferSyncs();
    void retryPendingOfferActivationCompletions();
    void pullPrimaryOfferUrlCache();
  }
});
