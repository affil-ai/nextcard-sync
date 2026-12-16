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
import type { HouseholdOperationScope } from "../lib/household-context";

type OperationPatch = Partial<Omit<OfferOperationState, "runId" | "issuer" | "startedAt">>;
const UNATTACHED_OPENING_TTL_MS = 30_000;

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
    hydrationPromise ??= chrome.storage.local.get(OFFER_OPERATION_STORAGE_KEY).then((stored) => {
      snapshot = normalizeOfferOperationSnapshot(stored[OFFER_OPERATION_STORAGE_KEY]);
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

  async function patch(runId: string, changes: OperationPatch) {
    await hydrate();
    const patchesActiveRun = snapshot.active?.runId === runId;
    const current =
      patchesActiveRun
        ? snapshot.active
        : Object.values(snapshot.history).find((state) => state?.runId === runId) ?? null;
    if (!current) return null;

    const next = applyOfferOperationPatch(current, changes);
    if (!next) return null;
    snapshot = {
      active: patchesActiveRun
        ? isOfferOperationActive(next.phase) ? next : null
        : snapshot.active,
      history: { ...snapshot.history, [next.issuer]: next },
    };
    await persist();
    if (next.phase !== current.phase) options.onPhaseChange?.(current, next);
    return next;
  }

  async function markReady(
    runId: string,
    cards: OfferOperationCard[],
  ) {
    await hydrate();
    const current = snapshot.active?.runId === runId
      ? snapshot.active
      : null;
    const preserveRecentCompletion =
      current?.phase === "checking"
      && current.added > 0
      && current.saveStatus !== "not_started";
    return patch(runId, {
      phase: "ready_to_add",
      cards,
      checkedAt: new Date().toISOString(),
      error: null,
      total: null,
      added: preserveRecentCompletion ? current.added : 0,
      failed: preserveRecentCompletion ? current.failed : 0,
      remaining: null,
      saveStatus: current?.saveStatus ?? "not_started",
      saveError: current?.saveError ?? null,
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
  ) {
    await reconcile();
    const active = snapshot.active;
    if (!active || active.runId !== runId) {
      return { ok: false as const, error: "run_not_active" };
    }
    if (!isOfferResultFresh(active)) {
      return { ok: false as const, error: "results_stale" };
    }
    const availableKeys = new Set(active.cards.map((card) => card.key));
    if (
      selectedCardKeys.length === 0
      || selectedCardKeys.some((key) => !availableKeys.has(key))
    ) {
      return { ok: false as const, error: "invalid_card_selection" };
    }
    const state = await patch(runId, {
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

  async function continueAfterEnrollmentCompletion(runId: string) {
    await hydrate();
    const completed = Object.values(snapshot.history).find(
      (state) => state?.runId === runId,
    ) ?? null;
    if (
      !completed
      || completed.phase !== "completed"
      || completed.added === 0
      // A queued save retries in the background, so it must not strand the card picker.
      || (completed.saveStatus !== "saved" && completed.saveStatus !== "queued_for_retry")
      || (completed.unverified ?? 0) > 0
      || completed.cards.length === 0
      || completed.selectedCardKeys.length === 0
    ) {
      return null;
    }
    if (snapshot.active && snapshot.active.runId !== runId) return null;

    // Re-read availability after any activation. Old offer IDs must never stay actionable.
    const cards = completed.cards.map((card): OfferOperationCard => ({
      ...card, availableCount: null, countStatus: "unknown", sharedOfferCount: null, offers: null,
    }));
    const now = new Date().toISOString();
    const next: OfferOperationState = {
      ...createOfferOperation(
        completed.issuer,
        crypto.randomUUID(),
        now,
        completed.scope,
      ),
      phase: "checking",
      ownedTabId: completed.ownedTabId,
      checkedAt: completed.checkedAt ?? now,
      cards,
      selectedCardKeys: completed.selectedCardKeys,
      added: completed.added,
      failed: completed.failed,
      saveStatus: completed.saveStatus,
      saveError: completed.saveError,
      pendingSaveRunId: completed.saveStatus === "queued_for_retry" ? runId : null,
    };
    snapshot = {
      active: next,
      history: { ...snapshot.history, [completed.issuer]: next },
    };
    await persist();
    return next;
  }

  // Records a background save retry on its activation run, or on the refreshed check that replaced it.
  async function resolveQueuedSave(runId: string, changes: Pick<OperationPatch, "saveStatus" | "saveError">) {
    const direct = await patch(runId, changes);
    if (direct) return direct;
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
    await hydrate();
    const ownedTabId = snapshot.active?.ownedTabId ?? null;
    snapshot = { active: null, history: {} };
    hydrated = true;
    await chrome.storage.local.remove(OFFER_OPERATION_STORAGE_KEY);
    if (ownedTabId != null) {
      void chrome.tabs.remove(ownedTabId).catch(() => {});
    }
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
    continueAfterEnrollmentCompletion,
    resolveQueuedSave,
    markReady,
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
