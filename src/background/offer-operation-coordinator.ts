import { extractCardSuffixDigits, extractLastFourDigits } from "../lib/card-digits";
import { readReviewOffers, type ReviewOffer } from "../lib/offer-selection";
import {
  type OfferIssuer,
  type OfferOperationCard,
} from "../lib/offer-operation";
import {
  householdOperationScopesMatch,
  type HouseholdOperationScope,
} from "../lib/household-context";
import type { OfferOperationStore } from "./offer-operation-store";
import { validSmartSelection } from "../lib/smart-offers";
import type { DiscoveryChoice } from "../lib/offer-discovery";
import type { SignInOffers } from "./sign-in-offers";

const ISSUER_CONFIG: Record<OfferIssuer, {
  url: string;
  origins: string[];
  loginOrigins?: string[];
  discoverMessage: string;
  runMessage: string | null;
  stopMessage: string | null;
}> = {
  chase: {
    url: "https://secure.chase.com/web/auth/dashboard",
    origins: [
      "https://secure.chase.com",
      "https://secure01a.chase.com",
      "https://secure03a.chase.com",
      "https://secure05a.chase.com",
      "https://secure07a.chase.com",
    ],
    discoverMessage: "CHASE_OFFERS_DISCOVER",
    runMessage: "CHASE_OFFERS_RUN",
    stopMessage: "CHASE_OFFERS_STOP",
  },
  amex: {
    url: "https://global.americanexpress.com/offers",
    origins: ["https://global.americanexpress.com", "https://www.americanexpress.com"],
    discoverMessage: "AMEX_OFFERS_DISCOVER",
    runMessage: "AMEX_OFFERS_RUN",
    stopMessage: "AMEX_OFFERS_STOP",
  },
  citi: {
    url: "https://online.citi.com/US/ag/products-offers/merchantoffers",
    origins: ["https://online.citi.com"],
    loginOrigins: ["https://citi.com", "https://www.citi.com"],
    discoverMessage: "CITI_OFFERS_DISCOVER",
    runMessage: "CITI_OFFERS_RUN",
    stopMessage: "CITI_OFFERS_STOP",
  },
  capitalone: {
    url: "https://myaccounts.capitalone.com/accountSummary",
    origins: ["https://myaccounts.capitalone.com", "https://capitaloneoffers.com"],
    discoverMessage: "CAPITALONE_OFFERS_DISCOVER",
    runMessage: null,
    stopMessage: "CAPITALONE_OFFERS_STOP",
  },
};

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeText(value: unknown, fallback: string, maxLength = 80) {
  if (typeof value !== "string") return fallback;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.slice(0, maxLength) || fallback;
}

function tabMatchesIssuer(url: string | undefined, issuer: OfferIssuer, allowLogin = false) {
  if (!url) return false;
  try {
    const origin = new URL(url).origin;
    return ISSUER_CONFIG[issuer].origins.includes(origin)
      || (allowLogin && ISSUER_CONFIG[issuer].loginOrigins?.includes(origin) === true);
  } catch {
    return false;
  }
}

function isIssuerTab(tab: chrome.tabs.Tab, issuer: OfferIssuer, allowLogin = false) {
  return tabMatchesIssuer(tab.url, issuer, allowLogin)
    && (!tab.pendingUrl || tabMatchesIssuer(tab.pendingUrl, issuer, allowLogin));
}

function sendTabMessage(tabId: number, message: Record<string, unknown>) {
  return new Promise<Record<string, unknown> | null>((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(response && typeof response === "object"
        ? response as Record<string, unknown>
        : null);
    });
  });
}

function waitForTabComplete(tabId: number, timeoutMs = 45_000) {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (updatedTabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    void chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") finish();
    }).catch(finish);
    setTimeout(finish, timeoutMs);
  });
}

