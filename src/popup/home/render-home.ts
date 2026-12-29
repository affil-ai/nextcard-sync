import type {
  ExtensionProfile,
  ExtensionRewardsSummary,
  ProviderId,
  ProviderSyncState,
} from "../../lib/types";
import { formatRewardsSummaryBalance } from "../../lib/rewards-summary";
import { orderedProviderIds, providerGroups } from "../../providers/provider-groups";
import {
  getProviderIconUrl,
  providerRegistry,
} from "../../providers/provider-registry";
import { escapeHtml, formatRelativeTime } from "../renderers/shared";
import {
  getConnectedTravelProviderIds,
  hasConnectedRewards,
} from "./home-state";

export function buildHomeSnapshot(
  allStates: Record<ProviderId, ProviderSyncState>,
  rewardsSummaries: ExtensionRewardsSummary[],
  firstSyncCompleted: boolean,
  extensionProfile: ExtensionProfile | null,
  previewRewardsGuide = false,
) {
  return orderedProviderIds
    .map((providerId) => {
      const state = allStates[providerId];
      return [
        providerId,
        state?.status ?? "idle",
        state?.progressMessage ?? "",
        state?.error ?? "",
        state?.backendSyncError ?? "",
        state?.lastSyncedAt ?? "",
        state?.backendSyncStatus ?? "",
        state?.pendingBackendPush ? "pending" : "",
        state?.accountPreparation?.attemptId ?? "",
        state?.accountPreparation?.memberDisplayName ?? "",
      ].join(":");
    })
    .join("|")
    + `|summaries:${JSON.stringify(rewardsSummaries)}`
    + `|tour:${firstSyncCompleted}|preview:${previewRewardsGuide}|plan:${extensionProfile?.accountLevel ?? "unknown"}|locked:${extensionProfile?.lockedProviders.join(",") ?? ""}`;
}

