import type { ProviderId, ProviderSyncState, TravelSyncState } from "../../lib/types";
import { canSkipTravelStep, FRONTIER_PROFILE_UNAVAILABLE } from "../../lib/travel-sync";
import { getProviderIconUrl, providerRegistry } from "../../providers/provider-registry";
import { travelElements as ui } from "../dom";
import { cancelTravelSync, resetTravelSyncStatus, skipTravelStep, startTravelSync } from "../state";

const programCount = (count: number) => count + (count === 1 ? " program" : " programs");

// The observed eight-program sync took 5–6 minutes, including sign-in.
function estimatedTime(count: number) {
  if (count === 1) return "Under a minute";
  const low = Math.max(1, Math.round(count * 5 / 8));
  const high = Math.max(low, Math.round(count * 6 / 8));
  return "About " + (low === high ? low : low + "–" + high) + " min";
}

function duration(state: TravelSyncState) {
  const end = state.status === "running" ? Date.now() : Date.parse(state.updatedAt ?? "");
  const seconds = Math.floor((end - Date.parse(state.startedAt ?? "")) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " elapsed";
}

function setText(element: HTMLElement, value: string) {
  if (element.textContent !== value) element.textContent = value;
}

/** One place for the next action even when the next site is far down the wallet. */
export function createTravelSyncView(options: {
  requestConsent: (start: () => void) => void;
  continueSync: (provider: ProviderId, attemptId: string) => Promise<boolean>;
  setState: (state: TravelSyncState) => void;
  redraw: () => void;
}) {
  let preview: ProviderId[] | null = null;
  let viewKey = "";
  let queueKey = "";
  let busy = false;
  let revision = 0;

  function showCurrentProgram() {
    const row = ui.queue.querySelector<HTMLElement>("[aria-current]");
    if (!row || !ui.queue.clientHeight) return;
    const { top, bottom } = row.getBoundingClientRect();
    const frame = ui.queue.getBoundingClientRect();
    // Leave the row clear of fractional clipping without scrolling the page.
    const inset = Math.min(12, Math.max(0, (frame.height - row.offsetHeight) / 2));
    if (top < frame.top) ui.queue.scrollTop -= Math.ceil(frame.top - top + inset);
    else if (bottom > frame.bottom) ui.queue.scrollTop += Math.ceil(bottom - frame.bottom + inset);
  }

  // The existing account confirmation is moved into the step after render.
  // Its height, or a resize of the side panel, changes how many rows fit.
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(showCurrentProgram).observe(ui.queue);
  }

  function reset() {
    revision++;
    preview = null;
    busy = false;
    viewKey = queueKey = "";
    ui.panel.hidden = true;
    ui.error.hidden = true;
    delete ui.current.dataset.syncProvider;
  }

  function focusTravelButton() {
    document.querySelector<HTMLButtonElement>(".rewards-sync-all-btn")?.focus({ preventScroll: true });
  }

  function prepare(ids: ProviderId[]) {
    if (busy || !ids.length) return;
    preview = ids;
    options.redraw();
    ui.title.focus({ preventScroll: true });
  }

  async function run(action: () => Promise<boolean | TravelSyncState | null>) {
    if (busy) return;
    const request = revision;
    busy = true;
    ui.error.hidden = true;
    ui.primary.disabled = ui.skip.disabled = ui.exit.disabled = true;
    options.redraw();
    let returnToRewards = false;
    try {
      const result = await action();
      if (revision !== request) return;
      if (!result) throw new Error();
      if (typeof result !== "boolean") {
        preview = null;
        options.setState(result);
        returnToRewards = result.status === "idle";
      }
    } catch {
      if (request !== revision) return;
      ui.error.textContent = "Couldn’t update travel sync. Check your connection and try again.";
      ui.error.hidden = false;
    } finally {
      if (request === revision) {
        busy = false;
        options.redraw();
        if (returnToRewards) focusTravelButton();
      }
    }
  }

  function render(state: TravelSyncState, states: Record<ProviderId, ProviderSyncState>) {
    if (state.status === "running") preview = null;
    const ids = preview ?? state.providerIds;
    if ((!preview && state.status === "idle") || !ids.length) {
      if (!ui.panel.hidden) reset();
      return false;
    }

    const running = !preview && state.status === "running";
    const current = running ? state.currentProviderId : null;
    const active = current ? states[current] : null;
    const preparing = active?.status === "waiting_for_login" ? active.accountPreparation : null;
    const confirming = active?.status === "awaiting_confirmation";
    const done = !preview && !running;
    const processed = preview ? 0 : state.processedCount;
    const outcomes = preview ? undefined : state.outcomes;
    const missed = ids.filter((id, index) =>
      outcomes?.[id] === "failed" || outcomes?.[id] === "skipped" || index >= processed);
    const key = [preview ? "preview" : state.status, current, preparing?.attemptId, confirming, state.startedAt].join("/");
    if (viewKey !== key) {
      ui.error.hidden = true;
      if (ui.panel.closest<HTMLElement>("#syncTabPanel")?.style.display !== "none") {
        document.documentElement.scrollTop = 0;
      }
      viewKey = key;
    }
    ui.panel.hidden = false;
    ui.panel.dataset.phase = preview ? "preview" : state.status;
    ui.primary.disabled = ui.skip.disabled = ui.exit.disabled = busy;
    ui.progress.hidden = !running;
    ui.progress.max = ids.length;
    ui.progress.value = Math.min(processed, ids.length);
    const elapsed = duration(state);
    setText(ui.duration, preview ? estimatedTime(ids.length)
      : running ? [elapsed, estimatedTime(ids.length) + " total"].filter(Boolean).join(" · ")
      : elapsed);
    setText(ui.title, preview ? "Sync travel" : running ? "Travel sync"
      : state.status === "cancelled" ? "Travel sync stopped" : "Travel sync complete");
    setText(ui.position, running
      ? "Program " + Math.min(processed + 1, ids.length) + " of " + ids.length
      : preview ? programCount(ids.length)
      : (processed - state.failedCount) + " of " + ids.length + " synced");
    setText(ui.exit, running ? "Stop all" : done ? "Back to rewards" : "Back");
    ui.exit.onclick = () => {
      if (preview) {
        preview = null;
        options.redraw();
        if (ui.panel.hidden) focusTravelButton();
        else ui.title.focus({ preventScroll: true });
      } else if (running) {
        void run(() => cancelTravelSync(state.startedAt));
      } else {
        void run(resetTravelSyncStatus);
      }
    };

    ui.step.hidden = false;
    ui.primary.hidden = false;
    ui.skip.hidden = true;
    ui.skip.onclick = null;
    ui.primary.onclick = null;
    ui.notice.hidden = true;
    if (current) ui.current.dataset.syncProvider = current;
    else delete ui.current.dataset.syncProvider;

    if (preview) {
      const planned = preview;
      setText(ui.step, "Before you start");
      setText(ui.instructions, "We’ll open one site at a time. Sign in if needed and check the account. When prompted, choose Continue sync here. You can skip a program or stop at any time.");
      setText(ui.primary, busy ? "Starting…" : "Start sync");
      ui.primary.onclick = () => options.requestConsent(() => {
        if (preview === planned) void run(() => startTravelSync(planned));
      });
    } else if (running) {
      const name = current ? providerRegistry[current].name : "Travel programs";
      setText(ui.step, name);
      ui.primary.hidden = !preparing;
      if (current && active && canSkipTravelStep(active) && state.startedAt) {
        const startedAt = state.startedAt;
        ui.skip.hidden = false;
        ui.skip.onclick = () => void run(() => skipTravelStep(current, startedAt));
      }
      if (current && preparing) {
        setText(ui.instructions, "Sign in if needed. Check that this account belongs to " + preparing.memberDisplayName + " before continuing.");
        setText(ui.primary, busy ? "Please wait…" : "Continue sync");
        ui.primary.onclick = () => void run(() => options.continueSync(current, preparing.attemptId));
      } else if (confirming) {
        setText(ui.instructions, "Loading the account confirmation…");
      } else if (active?.status === "waiting_for_login") {
        setText(ui.instructions, "Finish signing in or verifying your account in the " + name + " tab. We’ll continue automatically.");
      } else if (active?.status === "extracting") {
        setText(ui.instructions, (active.progressMessage || "Reading your balance.") + " Keep this tab open.");
      } else if (active?.status === "detecting_login") {
        setText(ui.instructions, active.progressMessage || "Checking whether you’re signed in…");
      } else {
        setText(ui.instructions, current ? "Preparing the account tab…" : "Finishing travel sync…");
      }
      const previous = ids[processed - 1];
      if (previous && outcomes?.[previous] === "failed") {
        ui.notice.hidden = false;
        const reason = previous === "frontier" && states.frontier.error === FRONTIER_PROFILE_UNAVAILABLE
          ? FRONTIER_PROFILE_UNAVAILABLE
          : providerRegistry[previous].name + " couldn’t sync.";
        setText(ui.notice, reason + " We moved on. You can retry at the end.");
      }
    } else {
      const unsuccessful = ids.length - processed + state.failedCount;
      setText(ui.step, unsuccessful ? "Some programs still need attention" : "Your travel balances are up to date");
      const frontierFailed = outcomes?.frontier === "failed" && states.frontier.error === FRONTIER_PROFILE_UNAVAILABLE;
      setText(ui.instructions, !unsuccessful
        ? "Open a program in nextcard to see your balance history and benefits."
        : !missed.length ? "Go to Rewards to retry individual programs."
        : (frontierFailed ? FRONTIER_PROFILE_UNAVAILABLE + " " : "") + "Retry the remaining programs or return to Rewards.");
      setText(ui.primary, missed.length ? "Retry " + programCount(missed.length) : "Done");
      ui.exit.hidden = !missed.length;
      ui.primary.onclick = () => {
        if (missed.length) prepare(missed);
        else void run(resetTravelSyncStatus);
      };
    }
    if (!done) ui.exit.hidden = false;
    ui.actions.hidden = ui.primary.hidden && ui.skip.hidden;

    const listKey = JSON.stringify([ids, processed, current, outcomes, done]);
    if (listKey !== queueKey) {
      queueKey = listKey;
      const previousScroll = ui.queue.scrollTop;
      ui.queue.replaceChildren(...ids.map((id, index) => {
        const row = document.createElement("li");
        const icon = document.createElement("img");
        icon.src = getProviderIconUrl(id);
        icon.alt = "";
        const title = document.createElement("span");
        title.textContent = providerRegistry[id].name;
        const status = document.createElement("span");
        const outcome = outcomes?.[id];
        status.textContent = outcome === "synced" ? "Synced" : outcome === "failed" ? "Failed"
          : outcome === "skipped" ? "Skipped" : id === current ? "Current"
          : index < processed ? "Checked" : done ? "Not started" : String(index + 1);
        if (id === current) row.setAttribute("aria-current", "step");
        if (outcome) row.dataset.outcome = outcome;
        row.append(icon, title, status);
        return row;
      }));
      ui.queue.scrollTop = running ? previousScroll : 0;
      showCurrentProgram();
    }
    return true;
  }
  return { render, prepare, reset };
}
