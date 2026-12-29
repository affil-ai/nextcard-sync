import { z } from "zod";
import { bofaPortalStateSchema } from "../providers/bofa-offers";
import type { OfferOperationCard } from "../lib/offer-operation";
import type { BofaOffersSetupState } from "./offers-setup";
import { OfferReview } from "./offer-review";

const responseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), state: bofaPortalStateSchema.nullable() }),
  z.object({ ok: z.literal(false), error: z.string().optional(), cancelled: z.boolean().optional() }),
]);

export function mountBofaOffers(options: { onStateChange?: (state: BofaOffersSetupState) => void; requestCheck?: (start: () => void) => void; otherToolsBusy?: () => boolean } = {}) {
  const container = document.getElementById("bofaOffersCard");
  if (!container) return;
  const root = container;
  root.className = "provider-card tool-card";
  const icon = document.createElement("div");
  icon.className = "provider-icon";
  const image = document.createElement("img");
  image.src = new URL("../icons/bofa.jpg", import.meta.url).href;
  image.alt = "";
  icon.append(image);
  const info = document.createElement("div");
  info.className = "provider-info";
  const name = document.createElement("div");
  name.className = "provider-name";
  name.textContent = "Bank of America";
  const description = document.createElement("div");
  description.className = "provider-desc";
  info.append(name, description);
  const check = document.createElement("button");
  check.id = "bofaOffersDiscoverBtn";
  check.type = "button";
  check.className = "offer-row-action";
  check.setAttribute("aria-label", "Check Bank of America offers");
  const body = document.createElement("div");
  body.className = "tool-expand";
  const status = document.createElement("div");
  status.className = "tool-status";
  status.setAttribute("aria-live", "polite");
  const guidance = document.createElement("div");
  guidance.className = "bofa-guidance";
  const notice = document.createElement("div");
  notice.className = "error-box";
  notice.setAttribute("role", "alert");
  const signIn = document.createElement("button");
  signIn.type = "button";
  signIn.className = "sync-btn";
  signIn.textContent = "Sign in to Bank of America";
  const progress = document.createElement("div");
  progress.className = "offers-progress-bar";
  progress.setAttribute("role", "progressbar");
  const fill = document.createElement("div");
  fill.className = "offers-progress-bar-fill";
  progress.append(fill);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "tool-link-btn";
  cancel.textContent = "Stop";
  const reviewHost = document.createElement("div");
  reviewHost.className = "offer-review";
  let review = new OfferReview();
  const actions = document.createElement("div");
  actions.className = "offer-enrollment-actions";
  const activateAll = document.createElement("button");
  activateAll.type = "button";
  activateAll.className = "sync-btn";
  const activateSelected = document.createElement("button");
  activateSelected.type = "button";
  activateSelected.className = "sync-btn";
  actions.append(activateAll, activateSelected);
  const addMore = document.createElement("button");
  addMore.type = "button";
  addMore.className = "sync-btn sync-btn--secondary";
  addMore.textContent = "Add more offers";
  const links = document.createElement("div");
  links.className = "offer-done-actions";
  const done = document.createElement("button");
  done.type = "button";
  done.className = "tool-link-btn";
  done.textContent = "Done";
  const view = document.createElement("button");
  view.type = "button";
  view.className = "tool-link-btn";
  view.dataset.viewOffers = "bofa";
  view.textContent = "View offers in nextcard ↗";
  links.append(done, view);
  body.append(status, notice, signIn, progress, guidance, cancel, reviewHost, actions, links, addMore);

  const modal = document.createElement("div");
  modal.className = "consent-modal-backdrop";
  modal.setAttribute("aria-hidden", "true");
  const dialog = document.createElement("div");
  dialog.className = "consent-modal offer-confirm-modal";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "bofaConfirmTitle");
  dialog.setAttribute("aria-describedby", "bofaConfirmBody");
  const title = document.createElement("div");
  title.id = "bofaConfirmTitle";
  title.className = "auth-title";
  const confirmation = document.createElement("p");
  confirmation.id = "bofaConfirmBody";
  confirmation.className = "offer-confirm-body";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "auth-sign-in-btn consent-btn";
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "consent-cancel-btn";
  dismiss.textContent = "Not now";
  dialog.append(title, confirmation, confirm, dismiss);
  modal.append(dialog);
  root.replaceChildren(icon, info, check, body, modal);

  let state: z.infer<typeof bofaPortalStateSchema> | null = null;
  let expanded = false;
  let reviewingRemaining = false;
  let actionPending = false;
  let actionRevision = 0;
  let actionError: string | null = null;
  let activationTotal = 0;
  let openingRunId: string | undefined;
  let pendingLabel = "";
  let pollRevision = 0;
  let lastAppliedPoll = 0;
  let pending: {
    runId: string;
    ids: string[];
    trigger: HTMLButtonElement;
  } | null = null;

  function reviewCard(): OfferOperationCard {
    const offers = (state?.offers ?? []).filter((o) => o.action === "activate");
    return {
      key: "bofa-portal",
      name: "Bank of America",
      lastDigits: null,
      availableCount: offers.length,
      countStatus: "complete",
      offers: offers.map((o) => ({
        id: o.issuerOfferId,
        name: o.merchantName,
        value: o.offerValue,
        details: o.detailsText,
        terms: o.termsText,
      })),
    };
  }
  function closeConfirmation() {
    modal.classList.remove("visible");
    modal.setAttribute("aria-hidden", "true");
    pending?.trigger.focus();
    pending = null;
  }
  function canReview() {
    return state?.phase === "ready" ||
      (state?.phase === "completed" && reviewingRemaining);
  }
  function render() {
    body.hidden = !expanded;

    document
      .getElementById("toolsTabPanel")
      ?.classList.toggle("bofa-operation-open", expanded);
    const running =
      state?.phase === "checking" || state?.phase === "activating" || state?.reconnecting === true;
    const needsSignIn = (state?.phase !== "cancelled" || Boolean(actionError)) &&
      /session expired|session is unavailable|sign in to BofA|open.*deals.*portal|In BofA, open/i.test(
        actionError ?? state?.error ?? "",
      );
    signIn.hidden = !needsSignIn || running || actionPending;
    const ready = !needsSignIn && canReview() && !actionPending && !options.otherToolsBusy?.();
    const card = reviewCard();
    const count = card.offers?.length ?? 0;
    const selected = state ? review.selected(state.runId, card).length : 0;
    const busy = running || actionPending;
    const checking = state?.phase === "checking" && !actionPending ? state : null;
    const activating = state?.phase === "activating" && !actionPending ? state : null;
    const stopped = state?.phase === "cancelled";
    const confirmed = (state?.phase === "completed" || stopped) && !reviewingRemaining;
    const showingOutcome = expanded && confirmed && Boolean(state?.added) && !busy && !actionError;
    root.classList.toggle("bofa-result", showingOutcome);
    if (showingOutcome && done.parentElement !== root) root.insertBefore(done, body);
    else if (!showingOutcome && done.parentElement !== links) links.prepend(done);
    const checked = checking?.checked ?? 0;
    const current = activating?.added ?? checked;
    const progressTotal = activating ? activating.activationTotal ?? activationTotal
      : checking && checked ? checking.total : 0;
    const offersFound = state?.offers.length ?? 0;
    description.hidden = busy || stopped || !offersFound;
    description.textContent = offersFound
      ? `${offersFound.toLocaleString()} offers ${state?.saveStatus === "saved" ? "synced" : "found"}`
      : "";
    check.hidden = busy || showingOutcome;
    check.textContent = !state || (stopped && state.saveStatus !== "queued_for_retry") ? "Check" : "Refresh";
    check.disabled = busy || Boolean(options.otherToolsBusy?.());
    let label: string;
    if (actionPending) label = pendingLabel;
    else if (state?.reconnecting) label = "Reconnecting to BofA. Sign in if prompted. Your progress is saved.";
    else if (needsSignIn) label = "Sign in to continue checking your offers.";
    else if (checking) {
      if (checking.retryAt && checking.retryAt > Date.now()) {
        label = `Retrying BofA request in ${Math.ceil((checking.retryAt - Date.now()) / 1000)}s…`;
      } else if (checking.total > 0 && checked >= checking.total) {
        label = "Saving offers to nextcard…";
      } else if (checked) {
        label = `Checking eligibility · ${checked.toLocaleString()} of ${checking.total.toLocaleString()} offers`;
      } else {
        label = checking.discovered ? `Finding offers · ${checking.discovered.toLocaleString()} found` : "Finding offers…";
      }
    } else if (activating) {
      label = activating.stopping ? "Finishing the current offer…" : progressTotal
        ? `Activating offers · ${activating.added} of ${progressTotal} activated`
        : `Activating offers · ${activating.added} activated`;
    } else if (confirmed && state?.added) {
      label = `${stopped ? "Stopped · " : ""}${state.added} offer${state.added === 1 ? "" : "s"} activated`;
      if (state.saveStatus === "saved") label += " · saved to nextcard";
    } else if (state?.phase === "failed") {
      label = state.activationTotal ? "Activation couldn’t finish." : "The check couldn’t finish.";
    } else if (count) label = `${count} offer${count === 1 ? "" : "s"} available to activate`;
    else if (offersFound && state?.saveStatus === "saved") label = "You're up to date. Your offers are in nextcard.";
    else label = "Find and activate your Bank of America offers.";
    if (status.textContent !== label) status.textContent = label;
    status.hidden = (ready && count > 0) || Boolean(stopped && !state?.added);
    guidance.textContent = openingRunId || state?.reconnecting
      ? "If the deals site asks for your location, close the prompt or select Block to continue."
      : checking ? "You’ll choose which offers to activate after this check." : "";
    guidance.hidden = !guidance.textContent;
    notice.textContent =
      actionError ??
      (state?.saveStatus === "queued_for_retry"
        ? "Some offers are waiting to sync. Refresh to retry."
        : stopped ? null
        : state?.failed && state.phase === "ready"
          ? `${state.failed} offer${state.failed === 1 ? "" : "s"} couldn't be read. Your saved offers are still available.`
          : state?.error) ??
      "";
    if (needsSignIn)
      notice.textContent = "We'll open BofA. After you sign in, we'll continue to your offers and resume the check.";
    notice.hidden = !notice.textContent || actionPending || state?.reconnecting === true;
    progress.hidden = !busy;
    progress.setAttribute("aria-label", label);
    if (progressTotal) {
      progress.setAttribute("aria-valuemax", String(progressTotal));
      progress.setAttribute("aria-valuenow", String(current));
      fill.style.width = `${Math.min(100, (current / progressTotal) * 100)}%`;
    } else {
      progress.removeAttribute("aria-valuemax");
      progress.removeAttribute("aria-valuenow");
      fill.style.removeProperty("width");
    }
    cancel.hidden = !openingRunId && (!running || actionPending);
    cancel.disabled = Boolean(activating?.stopping);
    cancel.textContent = activating
      ? activating.stopping ? "Stopping…" : "Stop after current offer"
      : "Cancel";
    reviewHost.hidden = !ready || !count;
    if (state && ready && count)
      review.render(reviewHost, state.runId, card, render);
    actions.hidden = !ready || !count;
    activateAll.textContent = `Activate all ${count} offer${count === 1 ? "" : "s"}`;
    activateAll.hidden = selected !== count;
    activateAll.disabled = !ready || !count;
    activateSelected.textContent = `Activate ${selected} selected offer${selected === 1 ? "" : "s"}`;
    activateSelected.hidden = selected === count;
    activateSelected.disabled = !ready || !selected;
    addMore.hidden = state?.phase !== "completed" || reviewingRemaining || !count || needsSignIn || actionPending;
    done.textContent = showingOutcome ? "All issuers" : state?.phase === "ready" ? "Cancel" : "Done";
    view.hidden = !offersFound || state?.saveStatus !== "saved";
    view.classList.toggle("sync-btn", showingOutcome);
    links.hidden = busy || (showingOutcome && view.hidden);
    if (pending && (pending.runId !== state?.runId || !canReview()))
      closeConfirmation();
    options.onStateChange?.({ state, pending: actionPending, error: actionError });
  }
  async function send(message: object) {
    const raw: unknown = await chrome.runtime.sendMessage(message);
    const response = responseSchema.safeParse(raw);
    if (!response.success)
      throw new Error(
        "BofA did not return its status. Reload nextcard sync and check again.",
      );
    return response.data;
  }
  function apply(next: z.infer<typeof bofaPortalStateSchema> | null) {
    if (next && next.runId !== state?.runId) {
      // Restore work in progress. A saved result from a previous panel session
      // must not take over the issuer list every time the sidebar opens.
      expanded = actionPending || next.phase !== "completed" && next.phase !== "cancelled"
        || next.saveStatus === "queued_for_retry";
    }
    if (!next && state && !actionError) expanded = false;
    if (next?.runId !== state?.runId || next?.phase !== "completed")
      reviewingRemaining = false;
    state = next;
    if (!actionError && state?.saveStatus !== "queued_for_retry" &&
        (state?.reviewFinished || (state?.phase === "cancelled" && !state.added))) {
      expanded = false;
    }
    render();
  }
  async function action(message: { type: string; runId?: string; ids?: string[] }) {
    const revision = ++actionRevision;
    const opening = message.type === "BOFA_PORTAL_CHECK" || message.type === "BOFA_PORTAL_SIGN_IN";
    openingRunId = opening ? crypto.randomUUID() : undefined;
    expanded = true;
    actionError = null;
    actionPending = true;
    pendingLabel = message.type === "BOFA_PORTAL_ACTIVATE" ? "Activating your offers…"
      : message.type === "BOFA_PORTAL_SIGN_IN" ? "Sign in on the BofA tab to continue."
      : opening ? "Opening Bank of America deals…"
      : message.type === "BOFA_PORTAL_REVIEW" ? "Loading remaining offers…"
      : "Stopping…";
    render();
    try {
      const result = await send(openingRunId ? { ...message, runId: openingRunId } : message);
      if (revision !== actionRevision) return;
      if (result.ok) {
        if (message.type === "BOFA_PORTAL_CANCEL" && !result.state) {
          // An opening check can be cancelled before it owns a portal session.
          // Keep the previous run collapsed if status polling returns it.
          expanded = false;
        } else apply(result.state);
      } else if (result.cancelled) {
        expanded = false;
      } else {
        actionError = result.error ?? "Could not check Bank of America offers.";
      }
    } catch (error) {
      if (revision !== actionRevision) return;
      actionError =
        error instanceof Error
          ? error.message
          : "Could not contact the extension.";
    } finally {
      if (revision === actionRevision) {
        openingRunId = undefined;
        actionPending = false;
        render();
      }
    }
  }
  function showConfirmation(all: boolean) {
    if (!state || !canReview()) return;
    const card = reviewCard();
    const ids = all
      ? (card.offers?.map((o) => o.id) ?? [])
      : review.selected(state.runId, card);
    if (!ids.length) return;
    pending = {
      runId: state.runId,
      ids,
      trigger: all ? activateAll : activateSelected,
    };
    title.textContent = "Activate Bank of America offers?";
    confirmation.textContent = "Only selected offers will be submitted. Offers that are already active or don't require activation won't be changed.";
    confirm.textContent = `Activate ${ids.length} offer${ids.length === 1 ? "" : "s"}`;
    modal.classList.add("visible");
    modal.setAttribute("aria-hidden", "false");
    confirm.focus();
  }
  signIn.onclick = () => {
    void action({ type: "BOFA_PORTAL_SIGN_IN" });
  };
  check.onclick = () => {
    const start = () => { void action({ type: "BOFA_PORTAL_CHECK" }); };
    if (options.requestCheck) options.requestCheck(start); else start();
  };
  cancel.onclick = () => {
    const runId = openingRunId ?? state?.runId;
    if (runId) void action({ type: "BOFA_PORTAL_CANCEL", runId });
  };
  activateAll.onclick = () => showConfirmation(true);
  activateSelected.onclick = () => showConfirmation(false);
  dismiss.onclick = closeConfirmation;
  confirm.onclick = () => {
    const request = pending;
    closeConfirmation();
    if (request) {
      activationTotal = request.ids.length;
      void action({
        type: "BOFA_PORTAL_ACTIVATE",
        runId: request.runId,
        ids: request.ids,
      });
    }
  };
  addMore.onclick = () => {
    reviewingRemaining = true;
    review = new OfferReview();
    void action({ type: "BOFA_PORTAL_REVIEW", runId: state?.runId });
  };
  done.onclick = () => {
    if (state?.phase === "ready" && !state.reviewFinished) {
      void action({ type: "BOFA_PORTAL_FINISH", runId: state.runId });
      return;
    }
    expanded = false;
    actionError = null;
    render();
    check.focus();
  };
  modal.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeConfirmation();
    }
    if (event.key === "Tab") {
      event.preventDefault();
      (document.activeElement === confirm ? dismiss : confirm).focus();
    }
  });
  render();
  async function poll() {
    if (actionPending) return;
    const revision = actionRevision;
    const poll = ++pollRevision;
    try {
      const result = await send({ type: "BOFA_PORTAL_STATUS" });
      if (result.ok && revision === actionRevision && poll > lastAppliedPoll && !actionPending) {
        lastAppliedPoll = poll;
        apply(result.state);
      }
    } catch {
      /* The worker may restart between polls. */
    }
  }
  void poll();
  const timer = setInterval(() => {
    void poll();
  }, 1500);
  window.addEventListener("pagehide", () => clearInterval(timer), {
    once: true,
  });
}
