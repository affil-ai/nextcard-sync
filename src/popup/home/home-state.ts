import type {
  ExtensionRewardsSummary,
  ProviderId,
  ProviderSyncState,
} from "../../lib/types";
import { orderedProviderIds } from "../../providers/provider-groups";
import { providerRegistry } from "../../providers/provider-registry";

export function getConnectedTravelProviderIds(
  rewardsSummaries: ExtensionRewardsSummary[],
  lockedProviders: ProviderId[],
) {
  const summarizedProviders = new Set(
    rewardsSummaries.map((summary) => summary.provider),
  );
  const locked = new Set(lockedProviders);

  // Each login runs once, in the same order the member sees in Rewards.
  return [...summarizedProviders].filter((providerId) => (
    providerRegistry[providerId].group !== "Banks"
    && !locked.has(providerId)
  ));
}

export function hasConnectedRewards(
  allStates: Partial<Record<ProviderId, ProviderSyncState>>,
  rewardsSummaries: ExtensionRewardsSummary[],
  firstSyncCompleted: boolean,
) {
  return (
    firstSyncCompleted
    || rewardsSummaries.length > 0
    || orderedProviderIds.some((providerId) => {
      const state = allStates[providerId];
      return state?.status === "done" || Boolean(state?.lastSyncedAt);
    })
  );
}
