import type { ProviderId, ProviderSyncState, TravelSyncState } from "./types";
import { orderedProviderIds } from "../providers/provider-groups";

export const FRONTIER_PROFILE_UNAVAILABLE = "Frontier signed you in, but your miles didn’t load.";

export function idleTravelSync(): TravelSyncState {
  return {
    status: "idle",
    providerIds: [],
    currentProviderId: null,
    processedCount: 0,
    failedCount: 0,
    startedAt: null,
    updatedAt: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function knownProvider(value: unknown): value is ProviderId {
  return orderedProviderIds.some((id) => id === value);
}

function count(value: unknown, limit: number) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(limit, Math.floor(value)))
    : 0;
}

/** The service worker and sidebar may both read a batch saved by an older build. */
export function normalizeTravelSyncState(value: unknown, isProviderId = knownProvider): TravelSyncState {
  if (!isRecord(value) || !Array.isArray(value.providerIds)) return idleTravelSync();
  const providerIds = value.providerIds.filter(isProviderId);
  const status = value.status;
  if (!providerIds.length || (status !== "running" && status !== "complete" && status !== "cancelled")) {
    return idleTravelSync();
  }
  const processedCount = count(value.processedCount, providerIds.length);
  const outcomes: NonNullable<TravelSyncState["outcomes"]> = {};
  if (isRecord(value.outcomes)) {
    for (const provider of providerIds.slice(0, processedCount)) {
      const outcome = value.outcomes[provider];
      if (outcome === "synced" || outcome === "skipped" || outcome === "failed") outcomes[provider] = outcome;
    }
  }
  return {
    status,
    outcomes,
    providerIds,
    currentProviderId: status === "running" ? providerIds[processedCount] ?? null : null,
    processedCount,
    failedCount: count(value.failedCount, processedCount),
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
  };
}

export function canSkipTravelStep(state: ProviderSyncState) {
  return (state.status === "waiting_for_login" || state.status === "detecting_login" || state.status === "extracting")
    && !state.progressMessage?.startsWith("Saving ");
}
