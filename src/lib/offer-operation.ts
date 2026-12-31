import type { BofaPortalState } from "../providers/bofa-offers";
import { readReviewOffers, type ReviewOffer } from "./offer-selection";
import {
  householdOperationScopesMatch,
  type HouseholdOperationScope,
} from "./household-context";

export type OfferIssuer = "chase" | "amex" | "citi" | "capitalone";

export type OfferOperationPhase =
  | "opening"
  | "waiting_for_login"
  | "checking"
  | "ready_to_add"
  | "adding"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "failed";

export type OfferCountStatus = "unknown" | "partial" | "complete";

export type OfferSaveStatus =
  | "not_started"
  | "saving"
  | "saved"
  | "queued_for_retry"
  | "failed";

export interface OfferOperationCard {
  key: string;
  name: string;
  lastDigits: string | null;
  availableCount: number | null;
  countStatus: OfferCountStatus;
  sharedOfferCount?: number | null;
  offers?: ReviewOffer[] | null;
}

export interface OfferOperationState {
  runId: string;
  issuer: OfferIssuer;
  scope: HouseholdOperationScope | null;
  phase: OfferOperationPhase;
  ownedTabId: number | null;
  startedAt: string;
  updatedAt: string;
  checkedAt: string | null;
  // A refresh keeps the run ID, but must invalidate prior assignments and late saves.
  reviewId?: string;
  cards: OfferOperationCard[];
  selectedCardKeys: string[];
  total: number | null;
  added: number;
  activatedMerchant?: string | null;
  activationRecordedAt?: string;
  failed: number;
  unverified?: number;
  processed?: number;
  verifying?: boolean;
  remaining: number | null;
  cancelled: boolean;
  error: string | null;
  saveStatus: OfferSaveStatus;
  saveError: string | null;
  // Set when a refreshed check carries forward a queued save from the activation run that preceded it.
  pendingSaveRunId?: string | null;
}

export interface OfferOperationSnapshot {
  active: OfferOperationState | null;
  history: Partial<Record<OfferIssuer, OfferOperationState>>;
}

export interface OfferActivationLink {
  issuer: OfferIssuer | "bankofamerica";
  instants: number[];
}

export function hasSavedActivations(state: OfferOperationState | BofaPortalState) {
  return (state.phase === "completed" || state.phase === "cancelled") &&
    state.added > 0 && state.saveStatus === "saved";
}

export function savedOfferActivation(state: OfferOperationState) {
  if (!hasSavedActivations(state) || !state.activationRecordedAt) return;
  return { issuer: state.issuer, instants: [Date.parse(state.activationRecordedAt)] };
}

export function offersDashboardUrl(memberId?: string | null, merchant?: string | null, activation?: OfferActivationLink) {
  const url = new URL("/dashboard/offers", __NEXTCARD_URL__);
  url.searchParams.set("sort", JSON.stringify([{ id: "recent", desc: true }]));
  if (memberId) {
    url.searchParams.set("member", memberId);
    url.searchParams.set("assignedTo", memberId);
  }
  if (merchant) url.searchParams.set("q", merchant);
  if (activation) {
    // The dashboard displays 100 groups per page. Bound the portal link to
    // the most recent confirmed records. Other issuers have one batch time.
    const times = [...new Set(activation.instants)].filter((time) => /^\d{13}$/.test(String(time))).slice(-100);
    if (times.length) url.searchParams.set("activation", [activation.issuer, ...times].join("."));
  }
  return url.toString();
}

export const OFFER_OPERATION_STORAGE_KEY = "nextcard_offer_operation_snapshot_v1";
export const OFFER_RESULT_FRESHNESS_MS = 15 * 60 * 1000;
export const OFFER_TERMINAL_HISTORY_FRESHNESS_MS = 60 * 60 * 1000;

const ALLOWED_PHASE_TRANSITIONS: Record<OfferOperationPhase, OfferOperationPhase[]> = {
  opening: ["waiting_for_login", "checking", "cancelled", "interrupted", "failed"],
  waiting_for_login: ["checking", "cancelled", "interrupted", "failed"],
  checking: ["waiting_for_login", "ready_to_add", "completed", "cancelled", "interrupted", "failed"],
  ready_to_add: ["checking", "adding", "cancelled", "interrupted", "failed"],
  adding: ["completed", "cancelled", "interrupted", "failed"],
  completed: [],
  cancelled: [],
  interrupted: [],
  failed: [],
};