export function createHomeRenderer(options: {
  providerList: HTMLDivElement;
  tourTooltip: HTMLDivElement;
  getFirstSyncCompleted: () => boolean;
  getRewardsGuidePreview?: () => boolean;
  getExtensionProfile: () => ExtensionProfile | null;
  getRewardsSummaries: () => ExtensionRewardsSummary[];
  markFirstSyncCompleted: () => void;
  onProviderSelected: (providerId: ProviderId) => void;
  onLockedProviderSelected: (providerId: ProviderId) => void;
  onSummaryRemoveRequested: (summary: ExtensionRewardsSummary) => Promise<{ ok: boolean }>;
  onSummarySelected: (summary: ExtensionRewardsSummary) => void;
  onSummarySyncRequested: (providerId: ProviderId) => void;
  onSummaryCancelRequested: (providerId: ProviderId) => void;
  onAccountReady: (providerId: ProviderId, attemptId: string) => Promise<boolean>;
  onSyncAllRequested: (providerIds: ProviderId[]) => void;
}) {
  let lastHomeSnapshot = "";
  let removalId: string | null = null;
  let removalPending = false;
  let removalError = false;

  function createStopButton(providerId: ProviderId) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rewards-sync-stop";
    button.title = "Stop sync";
    button.setAttribute("aria-label", `Stop ${providerRegistry[providerId].name} sync`);
    button.textContent = "Stop";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      options.onSummaryCancelRequested(providerId);
    });
    return button;
  }

  return function render(allStates: Record<ProviderId, ProviderSyncState>): void {
    const firstSyncCompleted = options.getFirstSyncCompleted();
    const previewRewardsGuide = options.getRewardsGuidePreview?.() ?? false;
    const extensionProfile = options.getExtensionProfile();
    const rewardsSummaries = options.getRewardsSummaries();
    const connectedRewards = hasConnectedRewards(
      allStates,
      rewardsSummaries,
      firstSyncCompleted,
    );
    const lockedProviders = new Set(extensionProfile?.lockedProviders ?? []);
    const snapshot = buildHomeSnapshot(
      allStates,
      rewardsSummaries,
      firstSyncCompleted,
      extensionProfile,
      previewRewardsGuide,
    );
    if (snapshot === lastHomeSnapshot) return;
    lastHomeSnapshot = snapshot;

    const focused = options.providerList.contains(document.activeElement) ? document.activeElement : null;
    const focusedProvider = focused?.closest<HTMLElement>("[data-sync-provider]")?.dataset.syncProvider;
    options.providerList.replaceChildren();
    if (!rewardsSummaries.some((summary) => summary.loyaltyAccountId === removalId)) removalId = null;

    const summarizedProviders = new Set(
      rewardsSummaries.map((summary) => summary.provider),
    );
    if (rewardsSummaries.length > 0) {
      const travelProviderIds = getConnectedTravelProviderIds(
        rewardsSummaries,
        extensionProfile?.lockedProviders ?? [],
      );
      const travelSyncInProgress = orderedProviderIds.some((providerId) => {
        const status = allStates[providerId]?.status;
        return (
          status === "extracting"
          || status === "detecting_login"
          || status === "waiting_for_login"
          || status === "awaiting_confirmation"
        );
      });
      const heading = document.createElement("div");
      heading.className = "rewards-summary-heading tour-target";
      const groupLabel = document.createElement("div");
      groupLabel.className = "home-section-label";
      groupLabel.textContent = "Your rewards";
      heading.appendChild(groupLabel);

      if (travelProviderIds.length > 1) {
        const syncAllButton = document.createElement("button");
        syncAllButton.className = "rewards-sync-all-btn";
        syncAllButton.type = "button";
        syncAllButton.disabled = travelSyncInProgress;
        syncAllButton.textContent = travelSyncInProgress ? "Sync in progress" : "Sync travel";
        syncAllButton.addEventListener("click", () => options.onSyncAllRequested(travelProviderIds));
        heading.appendChild(syncAllButton);
      }
      options.providerList.appendChild(heading);

      for (const summary of rewardsSummaries) {
        const state = allStates[summary.provider];
        const definition = providerRegistry[summary.provider];
        const card = document.createElement("article");
        card.className = "rewards-summary-card";
        card.dataset.syncProvider = summary.provider;
        const isSyncing =
          state?.status === "extracting"
          || state?.status === "detecting_login"
          || state?.status === "waiting_for_login";
        card.classList.toggle("is-syncing", isSyncing);
        const hasError =
          state?.pendingBackendPush
          || state?.status === "error"
          || state?.backendSyncStatus === "partial";
        const awaitingConfirmation = state?.status === "awaiting_confirmation";
        const dotClass = isSyncing
          ? "syncing"
          : awaitingConfirmation
            ? "attention"
            : hasError
              ? "error"
              : "done";
        const balance = summary.provider === "discover" && summary.pointsBalance != null
          ? summary.pointsBalance.toLocaleString("en-US", { style: "currency", currency: "USD" })
          : formatRewardsSummaryBalance(summary);
        const lastSyncedAt = state?.lastSyncedAt ?? summary.lastSyncedAt;
        const lastSync = formatRelativeTime(lastSyncedAt);
        const iconUrl = summary.iconUrl
          ? new URL(summary.iconUrl, __NEXTCARD_URL__).toString()
          : getProviderIconUrl(summary.provider);
        const unit = summary.provider === "discover" ? "cash back"
          : summary.provider === "capitalone" || summary.provider === "citi" ? "rewards"
          : definition.group === "Airlines" && summary.provider !== "southwest" ? "miles" : "points";
        card.innerHTML = `
          <div class="rewards-summary-header">
            <div class="provider-icon"><img src="${escapeHtml(iconUrl)}" alt="" /></div>
            <div class="rewards-summary-title">
              <strong>${escapeHtml(summary.programName)}</strong>
              <span>${awaitingConfirmation ? "Not saved yet · Confirm the account below" : `Synced ${lastSync ?? "recently"}`}</span>
            </div>
            ${!isSyncing ? `<div class="provider-status-dot ${dotClass}" aria-label="${awaitingConfirmation ? "Ready to confirm" : hasError ? "Needs attention" : "Synced"}"></div>` : ""}
          </div>
          <div class="rewards-summary-body">
            ${balance ? `<strong class="rewards-summary-balance" aria-label="Balance ${escapeHtml(balance)}">${escapeHtml(balance)} <span>${unit}</span></strong>` : ""}
            ${summary.statusLevel ? `<span class="rewards-summary-status">${escapeHtml(summary.statusLevel)}</span>` : ""}

          </div>
          <div class="rewards-summary-actions">
            ${!isSyncing && !awaitingConfirmation ? `<button class="rewards-summary-primary rewards-summary-sync" type="button">${hasError ? "Try again" : "Sync again"}</button>` : ""}
            ${!awaitingConfirmation ? `<button class="rewards-summary-secondary rewards-summary-details" type="button">View in nextcard <span aria-hidden="true">↗</span></button>` : ""}
          </div>
        `;

        appendSyncProgress(card, state, summary.provider, options.onAccountReady);
        const actions = card.querySelector(".rewards-summary-actions");
        if (actions) card.appendChild(actions);
        if (isSyncing) card.querySelector(".rewards-summary-header")?.appendChild(createStopButton(summary.provider));
        card.querySelector(".rewards-summary-details")?.addEventListener("click", () => {
          options.onSummarySelected(summary);
        });
        card
          .querySelector<HTMLButtonElement>(".rewards-summary-sync")
          ?.addEventListener("click", () => options.onSummarySyncRequested(summary.provider));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "rewards-summary-secondary rewards-summary-remove";
        remove.textContent = "Hide program…";
        remove.disabled = isSyncing || awaitingConfirmation || removalPending;
        remove.addEventListener("click", () => {
          removalId = summary.loyaltyAccountId;
          removalError = false;
          lastHomeSnapshot = "";
          render(allStates);
          options.providerList.querySelector<HTMLButtonElement>(".rewards-remove-cancel")?.focus();
        });
        if (!isSyncing && !awaitingConfirmation && removalId !== summary.loyaltyAccountId) {
          const menu = document.createElement("details");
          menu.className = "program-options";
          menu.setAttribute("name", "program-options");
          const trigger = document.createElement("summary");
          trigger.setAttribute("aria-label", "Manage " + summary.programName);
          trigger.textContent = "•••";
          menu.append(trigger, remove);
          menu.addEventListener("keydown", (event) => {
            if (event.key !== "Escape" || !menu.open) return;
            menu.open = false;
            trigger.focus();
          });
          menu.addEventListener("focusout", (event) => {
            if (event.relatedTarget instanceof Node && !menu.contains(event.relatedTarget)) menu.open = false;
          });
          actions?.append(menu);
        }
        if (removalId === summary.loyaltyAccountId) {
          const confirmation = document.createElement("div");
          confirmation.className = "rewards-remove-confirmation";
          confirmation.setAttribute("role", "group");
          confirmation.setAttribute("aria-label", `Hide ${summary.programName}`);
          const question = document.createElement("strong");
          question.textContent = `Hide ${summary.programName} from this profile?`;
          const help = document.createElement("p");
          help.textContent = "Your history stays saved. Syncing won’t bring it back. Restore it from Rewards on the nextcard website.";
          const cancel = document.createElement("button");
          cancel.type = "button";
          cancel.className = "rewards-summary-secondary rewards-remove-cancel";
          cancel.textContent = "Cancel";
          cancel.disabled = removalPending;
          cancel.onclick = () => {
            removalId = null;
            removalError = false;
            lastHomeSnapshot = "";
            render(allStates);
            const row = Array.from(options.providerList.querySelectorAll(".rewards-summary-card"))[rewardsSummaries.indexOf(summary)];
            row?.querySelector<HTMLElement>(".program-options summary")?.focus();
          };
          const confirm = document.createElement("button");
          confirm.type = "button";
          confirm.className = "rewards-summary-secondary rewards-remove-confirm";
          confirm.textContent = removalPending ? "Hiding…" : "Hide program";
          confirm.disabled = removalPending || isSyncing || awaitingConfirmation;
          confirm.onclick = () => {
            if (removalPending) return;
            removalPending = true;
            removalError = false;
            lastHomeSnapshot = "";
            render(allStates);
            void options.onSummaryRemoveRequested(summary).then((result) => {
              if (result.ok) removalId = null;
              else removalError = true;
            }).catch(() => { removalError = true; }).finally(() => {
              removalPending = false;
              lastHomeSnapshot = "";
              render(allStates);
            });
          };
          confirmation.append(question, help, cancel, confirm);
          if (removalError) {
            const error = document.createElement("p");
            error.setAttribute("role", "alert");
            error.textContent = "Couldn’t hide this program. Refresh your profile and try again.";
            confirmation.append(error);
          }
          card.appendChild(confirmation);
        }
        options.providerList.appendChild(card);
      }
    }

    for (const group of providerGroups) {
      const availableProviderIds = group.ids.filter(
        (providerId) => !summarizedProviders.has(providerId),
      );
      if (availableProviderIds.length === 0) continue;

      const groupLabel = document.createElement("div");
      groupLabel.className = "home-section-label";
      if (group.label === "Banks") {
        groupLabel.classList.add("tour-target");
      }
      groupLabel.textContent =
        rewardsSummaries.length > 0
          ? `Connect ${group.label.toLowerCase()}`
          : group.label;
      options.providerList.appendChild(groupLabel);

      for (const providerId of availableProviderIds) {
        const definition = providerRegistry[providerId];
        const state = allStates[providerId];
        const locked = lockedProviders.has(providerId);
        const card = document.createElement("button");
        card.type = "button";
        card.className = locked ? "provider-card provider-card-locked" : "provider-card";
        card.addEventListener("click", () => {
          if (locked) {
            options.onLockedProviderSelected(providerId);
            return;
          }
          if (state?.status === "awaiting_confirmation") return;
          options.onProviderSelected(providerId);
        });

        const isSyncing =
          state?.status === "extracting"
          || state?.status === "detecting_login"
          || state?.status === "waiting_for_login";
        card.disabled = isSyncing || state?.status === "awaiting_confirmation";
        const dotClass = isSyncing
          ? "syncing"
          : state?.status === "awaiting_confirmation"
            ? "attention"
          : state?.pendingBackendPush
            ? "error"
            : state?.status === "done"
            ? "done"
            : state?.status === "error"
              ? "error"
              : "idle";
        const lastSync = state?.lastSyncedAt && !state.pendingBackendPush
          ? formatRelativeTime(state.lastSyncedAt)
          : null;

        card.innerHTML = `
          <div class="provider-card-content">
            <div class="provider-icon"><img src="${getProviderIconUrl(providerId)}" alt="${escapeHtml(definition.name)}" /></div>
            <div class="provider-info">
              <div class="provider-name">${escapeHtml(definition.name)}</div>
              <div class="provider-desc">${escapeHtml(definition.description)}</div>
              ${lastSync ? `<div class="provider-last-sync">Synced ${lastSync}</div>` : ""}
            </div>
            ${locked ? `<div class="provider-lock-badge">Pro</div>` : `<div class="provider-status-dot ${dotClass}"></div>`}
            <div class="provider-arrow">&rsaquo;</div>
          </div>
        `;

        if (group.label === "Banks") {
          card.classList.add("tour-target");
        }

        const row = document.createElement("div");
        row.className = "provider-sync-card";
        row.dataset.syncProvider = providerId;
        const controls = document.createElement("div");
        controls.className = isSyncing ? "provider-card-row" : "provider-card-controls";
        if (group.label === "Banks") row.classList.add("tour-target");
        controls.appendChild(card);
        if (isSyncing) controls.appendChild(createStopButton(providerId));
        row.appendChild(controls);
        appendSyncProgress(row, state, providerId, options.onAccountReady);
        options.providerList.appendChild(row);
      }
    }

    if (focusedProvider && focused instanceof HTMLButtonElement) {
      const row = Array.from(options.providerList.querySelectorAll<HTMLElement>("[data-sync-provider]")).find(
        (element) => element.dataset.syncProvider === focusedProvider,
      );
      const replacement = Array.from(row?.querySelectorAll("button") ?? []).find(
        (button) => button.className === focused.className && !button.disabled,
      );
      replacement?.focus({ preventScroll: true });
    }
    const isSyncing = orderedProviderIds.some((providerId) => {
      const status = allStates[providerId]?.status;
      return (
        status === "extracting"
        || status === "detecting_login"
        || status === "waiting_for_login"
      );
    });
    const shouldLock =
      previewRewardsGuide || (!connectedRewards && !isSyncing);
    options.providerList.classList.toggle("tour-locked", shouldLock);
    options.tourTooltip.classList.toggle(
      "visible",
      previewRewardsGuide || (!connectedRewards && !isSyncing),
    );

    if (!firstSyncCompleted && !previewRewardsGuide && connectedRewards) {
      options.markFirstSyncCompleted();
      options.providerList.classList.remove("tour-locked");
    }
  };
}

