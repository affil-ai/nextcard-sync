import {
  OFFER_OPERATION_STORAGE_KEY,
  applyOfferOperationPatch,
  createOfferOperation,
  isOfferOperationActive,
  isOfferOperationHistoryFresh,
  isOfferResultFresh,
  normalizeOfferOperationSnapshot,
  type OfferIssuer,
  type OfferOperationCard,
  type OfferOperationSnapshot,
  type OfferOperationState,
} from "../lib/offer-operation";
import type { OfferEvidence } from "../lib/offer-selection";
import type { HouseholdOperationScope } from "../lib/household-context";

type OperationPatch = Partial<Omit<OfferOperationState, "runId" | "issuer" | "startedAt">>;
const UNATTACHED_OPENING_TTL_MS = 30_000;
const tabStorageKey = (issuer: OfferIssuer) => `nextcard_issuer_tab_${issuer}`;

export function createOfferOperationStore(options: {
  /** Called after each persisted phase change; `previous` is null for a new run. */
  onPhaseChange?: (previous: OfferOperationState | null, next: OfferOperationState) => void;
} = {}) {
  let snapshot: OfferOperationSnapshot = { active: null, history: {} };
  let hydrated = false;
  let hydrationPromise: Promise<OfferOperationSnapshot> | null = null;
  let startQueue = Promise.resolve();

  async function persist() {
    snapshot = normalizeOfferOperationSnapshot(snapshot);
    await chrome.storage.local.set({ [OFFER_OPERATION_STORAGE_KEY]: snapshot });
  }

  async function hydrate() {
    if (hydrated) return snapshot;
    hydrationPromise ??= chrome.storage.local.get(OFFER_OPERATION_STORAGE_KEY).then(async (stored) => {
      snapshot = normalizeOfferOperationSnapshot(stored[OFFER_OPERATION_STORAGE_KEY]);
      // Chrome tab IDs are unique only in a single browser session. A sleeping
      // service worker can resume its tabs, but a browser restart cannot.
      const runs = [snapshot.active, ...Object.values(snapshot.history)];
      const keys = runs.flatMap((run) => run?.ownedTabId != null ? [tabStorageKey(run.issuer)] : []);
      if (keys.length) {
        const session = await chrome.storage.session?.get(keys).catch(() => null);
        for (const run of runs) {
          if (run && session?.[tabStorageKey(run.issuer)] !== run.ownedTabId) run.ownedTabId = null;
        }
      }
      hydrated = true;
      return snapshot;
    });
    return hydrationPromise;
  }

  async function reconcile() {
    await hydrate();
    const retainedHistory: OfferOperationSnapshot["history"] = {};
    let historyChanged = false;
    for (const issuer of ["chase", "amex", "citi", "capitalone"] as const) {
      const state = snapshot.history[issuer];
      if (!state) continue;
      if (!isOfferOperationHistoryFresh(state)) {
        historyChanged = true;
        continue;
      }
      retainedHistory[issuer] = state;
    }
    if (historyChanged) {
      snapshot = { ...snapshot, history: retainedHistory };
      await persist();
    }

    const active = snapshot.active;
    if (!active || !isOfferOperationActive(active.phase)) return snapshot;
    if (active.phase === "ready_to_add" && !isOfferResultFresh(active)) {
      snapshot = { ...snapshot, active: null };
      await persist();
      return snapshot;
    }
    // Reaching the progress total is not completion: the issuer's COMPLETE
    // message still carries the verified offers that must be saved. Polling
    // here must not retire the run before that message can be accepted.

    if (active.ownedTabId == null) {
      const openingStartedAt = new Date(active.startedAt).getTime();
      const openingExpired = active.phase === "opening"
        && (
          !Number.isFinite(openingStartedAt)
          || Date.now() - openingStartedAt >= UNATTACHED_OPENING_TTL_MS
        );
      if (active.phase !== "opening" || openingExpired) {
        await patch(active.runId, {
          phase: "interrupted",
          error: "The issuer tab is no longer available.",
        });
      }
      return snapshot;
    }

    const tab = await chrome.tabs.get(active.ownedTabId).catch(() => null);
    if (!tab) {
      await patch(active.runId, {
        phase: "interrupted",
        ownedTabId: null,
        error: "The issuer tab was closed.",
      });
    }
    return snapshot;
  }

  async function start(
    issuer: OfferIssuer,
    scope: HouseholdOperationScope | null = null,
  ) {
    let resolveResult!: (value:
      | { ok: false; busy: OfferIssuer; state: OfferOperationState }
      | { ok: true; state: OfferOperationState }
    ) => void;
    let rejectResult!: (reason?: unknown) => void;
    const result = new Promise<
      | { ok: false; busy: OfferIssuer; state: OfferOperationState }
      | { ok: true; state: OfferOperationState }
    >((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    startQueue = startQueue
      .catch(() => {})
      .then(async () => {
        try {
          await reconcile();
          if (snapshot.active?.phase === "ready_to_add") await finishReview(snapshot.active.runId);
          const active = snapshot.active;
          if (active && isOfferOperationActive(active.phase)) {
            resolveResult({ ok: false, busy: active.issuer, state: active });
            return;
          }
          const state = createOfferOperation(
            issuer,
            crypto.randomUUID(),
            new Date().toISOString(),
            scope,
          );
          snapshot = {
            active: state,
            history: { ...snapshot.history, [issuer]: state },
          };
          await persist();
          options.onPhaseChange?.(null, state);
          resolveResult({ ok: true, state });
        } catch (error) {
          rejectResult(error);
        }
      });
    return result;
  }

  async function patch(
    runId: string,
    update: OperationPatch | ((current: OfferOperationState) => OperationPatch | null),
  ) {
    await hydrate();
    const patchesActiveRun = snapshot.active?.runId === runId;
    const current =
      patchesActiveRun
        ? snapshot.active
        : Object.values(snapshot.history).find((state) => state?.runId === runId) ?? null;
    if (!current) return null;

    const changes = typeof update === "function" ? update(current) : update;
    if (!changes) return null;
    const next = applyOfferOperationPatch(current, changes);
    if (!next) return null;
    snapshot = {
      active: patchesActiveRun
        ? isOfferOperationActive(next.phase) ? next : null
        : snapshot.active,
      history: { ...snapshot.history, [next.issuer]: next },
    };
    if (patchesActiveRun && changes.ownedTabId != null && changes.ownedTabId !== current.ownedTabId) {
      await chrome.storage.session?.set({ [tabStorageKey(next.issuer)]: changes.ownedTabId }).catch(() => {});
    }
    await persist();
    if (next.phase !== current.phase) options.onPhaseChange?.(current, next);
    return next;
  }

  // The wallet save can beat the issuer's response. Buffer only this check's
  // facts, then merge under the store's atomic patch so late terms survive.
  const earlyFacts = new Map<string, ReadonlyMap<string, OfferEvidence>>();
  let earlyReviewId: string | undefined;

  function withFacts(card: OfferOperationCard, facts?: ReadonlyMap<string, OfferEvidence>) {
    if (!facts?.size || !card.offers) return card;
    return { ...card, offers: card.offers.map(offer => {
      const evidence = facts.get(offer.id);
      return evidence ? { ...offer, evidence } : offer;
    }) };
  }

  async function addReviewFacts(runId: string, reviewId: string, cardId: string, facts: ReadonlyMap<string, OfferEvidence>) {
    if (!facts.size) return;
    await patch(runId, current => {
      if ((current.issuer !== "amex" && current.issuer !== "chase") || current.reviewId !== reviewId || snapshot.active?.runId !== runId) return null;
      if (current.phase === "checking" || current.phase === "waiting_for_login") {
        if (earlyReviewId !== reviewId) earlyFacts.clear();
        earlyReviewId = reviewId;
        earlyFacts.set(cardId, facts);
        return null;
      }
      if (current.phase !== "ready_to_add") return null;
      return { cards: current.cards.map(card => card.key === cardId ? withFacts(card, facts) : card) };
    });
  }

  async function markReady(
    runId: string,
    cards: OfferOperationCard[],
  ) {
    await hydrate();
    return patch(runId, current => {
      if (snapshot.active?.runId !== runId) return null;
      const enriched = earlyReviewId && earlyReviewId === current.reviewId
        ? cards.map(card => withFacts(card, earlyFacts.get(card.key))) : cards;
      earlyFacts.clear();
      earlyReviewId = undefined;
      return {
        phase: "ready_to_add",
        cards: enriched,
        checkedAt: new Date().toISOString(),
        error: null,
        total: null,
        added: 0,
        failed: 0,
        remaining: null,
        saveStatus: current.saveStatus,
        saveError: current.saveError,
      };
    });
  }

  async function patchActiveIssuer(issuer: OfferIssuer, changes: OperationPatch) {
    await hydrate();
    if (!snapshot.active || snapshot.active.issuer !== issuer) return null;
    return patch(snapshot.active.runId, changes);
  }

  async function patchActiveRun(
    issuer: OfferIssuer,
    runId: string,
    changes: OperationPatch,
  ) {
    await hydrate();
    if (
      !snapshot.active
      || snapshot.active.issuer !== issuer
      || snapshot.active.runId !== runId
    ) {
      return null;
    }
    return patch(runId, changes);
  }

  async function getActiveRun(issuer: OfferIssuer, runId: string) {
    await hydrate();
    return snapshot.active?.issuer === issuer && snapshot.active.runId === runId
      ? snapshot.active
      : null;
  }

  async function getRun(issuer: OfferIssuer, runId: string) {
    await hydrate();
    if (snapshot.active?.issuer === issuer && snapshot.active.runId === runId) {
      return snapshot.active;
    }
    const historical = snapshot.history[issuer];
    return historical?.runId === runId ? historical : null;
  }

  async function beginEnrollment(
    runId: string,
    selectedCardKeys: string[],
    total: number | null,
    reviewId?: string,
  ) {
    await reconcile();
    const active = snapshot.active;
    if (!active || active.runId !== runId) {
      return { ok: false as const, error: "run_not_active" };
    }
    if (!isOfferResultFresh(active) || (reviewId !== undefined && active.reviewId !== reviewId)) {
      return { ok: false as const, error: "results_stale" };
    }
    const availableKeys = new Set(active.cards.map((card) => card.key));
    if (
      selectedCardKeys.length === 0
      || selectedCardKeys.some((key) => !availableKeys.has(key))
    ) {
      return { ok: false as const, error: "invalid_card_selection" };
    }
    const state = await patch(runId, current => current.phase !== "ready_to_add"
      || current.reviewId !== active.reviewId || snapshot.active?.runId !== runId ? null : {
      phase: "adding",
      selectedCardKeys,
      total,
      added: 0,
      failed: 0,
      unverified: 0,
      processed: 0,
      verifying: false,
      remaining: total,
      cancelled: false,
      error: null,
      saveStatus: "not_started",
      saveError: null,
      pendingSaveRunId: null,
    });
    return state
      ? { ok: true as const, state }
      : { ok: false as const, error: "invalid_transition" };
  }

  async function resolveQueuedSave(runId: string, changes: Pick<OperationPatch, "saveStatus" | "saveError">) {
    // A delayed discovery retry can outlive the review. It must never
    // settle an in-flight activation or turn a verified save into a failure.
    const direct = await patch(runId, (current) =>
      current.saveStatus === "queued_for_retry" ? changes : null);
    if (direct) return direct;
    // An earlier extension build could start a new check while a save
    // was pending. Finish those persisted retries without starting a check.
    const carrier = Object.values(snapshot.history).find(
      (state) => state?.pendingSaveRunId === runId && state.saveStatus === "queued_for_retry",
    );
    if (!carrier) return null;
    return patch(carrier.runId, { ...changes, pendingSaveRunId: null });
  }

  async function cancel(runId?: string, closeTab = true) {
    await hydrate();
    const active = snapshot.active;
    if (!active || (runId && active.runId !== runId)) return null;
    const state = await patch(active.runId, {
      phase: "cancelled",
      cancelled: true,
      remaining:
        active.total == null
          ? null
          : Math.max(0, active.total - active.added - active.failed),
    });
    if (closeTab && active.ownedTabId != null) {
      await chrome.tabs.remove(active.ownedTabId).catch(() => {});
    }
    return state;
  }

  async function finishReview(runId: string) {
    await hydrate();
    if (snapshot.active?.runId !== runId || snapshot.active.phase !== "ready_to_add") return false;
    snapshot = { ...snapshot, active: null };
    await persist();
    return true;
  }

  async function clearAccountState() {
    earlyFacts.clear();
    earlyReviewId = undefined;
    await hydrate();
    const active = snapshot.active;
    snapshot = { active: null, history: {} };
    hydrated = true;
    await chrome.storage.local.remove(OFFER_OPERATION_STORAGE_KEY);
    return active;
  }

  return {
    hydrate,
    reconcile,
    start,
    patch,
    patchActiveIssuer,
    patchActiveRun,
    getActiveRun,
    getRun,
    beginEnrollment,
    resolveQueuedSave,
    markReady,
    addReviewFacts,
    cancel,
    finishReview,
    clearAccountState,
    async getSnapshot() {
      await reconcile();
      return snapshot;
    },
  };
}

export type OfferOperationStore = ReturnType<typeof createOfferOperationStore>;