export function isOfferIssuer(value: unknown): value is OfferIssuer {
  return value === "chase" || value === "amex" || value === "citi" || value === "capitalone";
}

export function isOfferOperationActive(phase: OfferOperationPhase) {
  return (
    phase === "opening"
    || phase === "waiting_for_login"
    || phase === "checking"
    || phase === "ready_to_add"
    || phase === "adding"
  );
}

export function isOfferOperationHistoryFresh(
  state: OfferOperationState,
  now = Date.now(),
) {
  if (
    state.phase !== "completed"
    && state.phase !== "cancelled"
    && state.phase !== "interrupted"
    && state.phase !== "failed"
  ) {
    return true;
  }
  const updatedAt = new Date(state.updatedAt).getTime();
  return (
    Number.isFinite(updatedAt)
    && now - updatedAt <= OFFER_TERMINAL_HISTORY_FRESHNESS_MS
  );
}

export function isOfferResultFresh(
  state: OfferOperationState,
  now = Date.now(),
) {
  if (state.phase !== "ready_to_add" || !state.checkedAt) return false;
  const checkedAt = new Date(state.checkedAt).getTime();
  return Number.isFinite(checkedAt) && now - checkedAt <= OFFER_RESULT_FRESHNESS_MS;
}

export function createOfferOperation(
  issuer: OfferIssuer,
  runId: string,
  now = new Date().toISOString(),
  scope: HouseholdOperationScope | null = null,
): OfferOperationState {
  return {
    runId,
    issuer,
    scope,
    phase: "opening",
    ownedTabId: null,
    startedAt: now,
    updatedAt: now,
    checkedAt: null,
    cards: [],
    selectedCardKeys: [],
    total: null,
    added: 0,
    failed: 0,
    remaining: null,
    cancelled: false,
    error: null,
    saveStatus: "not_started",
    saveError: null,
  };
}

function normalizeScope(value: unknown): HouseholdOperationScope | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.accountScopeId !== "string"
    || typeof value.memberId !== "string"
    || typeof value.memberDisplayName !== "string"
    || typeof value.memberLifecycleVersion !== "number"
    || typeof value.contextRevision !== "string"
  ) {
    return null;
  }
  return {
    accountScopeId: value.accountScopeId,
    memberId: value.memberId,
    memberDisplayName: value.memberDisplayName,
    memberLifecycleVersion: value.memberLifecycleVersion,
    contextRevision: value.contextRevision,
  };
}

export function offerOperationScopeMatches(
  state: OfferOperationState,
  scope: HouseholdOperationScope | null,
) {
  if (!state.scope || !scope) return state.scope === scope;
  return householdOperationScopesMatch(state.scope, scope);
}

export function canTransitionOfferOperation(
  from: OfferOperationPhase,
  to: OfferOperationPhase,
) {
  return from === to || ALLOWED_PHASE_TRANSITIONS[from].includes(to);
}

