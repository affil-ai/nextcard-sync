import { scrubAnalyticsText, type AnalyticsProperties } from "../lib/analytics-events";
import type { ProviderId, SyncStatus } from "../lib/types";
import type { RuntimeState } from "./core/runtime-state";

const ACTIVE_STATUSES: ReadonlySet<SyncStatus> = new Set(["detecting_login", "waiting_for_login", "extracting"]);

/**
 * Names the analytics event for a provider sync status change, or null when the change is
 * not a milestone: a sync starts when it leaves an idle or finished status for an active
 * one, and ends as done, error or cancelled.
 */
export function providerSyncAnalyticsEvent(
  providerId: ProviderId,
  previous: SyncStatus,
  next: RuntimeState,
): { event: string; properties: AnalyticsProperties } | null {
  const event = ACTIVE_STATUSES.has(next.status) && !ACTIVE_STATUSES.has(previous) ? "provider_sync_started"
    : next.status === "done" ? "provider_sync_completed"
    : next.status === "error" ? "provider_sync_failed"
    : next.status === "cancelled" ? "provider_sync_cancelled"
    : null;
  if (!event) return null;
  return {
    event,
    properties: {
      provider: providerId,
      previous_status: previous,
      household_member_sync: Boolean(next.syncTarget),
      backend_sync_status: next.backendSyncStatus ?? null,
      error: next.error ? scrubAnalyticsText(next.error) : null,
    },
  };
}