function appendSyncProgress(
  container: HTMLElement,
  state: ProviderSyncState | undefined,
  providerId: ProviderId,
  onAccountReady: (providerId: ProviderId, attemptId: string) => Promise<boolean>,
) {
  if (!state) return;
  const active = state.status === "extracting" || state.status === "detecting_login" || state.status === "waiting_for_login";
  const detail = active
    ? state.progressMessage ?? (state.status === "waiting_for_login" ? "Waiting for sign-in and verification" : "Opening your account…")
    : state.status === "error" || state.pendingBackendPush || state.backendSyncStatus === "partial"
      ? state.backendSyncError ?? state.error ?? "Your latest data has not been fully saved. Try again."
      : null;
  if (!detail) return;
  const progress = document.createElement("div");
  progress.className = "rewards-sync-progress";
  progress.setAttribute("role", "status");
  progress.setAttribute("aria-live", "polite");
  const message = document.createElement("p");
  message.className = "rewards-sync-title";
  message.textContent = state.accountPreparation
    ? `Sync for ${state.accountPreparation.memberDisplayName}`
    : detail;
  progress.appendChild(message);
  if (active) {
    const help = document.createElement("p");
    help.className = "rewards-sync-help";
    const providerName = providerRegistry[providerId].name;
    help.textContent = state.accountPreparation
      ? `Sign in to ${providerName}, then continue when the right account is open.`
      : state.status === "waiting_for_login"
        ? `Finish sign-in and verification in the ${providerName} tab.`
        : `Keep the ${providerName} tab open until sync finishes.`;
    progress.appendChild(help);
    if (state.status === "extracting" && !state.accountPreparation) {
      const track = document.createElement("div");
      track.className = "offers-progress-bar";
      const indicator = document.createElement("div");
      indicator.className = "offers-progress-bar-fill";
      track.append(indicator);
      track.setAttribute("aria-hidden", "true");
      progress.append(track);
    }
    if (!state.accountPreparation && state.status === "extracting" && providerId === "bilt") {
      help.textContent = "Keep the Bilt tab open while we check your wallet, Bilt Cash and tier progress.";
    }
  }
  if (active && state.accountPreparation) {
    const preparation = state.accountPreparation;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rewards-account-ready rewards-summary-primary";
    button.textContent = "Continue sync";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        if (!await onAccountReady(providerId, preparation.attemptId)) {
          message.textContent = "Could not continue this sync. Try again or stop and restart.";
        }
      } catch {
        message.textContent = "Could not continue this sync. Try again or stop and restart.";
      } finally {
        button.disabled = false;
      }
    });
    progress.appendChild(button);
  }
  container.appendChild(progress);
}