export function applyOfferOperationPatch(
  current: OfferOperationState,
  changes: Partial<Omit<OfferOperationState, "runId" | "issuer" | "startedAt">>,
  now = new Date().toISOString(),
) {
  if (
    changes.phase
    && !canTransitionOfferOperation(current.phase, changes.phase)
  ) {
    return null;
  }

  return {
    ...current,
    ...changes,
    checkedAt:
      changes.phase === "ready_to_add"
        ? now
        : "checkedAt" in changes
          ? changes.checkedAt ?? null
          : current.checkedAt,
    updatedAt: now,
  } satisfies OfferOperationState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeCard(value: unknown): OfferOperationCard | null {
  if (!isRecord(value) || typeof value.key !== "string" || typeof value.name !== "string") {
    return null;
  }
  const countStatus: OfferCountStatus =
    value.countStatus === "complete" || value.countStatus === "partial"
      ? value.countStatus
      : "unknown";
  return {
    key: value.key.slice(0, 160),
    name: value.name.replace(/\s+/g, " ").trim().slice(0, 80) || "Card",
    lastDigits:
      typeof value.lastDigits === "string" && /^\d{4,5}$/.test(value.lastDigits)
        ? value.lastDigits
        : null,
    availableCount:
      typeof value.availableCount === "number" && value.availableCount >= 0
        ? value.availableCount
        : null,
    countStatus,
    offers: readReviewOffers(value.offers, true),
    sharedOfferCount:
      typeof value.sharedOfferCount === "number" && value.sharedOfferCount >= 0
        ? Math.floor(value.sharedOfferCount)
        : null,
  };
}

export function normalizeOfferOperation(value: unknown): OfferOperationState | null {
  if (
    !isRecord(value)
    || typeof value.runId !== "string"
    || !isOfferIssuer(value.issuer)
    || typeof value.startedAt !== "string"
    || typeof value.updatedAt !== "string"
  ) {
    return null;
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
  const phase = validPhases.includes(value.phase as OfferOperationPhase)
    ? value.phase as OfferOperationPhase
    : "interrupted";
  const validSaveStatuses: OfferSaveStatus[] = [
    "not_started",
    "saving",
    "saved",
    "queued_for_retry",
    "failed",
  ];

  return {
    runId: value.runId.slice(0, 100),
    issuer: value.issuer,
    scope: normalizeScope(value.scope),
    phase,
    ownedTabId:
      typeof value.ownedTabId === "number" && Number.isInteger(value.ownedTabId)
        ? value.ownedTabId
        : null,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(typeof value.reviewId === "string" ? { reviewId: value.reviewId } : {}),
    checkedAt: typeof value.checkedAt === "string" ? value.checkedAt : null,
    cards: Array.isArray(value.cards)
      ? value.cards.map(normalizeCard).filter((card): card is OfferOperationCard => Boolean(card))
      : [],
    selectedCardKeys: Array.isArray(value.selectedCardKeys)
      ? value.selectedCardKeys
          .filter((key): key is string => typeof key === "string")
          .slice(0, 20)
          .map((key) => key.slice(0, 160))
      : [],
    total: typeof value.total === "number" && value.total >= 0 ? value.total : null,
    added: typeof value.added === "number" && value.added >= 0 ? value.added : 0,
    activationRecordedAt: typeof value.activationRecordedAt === "string" && Number.isFinite(Date.parse(value.activationRecordedAt))
      ? value.activationRecordedAt : undefined,
    activatedMerchant: value.added === 1 && typeof value.activatedMerchant === "string"
      ? value.activatedMerchant.trim().slice(0, 160) : null,
    unverified: typeof value.unverified === "number" && value.unverified >= 0 ? value.unverified : 0,
    processed: typeof value.processed === "number" && Number.isFinite(value.processed) && value.processed >= 0 ? Math.floor(value.processed) : 0,
    verifying: value.verifying === true,
    failed: typeof value.failed === "number" && value.failed >= 0 ? value.failed : 0,
    remaining:
      typeof value.remaining === "number" && value.remaining >= 0 ? value.remaining : null,
    cancelled: value.cancelled === true,
    error: typeof value.error === "string" ? value.error.slice(0, 240) : null,
    saveStatus: validSaveStatuses.includes(value.saveStatus as OfferSaveStatus)
      ? value.saveStatus as OfferSaveStatus
      : "not_started",
    saveError:
      typeof value.saveError === "string" ? value.saveError.slice(0, 240) : null,
    pendingSaveRunId:
      typeof value.pendingSaveRunId === "string" ? value.pendingSaveRunId.slice(0, 100) : null,
  };
}

export function normalizeOfferOperationSnapshot(value: unknown): OfferOperationSnapshot {
  if (!isRecord(value)) return { active: null, history: {} };

  const history: Partial<Record<OfferIssuer, OfferOperationState>> = {};
  if (isRecord(value.history)) {
    for (const issuer of ["chase", "amex", "citi", "capitalone"] as OfferIssuer[]) {
      const state = normalizeOfferOperation(value.history[issuer]);
      if (state) history[issuer] = state;
    }
  }

  const active = normalizeOfferOperation(value.active);
  return {
    active: active && isOfferOperationActive(active.phase) ? active : null,
    history,
  };
}

export function getOfferOperationStatusText(
  state: OfferOperationState,
  now = Date.now(),
) {
  const issuerName = {
    chase: "Chase",
    amex: "Amex",
    citi: "Citi",
    capitalone: "Capital One",
  }[state.issuer];

  switch (state.phase) {
    case "opening":
      return `Opening ${issuerName}…`;
    case "waiting_for_login":
      return `Finish signing in to ${issuerName}`;
    case "checking":
      return `Checking ${issuerName}…`;
    case "ready_to_add": {
      const completeCards = state.cards.filter((card) => card.countStatus === "complete");
      if (!isOfferResultFresh(state, now)) {
        return completeCards.some((card) => (card.availableCount ?? 0) > 0)
          ? "Previous results are ready to refresh"
          : "No offers at the last check";
      }
      if (completeCards.length === 1) {
        const count = completeCards[0].availableCount ?? 0;
        return count === 0 ? "No new offers found" : `${count} offers found`;
      }
      if (completeCards.length === 0) return "Offer check needs attention";
      return completeCards.some((card) => (card.availableCount ?? 0) > 0)
        ? `Offers found on ${completeCards.length} cards`
        : `No new offers on ${completeCards.length} cards`;
    }
    case "adding":
      if (state.issuer === "amex") return getAmexOfferProgressText(state);
      if (state.issuer === "chase") return getChaseOfferProgressText(state.processed ?? 0, state.total, state.verifying === true);
      return state.total == null
        ? `Adding ${issuerName} offers…`
        : `Adding offers — ${state.added} of ${state.total}`;
    case "completed":
      if ((state.unverified ?? 0) > 0) return `${state.added} activated · ${state.unverified} unverified, check again`;
      if (state.added === 0 && state.failed > 0) return `${state.failed} offers couldn’t be activated. Check again to retry.`;
      if (state.added > 0 && state.failed > 0) {
        return `${state.added} added · ${state.failed} couldn’t be added`;
      }
      return state.added > 0
        ? `${state.added} ${state.added === 1 ? "offer" : "offers"} added`
        : "No new offers found";
    case "cancelled":
      return state.added > 0
        ? `Stopped · ${state.added} added${state.remaining != null ? `, ${state.remaining} not attempted` : ""}`
        : "Check cancelled";
    case "interrupted":
      return "Check interrupted — try again";
    case "failed":
      return state.error ?? `Couldn’t check ${issuerName}`;
  }
}

export function getOfferSaveStatusText(
  state: OfferOperationState,
) {
  switch (state.saveStatus) {
    case "saving":
      return "saving to nextcard";
    case "queued_for_retry":
      return state.added > 0
        ? "activated at issuer; save to nextcard pending, retry saving"
        : "save to nextcard pending, retry saving";
    case "saved":
      return "saved to nextcard";
    case "failed": {
      return state.saveError ?? "couldn’t save to nextcard";
    }
    case "not_started":
      return "";
  }
}

// Submitted requests are progress, not confirmed activations.
export function getChaseOfferProgressText(processed: number, total: number | null, verifying: boolean) {
  if (verifying) return "Verifying activations…";
  return total == null ? "Preparing offers…" : `Processing ${processed} of ${total}`;
}


export function getAmexOfferProgressText(
  state: Pick<
    OfferOperationState,
    "added" | "failed" | "unverified" | "processed" | "total" | "verifying"
  >,
) {
  const processed = Math.max(
    state.processed ?? 0,
    state.added + state.failed + (state.unverified ?? 0),
  );
  const progress = state.verifying
    ? state.total == null
      ? "Verifying Amex offers…"
      : `Verifying · ${processed} of ${state.total} processed`
    : state.total == null
      ? `Processing ${processed} offers`
      : `Processing ${processed} of ${state.total}`;
  const outcomes = [
    state.added > 0 ? `${state.added} activated` : null,
    state.failed > 0 ? `${state.failed} failed` : null,
    (state.unverified ?? 0) > 0 ? `${state.unverified} unverified` : null,
  ].filter(Boolean);
  return [progress, ...outcomes].join(" · ");
}