function normalizeDiscoveryCards(
  issuer: OfferIssuer,
  response: Record<string, unknown>,
) {
  const counts = response.offerCounts && typeof response.offerCounts === "object"
    ? response.offerCounts as Record<string, unknown>
    : {};
  const reviewOffers = new Map<string, ReviewOffer[] | null>();
  if (response.offersByCard && typeof response.offersByCard === "object") {
    for (const [key, value] of Object.entries(response.offersByCard)) reviewOffers.set(key, readReviewOffers(value));
  }
  const sharedCounts = new Map<string, number>();
  if (issuer === "amex" && Array.isArray(response.sharedOfferPreview)) {
    for (const value of response.sharedOfferPreview) {
      if (!value || typeof value !== "object") continue;
      const preview = value as Record<string, unknown>;
      if (
        typeof preview.cardId === "string"
        && typeof preview.sharedOfferCount === "number"
        && Number.isFinite(preview.sharedOfferCount)
        && preview.sharedOfferCount >= 0
      ) {
        sharedCounts.set(preview.cardId, Math.floor(preview.sharedOfferCount));
      }
    }
  }
  if (!Array.isArray(response.cards)) return [];
  return response.cards.flatMap((value, index): OfferOperationCard[] => {
    if (!value || typeof value !== "object") return [];
    const card = value as Record<string, unknown>;
    const rawKey =
      typeof card.id === "string"
        ? card.id
        : typeof card.accountId === "string"
          ? card.accountId
          : "";
    if (!rawKey) return [];
    const count = counts[rawKey];
    const partial = Array.isArray(response.incompleteCardIds) && response.incompleteCardIds.includes(rawKey);
    return [{
      key: rawKey.slice(0, 160),
      name: safeText(card.name, `${issuer} card ${index + 1}`),
      lastDigits: typeof card.lastDigits !== "string" ? null : issuer === "amex"
        ? extractCardSuffixDigits(card.lastDigits)
        : extractLastFourDigits(card.lastDigits),
      availableCount:
        typeof count === "number" && Number.isFinite(count) && count >= 0
          ? Math.floor(count)
          : null,
      countStatus: typeof count === "number" ? (partial ? "partial" : "complete") : "unknown",
      sharedOfferCount: sharedCounts.get(rawKey) ?? null,
      offers: reviewOffers.get(rawKey) ?? null,
    }];
  });
}

