import type { AnalyticsProperties } from "../lib/analytics-events";
import type { OfferOperationPhase, OfferOperationState } from "../lib/offer-operation";

/**
 * Names the analytics event for an offer run's phase change, or null when the change is
 * not a milestone. A run goes opening → (waiting_for_login) → checking → ready_to_add →
 * adding → completed, and can end as failed, cancelled or interrupted.
 */
const PHASE_EVENTS: Partial<Record<OfferOperationPhase, string>> = {
  ready_to_add: "offer_check_ready",
  adding: "offer_activation_started",
  completed: "offer_operation_completed",
  failed: "offer_operation_failed",
  cancelled: "offer_operation_cancelled",
  interrupted: "offer_operation_interrupted",
};

export function offerOperationAnalyticsEvent(
  previous: OfferOperationState | null,
  next: OfferOperationState,
): { event: string; properties: AnalyticsProperties } | null {
  const event = previous === null ? "offer_check_started" : PHASE_EVENTS[next.phase];
  if (!event) return null;
  const startedAt = Date.parse(next.startedAt);
  return {
    event,
    properties: {
      issuer: next.issuer,
      previous_phase: previous?.phase ?? null,
      household_member_run: next.scope !== null,
      duration_ms: Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : null,
      card_count: next.cards.length,
      available_offer_count: next.cards.reduce((sum, card) => sum + (card.availableCount ?? 0), 0),
      selected_card_count: next.selectedCardKeys.length,
      total: next.total,
      added: next.added,
      failed: next.failed,
      unverified: next.unverified ?? 0,
      save_status: next.saveStatus,
      // Run errors are the extension's own user-facing copy, never issuer data.
      error: next.error,
    },
  };
}