export function createOfferOperationCoordinator(
  store: OfferOperationStore,
  getCurrentScope?: () => Promise<HouseholdOperationScope | null>,
  isLegacyScopeCurrent?: () => Promise<boolean>,
  hasExternalRun?: () => boolean,
  signInOffers?: SignInOffers,
) {
  const runningDiscoveries = new Set<string>();
  let startingRequests = 0;
  // Consume the exact confirmed assignments once. Losing the worker mid-plan
  // requires another review, never a retry against a different bank tab.
  let confirmed: { runId: string; reviewId: string; remaining: Map<string, string> } | undefined;

  async function operationScopeIsCurrent(
    scope: HouseholdOperationScope | null,
  ) {
    if (!getCurrentScope) return true;
    const currentScope = await getCurrentScope();
    if (scope === null && currentScope === null) {
      return await isLegacyScopeCurrent?.() === true;
    }
    if (scope === null || currentScope === null) return false;
    return householdOperationScopesMatch(scope, currentScope);
  }

  async function discover(issuer: OfferIssuer, runId: string, tabId: number, alreadyLoaded = false, choice?: DiscoveryChoice) {
    if (runningDiscoveries.has(runId)) return;
    runningDiscoveries.add(runId);
    try {
    const config = ISSUER_CONFIG[issuer];
    if (!alreadyLoaded) {
      await waitForTabComplete(tabId);
      await delay(1_500);
    }

    // All issuers need time for sign-in and MFA; discovery must not expire
    // before the user can finish the login flow.
    const maxAttempts = 100;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const snapshot = await store.getSnapshot();
      if (snapshot.active?.runId !== runId) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || !tabMatchesIssuer(tab.url, issuer, true)) {
        await store.patch(runId, {
          phase: "interrupted",
          error: "The issuer tab is no longer available.",
          ownedTabId: null,
        });
        return;
      }

      if (!tabMatchesIssuer(tab.url, issuer)) {
        await store.patch(runId, { phase: "waiting_for_login", error: null });
        await delay(3_000);
        continue;
      }

      const reviewId = issuer === "amex" || issuer === "chase" ? crypto.randomUUID() : undefined;
      await store.patch(runId, {
        reviewId,
        phase: attempt === 0 ? "checking" : "waiting_for_login",
        error: null,
      });
      const bind = issuer === "amex" || issuer === "chase"
        ? await signInOffers?.manualCheck(issuer, tabId, choice).catch(() => undefined)
        : undefined;
      const response = await sendTabMessage(tabId, {
        type: config.discoverMessage,
        runId,
        ...(reviewId ? { reviewId } : {}),
      });
      if (response?.redirectUrl && typeof response.redirectUrl === "string") {
        await chrome.tabs.update(tabId, { url: response.redirectUrl });
        await waitForTabComplete(tabId);
        await delay(1_500);
        continue;
      }
      if (response?.error === "request_failed" || response?.error === "invalid_response"
        || (issuer === "citi" && response?.error === "session_expired")) {
        const issuerName = issuer === "amex" ? "Amex"
          : issuer === "capitalone" ? "Capital One"
          : issuer === "citi" ? "Citi" : "Chase";
        const error = response.error === "session_expired"
          ? `Sign in to ${issuerName} again, then check offers.`
          : response.error === "request_failed"
            ? `${issuerName} could not return your offers. Try checking again.`
            : `${issuerName} returned an unexpected response. Try checking again.`;
        await store.patch(runId, { phase: "failed", error });
        return;
      }
      const cards = response ? normalizeDiscoveryCards(issuer, response) : [];
      if (cards.length > 0) {
        await store.patch(runId, { phase: "checking", error: null });
        if (issuer === "capitalone") {
          await store.patch(runId, {
            phase: "completed",
            cards,
            total: cards.reduce((sum, card) => sum + (card.availableCount ?? 0), 0),
            saveStatus: "saved",
            error: null,
          });
        } else {
          const ready = await store.markReady(runId, cards);
          if (ready && bind && await operationScopeIsCurrent(ready.scope)) {
            await bind(cards).catch(() => {});
          }
        }
        return;
      }
      await store.patch(runId, { phase: "waiting_for_login", error: null });
      await delay(3_000);
    }

    await store.patch(runId, {
      phase: "failed",
      error: `Couldn’t check ${issuer === "amex" ? "Amex" : issuer[0].toUpperCase() + issuer.slice(1)}. Finish signing in, then try again.`,
    });
    } finally {
      runningDiscoveries.delete(runId);
    }
  }

  async function resume() {
    const snapshot = await store.getSnapshot();
    const active = snapshot.active;
    if (
      active
      && !await operationScopeIsCurrent(active.scope)
    ) {
      await clearAccountState();
      return;
    }
    if (
      active
      && active.ownedTabId != null
      && (active.phase === "opening"
        || active.phase === "waiting_for_login"
        || active.phase === "checking")
    ) {
      void discover(active.issuer, active.runId, active.ownedTabId);
    }
  }

  async function startCheck(issuer: OfferIssuer, choice?: DiscoveryChoice) {
    if (hasExternalRun?.()) return { ok: false, error: "another_offer_run_active" };
    startingRequests++;
    try {
      const scope = await getCurrentScope?.() ?? null;
      if (!scope && getCurrentScope && !await isLegacyScopeCurrent?.()) {
        return { ok: false as const, error: "account_scope_unavailable" };
      }
      // Only reuse our own tab for the same issuer and wallet. Never borrow a
      // member's banking tab: it could be a different login, and Cancel closes ours.
      const previous = (await store.getSnapshot()).history[issuer];
      const result = await store.start(issuer, scope);
      if (!result.ok) return result;
      try {
        const sameScope = previous && ((previous.scope === null && scope === null)
          || (previous.scope !== null && scope !== null
            && householdOperationScopesMatch(previous.scope, scope)));
        const previousTab = sameScope && previous.ownedTabId != null
          ? await chrome.tabs.get(previous.ownedTabId).catch(() => null)
          : null;
        let tab = previousTab && previousTab.id != null
          && isIssuerTab(previousTab, issuer, true)
          ? await chrome.tabs.update(previousTab.id, { active: true }).catch(() => null)
          : null;
        // Only a previously checked Chase tab can skip the initial hydration
        // delay. Fresh tabs, redirects and other banks keep their login flow.
        const ready = issuer === "chase" && tab != null && tab.status === "complete"
          && !tab.discarded && !tab.pendingUrl && isIssuerTab(tab, issuer);
        if (!tab) tab = await chrome.tabs.create({
          url: ISSUER_CONFIG[issuer].url,
          active: true,
        });
        if (tab.id == null) throw new Error("Issuer tab did not open");
        await store.patch(result.state.runId, {
          phase: ready ? "checking" : "waiting_for_login",
          ownedTabId: tab.id,
        });
        void discover(issuer, result.state.runId, tab.id, ready, choice);
        return {
          ok: true as const,
          state: (await store.getSnapshot()).active ?? result.state,
        };
      } catch {
        await store.patch(result.state.runId, {
          phase: "failed",
          error: "Couldn’t open the issuer. Try again.",
        });
        return { ok: false as const, error: "open_failed" };
      }
    } finally { startingRequests--; }
  }

  async function startEnrollment(
    runId: string,
    selectedCardKeys: string[],
    total: number | null,
    options: {
      addMatchingOffersAcrossCards?: boolean;
      maxOffers?: number | null;
      selectedOfferIdsByCard?: Record<string, string[]> | null;
      smartReviewId?: string;
    } = {},
  ) {
    if (hasExternalRun?.()) return { ok: false, error: "another_offer_run_active" };
    startingRequests++;
    try {
      const snapshot = await store.getSnapshot();
      const active = snapshot.active;
      if (!active || active.runId !== runId || active.ownedTabId == null) {
        return { ok: false as const, error: "run_not_active" };
      }
      if (!await operationScopeIsCurrent(active.scope)) {
        await store.patch(runId, {
          phase: "interrupted",
          error: "The selected household profile changed. Check offers again.",
        });
        return { ok: false as const, error: "stale_offer_operation" };
      }
      const tab = await chrome.tabs.get(active.ownedTabId).catch(() => null);
      if (!tab || !isIssuerTab(tab, active.issuer)) {
        return { ok: false as const, error: "issuer_session_unavailable" };
      }
      const selectedKey = selectedCardKeys[0];
      const selectedCard = active.cards.find((card) => card.key === selectedKey);
      if (!selectedCard) return { ok: false as const, error: "invalid_card_selection" };
      if (
        active.issuer === "amex"
        && !options.smartReviewId
        && selectedCardKeys.length > 1
        && options.addMatchingOffersAcrossCards !== true
      ) {
        return { ok: false as const, error: "multi_card_enrollment_not_supported" };
      }
      const selection = options.selectedOfferIdsByCard;
      if (selection) {
        const keys = Object.keys(selection);
        const valid = keys.length === selectedCardKeys.length && keys.every((key) => selectedCardKeys.includes(key))
          && keys.every((key) => {
            const card = active.cards.find((candidate) => candidate.key === key);
            return card?.offers != null && selection[key].length > 0
              && selection[key].every((id) => card.offers?.some((offer) => offer.id === id));
          });
        const selectedCount = Object.values(selection).reduce((sum, ids) => sum + ids.length, 0);
        if (!valid || total == null || total <= 0 || total > selectedCount || options.addMatchingOffersAcrossCards) return { ok: false as const, error: "invalid_offer_selection" };
      }
      const smartReviewId = options.smartReviewId;
      let planId: string | undefined;
      if (smartReviewId !== undefined) {
        if (!smartReviewId || active.issuer !== "amex" || smartReviewId !== active.reviewId
          || active.phase !== "ready_to_add" || !selection || !validSmartSelection(active.cards, selection, total)
          || options.maxOffers != null && options.maxOffers < (total ?? 0)) {
          return { ok: false as const, error: "invalid_offer_selection" };
        }
        const checked = await sendTabMessage(active.ownedTabId, {
          type: "AMEX_OFFERS_VALIDATE_PLAN", runId, reviewId: smartReviewId, selection,
        });
        if (typeof checked?.planId !== "string" || !checked.planId
          || !await operationScopeIsCurrent(active.scope)) {
          return { ok: false as const, error: "selection_changed" };
        }
        planId = checked.planId;
      }
      let sharedPreflightId: string | null = null;
      const addMatchingOffersAcrossCards =
        active.issuer === "amex" && options.addMatchingOffersAcrossCards === true;
      if (addMatchingOffersAcrossCards) {
        const preflight = await sendTabMessage(active.ownedTabId, {
          type: "AMEX_OFFERS_SHARED_PREFLIGHT",
          cardId: selectedKey,
          locale: "en-US",
          cards: active.cards.map((card) => ({
            id: card.key,
            name: card.name,
            lastDigits: card.lastDigits,
          })),
        });
        if (
          preflight?.ok !== true
          || typeof preflight.preflightId !== "string"
          || typeof preflight.matchingOfferCount !== "number"
          || preflight.matchingOfferCount <= 0
        ) {
          return { ok: false as const, error: "no_matching_offers" };
        }
        sharedPreflightId = preflight.preflightId;
      }
      const transitioned = await store.beginEnrollment(runId, selectedCardKeys, total, smartReviewId);
      if (!transitioned.ok) return transitioned;

      if (!await operationScopeIsCurrent(active.scope)) {
        await store.patch(runId, {
          phase: "interrupted",
          error: "The selected household profile changed. Check offers again.",
        });
        return { ok: false as const, error: "stale_offer_operation" };
      }

      const config = ISSUER_CONFIG[active.issuer];
      if (!config.runMessage) return { ok: false as const, error: "enrollment_not_supported" };
      confirmed = planId && smartReviewId && selection ? {
        runId, reviewId: smartReviewId,
        remaining: new Map(Object.entries(selection).flatMap(([card, ids]) => ids.map((id): [string, string] => [id, card]))),
      } : undefined;
      const response = await sendTabMessage(active.ownedTabId, planId ? {
        type: "AMEX_OFFERS_APPLY_PLAN", runId, reviewId: smartReviewId, planId,
      } : {
        type: config.runMessage,
        runId,
        cardId: selectedKey,
        accountId: selectedKey,
        selectedCardKeys,
        selectedOfferIdsByCard: selection,
        allCardIds: active.cards.map((card) => card.key),
        expectedTotal: total,
        locale: "en-US",
        cardName: selectedCard.name,
        cardLastDigits: selectedCard.lastDigits,
        addMatchingOffersAcrossCards,
        sharedPreflightId,
        maxOffers:
          typeof options.maxOffers === "number"
            ? Math.max(0, Math.floor(options.maxOffers))
            : null,
        cards: active.cards.map((card) => ({
          id: card.key,
          name: card.name,
          lastDigits: card.lastDigits,
          locale: "en-US",
        })),
      });
      if (response?.ok !== true) {
        await store.patch(runId, {
          phase: "failed",
          error: safeText(response?.error, "Couldn’t start adding offers. Check again."),
        });
        return { ok: false as const, error: "content_script_rejected" };
      }
      return transitioned;
    } finally { startingRequests--; }
  }

  async function planIsCurrent(runId: string, reviewId: string, tabId: number) {
    const active = await store.getActiveRun("amex", runId);
    return Boolean(active && active.phase === "adding" && !active.cancelled
      && active.ownedTabId === tabId && active.reviewId === reviewId
      && await operationScopeIsCurrent(active.scope));
  }

  async function consumeAssignment(runId: string, reviewId: string, tabId: number, cardId: string, offerId: string) {
    if (!await planIsCurrent(runId, reviewId, tabId) || !confirmed || confirmed.runId !== runId
      || confirmed.reviewId !== reviewId || confirmed.remaining.get(offerId) !== cardId) return false;
    return confirmed.remaining.delete(offerId);
  }

  async function refreshCheck(runId: string) {
    if (hasExternalRun?.()) return { ok: false, error: "another_offer_run_active" };
    startingRequests++;
    try {
      const snapshot = await store.getSnapshot();
      const active = snapshot.active;
      if (
        !active
        || active.runId !== runId
        || active.phase !== "ready_to_add"
        || active.ownedTabId == null
      ) {
        return { ok: false as const, error: "run_not_refreshable" };
      }
      if (!await operationScopeIsCurrent(active.scope)) {
        return { ok: false as const, error: "stale_offer_operation" };
      }
      const tab = await chrome.tabs.get(active.ownedTabId).catch(() => null);
      if (!tab || !isIssuerTab(tab, active.issuer)) {
        return { ok: false as const, error: "issuer_session_unavailable" };
      }
      await store.patch(runId, {
        phase: "checking",
        error: null,
      });
      void discover(active.issuer, runId, active.ownedTabId,
        active.issuer === "chase" && tab.status === "complete" && !tab.discarded && !tab.pendingUrl);
      return {
        ok: true as const,
        state: (await store.getSnapshot()).active,
      };
    } finally { startingRequests--; }
  }

  async function cancel(runId?: string) {
    const snapshot = await store.getSnapshot();
    const active = snapshot.active;
    if (!active || (runId && active.runId !== runId)) return null;
    if (active.phase === "adding" && active.ownedTabId != null) {
      const stopMessage = ISSUER_CONFIG[active.issuer].stopMessage;
      if (stopMessage) {
        await store.patch(active.runId, { cancelled: true });
        await sendTabMessage(active.ownedTabId, {
          type: stopMessage,
          runId: active.runId,
        });
        return (await store.getSnapshot()).active;
      }
    }
    const tab = active.ownedTabId == null ? null : await chrome.tabs.get(active.ownedTabId).catch(() => null);
    return store.cancel(active.runId, Boolean(tab && isIssuerTab(tab, active.issuer, true)));
  }

  async function clearAccountState() {
    const active = await store.clearAccountState();
    if (!active || active.ownedTabId == null) return;
    // The user may have navigated our former issuer tab somewhere else.
    const tab = await chrome.tabs.get(active.ownedTabId).catch(() => null);
    if (!tab || !isIssuerTab(tab, active.issuer, true)) return;
    const stopMessage = ISSUER_CONFIG[active.issuer].stopMessage;
    if (active.phase === "adding" && stopMessage) {
      void sendTabMessage(active.ownedTabId, {
        type: stopMessage,
        runId: active.runId,
      }).catch(() => undefined);
    }
    void chrome.tabs.remove(active.ownedTabId).catch(() => {});
  }

  return {
    isStarting: () => startingRequests > 0,
    startCheck,
    refreshCheck,
    startEnrollment,
    planIsCurrent, consumeAssignment,
    cancel,
    clearAccountState,
    resume,
  };
}

export type OfferOperationCoordinator = ReturnType<typeof createOfferOperationCoordinator>;
