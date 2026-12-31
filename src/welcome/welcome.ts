import "./welcome.css";
import { openDashboard } from "../lib/dashboard-navigation";
import {
  hasSavedActivations,
  normalizeOfferOperationSnapshot,
  savedOfferActivation,
  offersDashboardUrl,
  OFFER_OPERATION_STORAGE_KEY,
} from "../lib/offer-operation";

import { getOffersSetupCompletedStorageKey } from "../popup/offers-setup";

const extension = chrome.runtime.getManifest();
for (const name of document.querySelectorAll("#pin-name, #pin-instruction-name")) {
  name.textContent = extension.name;
}
const openButton = document.getElementById("open-extension");
const panelStatus = document.getElementById("panel-status");
const setup = document.querySelector(".setup");
const title = document.getElementById("step-title");
const description = document.getElementById("step-description");
const detail = document.getElementById("step-detail");
const count = document.getElementById("step-count");
const skipButton = document.getElementById("skip-pin");
const backButton = document.getElementById("previous-step");
const offersLink = document.getElementById("view-offers");
const progress = document.querySelectorAll(".progress li");
const guideStartedAt = Date.now();
const steps = [
  {
    name: "open",
    title: "Open nextcard sync",
    description: "Use the sidebar to activate offers and sync rewards as you browse.",
    detail: "",
    action: "Open sidebar",
  },
  {
    name: "pin",
    title: "Pin nextcard sync",
    description: "",
    detail: "We’ll continue when you pin it.",
    action: "",
  },
  {
    name: "sign-in",
    title: "Connect your nextcard account",
    description: "",
    detail: "",
    action: "Sign in to nextcard",
  },
  {
    name: "activate",
    title: "Choose your bank in the sidebar",
    description: "Pick a card and confirm the offers you want to activate.",
    detail: "",
    action: "Reopen sidebar",
  },
];
const OPEN = 0;
const PIN = 1;
const SIGN_IN = 2;
const ACTIVATE = 3;
let step = OPEN;
let reviewingPin = false;
let pinSkipped = false;
let pinned = false;
let signedIn = false;
let completed = false;
let savedOffers = false;
let browserWindowId: number | undefined;
let sidebarOpen = false;
let panelRead = 0;
let panelOpening = false;
let openedUntil = 0;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let refreshing = false;
let refreshRequested = false;

let cueRequest = 0;
let cueRequested = false;
function pointToExtensions(show: boolean) {
  if (!show && !cueRequested) return;
  cueRequested = show;
  const request = ++cueRequest;
  if (!show) setup?.classList.remove("panel-has-pointer");
  void chrome.runtime.sendMessage({ type: "SETUP_PIN_CUE", show })
    .catch(() => false)
    .then((visible: unknown) => {
      if (request === cueRequest) setup?.classList.toggle("panel-has-pointer", show && visible === true);
    });
}

function renderStep(focus = false) {
  const current = steps[step];
  if (!(openButton instanceof HTMLButtonElement) || !current) return;
  setup?.setAttribute("data-step", completed ? "done" : current.name);
  setup?.classList.toggle("is-pinned", pinned);
  if (title)
    title.textContent = completed
      ? savedOffers ? "Your first offers are ready" : "You’re all set"
      : current.title;
  if (description) {
    description.textContent = completed
      ? savedOffers ? "Your activated offers were saved to nextcard." : "Check offers or sync rewards from the sidebar whenever you’re ready."
      : current.description;
    description.hidden = !description.textContent;
  }
  if (detail) {
    detail.textContent = completed
      ? savedOffers ? "Use the matching card and check the offer terms before you spend." : "You can close this tab."
      : current.detail;
    detail.hidden = !detail.textContent;
  }
  if (count)
    count.textContent = completed
      ? "Setup complete"
      : `Step ${step + 1} of ${steps.length}`;
  openButton.textContent = current.action;
  openButton.hidden = completed || step === PIN || (step === ACTIVATE && sidebarOpen);
  openButton.disabled = (step === OPEN || step === ACTIVATE) && (browserWindowId === undefined || panelOpening);
  setup?.classList.toggle("sidebar-open", sidebarOpen);
  pointToExtensions(step === PIN && !pinned && !completed && !document.hidden);
  if (skipButton) {
    skipButton.hidden = step !== PIN || completed;
    skipButton.textContent = pinned ? "Continue" : "Skip for now";
  }
  if (backButton) backButton.hidden = step <= PIN || completed;
  if (step === PIN && pinned && detail && !completed) detail.textContent = "Already pinned.";
  if (offersLink) offersLink.hidden = !completed || !savedOffers;
  if (completed && panelStatus) panelStatus.textContent = "";
  progress.forEach((item, index) => {
    const done =
      (index < step || completed) && !(index === PIN && pinSkipped && !pinned);
    item.classList.toggle("completed", done);
    if (index === step && !completed) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
    const number = item.querySelector(".step-number");
    if (number) number.textContent = done ? "✓" : String(index + 1);
    item.setAttribute(
      "aria-label",
      `${steps[index]?.name ?? ""}${done ? ", completed" : index === PIN && pinSkipped ? ", skipped" : ""}`,
    );
  });
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = !completed && step !== SIGN_IN
    ? setInterval(() => {
        if (document.hidden) return;
        if (step === OPEN || step === PIN) void refreshState();
        else void refreshPanelVisibility();
      }, 1500)
    : undefined;
  if (focus && title instanceof HTMLElement) title.focus();
}

function goTo(next: number) {
  if (next === step) return;
  step = next;
  if (panelStatus) panelStatus.textContent = "";
  renderStep(true);
}

function advanceFromOpen() {
  if (step === OPEN && sidebarOpen && !completed) {
    goTo(!pinned ? PIN : signedIn ? ACTIVATE : SIGN_IN);
  }
}

// Some Chromium browsers omit side panels from getContexts. The visible
// panel in this tab's window can also answer directly. Never persist this.
async function refreshPanelVisibility() {
  if (document.hidden) return;
  const request = ++panelRead;
  const ack = await chrome.runtime.sendMessage({ type: "IS_SETUP_PANEL_OPEN" }).catch(() => false);
  let visible = ack === true;
  if (!visible && browserWindowId !== undefined && typeof chrome.runtime.getContexts === "function") {
    try {
      const contexts = await chrome.runtime.getContexts({ windowIds: [browserWindowId] });
      visible = contexts.some((context) => context.contextType === "SIDE_PANEL");
    } catch {
      // The acknowledgement and a successful user-initiated open still work.
    }
  }
  if (request !== panelRead || document.hidden) return;
  if (visible) openedUntil = 0;
  // Give a newly opened document time to register its message listener.
  if (!visible && Date.now() < openedUntil) return;
  if (visible === sidebarOpen) return;
  sidebarOpen = visible;
  if (step === OPEN) advanceFromOpen();
  else if (step === ACTIVATE && !completed) renderStep();
}

async function openPanel() {
  if (sidebarOpen || panelOpening || browserWindowId === undefined) return;
  panelOpening = true;
  if (openButton instanceof HTMLButtonElement && step === OPEN) openButton.disabled = true;
  try {
    // A user gesture is required. Do this before any sign-in work.
    await chrome.sidePanel.open({ windowId: browserWindowId });
    panelRead++;
    sidebarOpen = true;
    openedUntil = Date.now() + 3000;
    if (step === ACTIVATE && panelStatus) panelStatus.textContent = "";
  } catch {
    if ((step === OPEN || step === ACTIVATE) && panelStatus)
      panelStatus.textContent = "Select nextcard sync from the Extensions menu to open the sidebar.";
  } finally {
    panelOpening = false;
    if (sidebarOpen && step === OPEN) advanceFromOpen();
    else renderStep();
  }
}

async function refreshState() {
  if (refreshing) {
    refreshRequested = true;
    return;
  }
  refreshing = true;
  try {
    const auth: unknown = await chrome.runtime.sendMessage({
      type: "GET_AUTH_STATE",
    });
    signedIn =
      typeof auth === "object" &&
      auth !== null &&
      "token" in auth &&
      typeof auth.token === "string" &&
      auth.token.length > 0;
    try {
      pinned = (await chrome.action.getUserSettings()).isOnToolbar;
    } catch {
      // Pinning is optional, even in browsers that cannot report toolbar state.
    }
    await refreshPanelVisibility();
    const setupKey = signedIn && typeof auth === "object" && auth !== null &&
      "signedInAt" in auth && typeof auth.signedInAt === "string"
      ? getOffersSetupCompletedStorageKey({
          signedInAt: auth.signedInAt,
          email: "email" in auth && typeof auth.email === "string" ? auth.email : null,
        })
      : null;
    const stored = await chrome.storage.local.get(
      setupKey ? [OFFER_OPERATION_STORAGE_KEY, setupKey] : OFFER_OPERATION_STORAGE_KEY,
    );
    const snapshot = normalizeOfferOperationSnapshot(stored[OFFER_OPERATION_STORAGE_KEY]);
    const saved = Object.values(snapshot.history).find((operation) =>
      hasSavedActivations(operation) && Date.parse(operation.startedAt) >= guideStartedAt,
    );
    savedOffers = signedIn && Boolean(saved);
    const wasComplete = completed;
    completed = savedOffers || (step === ACTIVATE && Boolean(setupKey && stored[setupKey] === true));
    if (offersLink instanceof HTMLAnchorElement && saved && savedOffers) {
      offersLink.href = offersDashboardUrl(saved.scope?.memberId, saved.activatedMerchant, savedOfferActivation(saved));
    }
    if (completed) renderStep(!wasComplete);
    else if (step === PIN && pinned && !reviewingPin) goTo(signedIn ? ACTIVATE : SIGN_IN);
    else if (step === SIGN_IN && signedIn) goTo(ACTIVATE);
    else if (step === ACTIVATE && !signedIn) goTo(SIGN_IN);
    else renderStep();
  } catch {
    if (panelStatus)
      panelStatus.textContent =
        "Could not check setup progress. You can keep going in the extension.";
  } finally {
    refreshing = false;
    if (refreshRequested) {
      refreshRequested = false;
      void refreshState();
    }
  }
}

if (openButton instanceof HTMLButtonElement) {
  // Older Chromium variants don't expose the panel side. Keep the text
  // direction-neutral and default to the browser's usual right edge.
  const panel = chrome.sidePanel;
  if (panel && "getLayout" in panel && typeof panel.getLayout === "function") {
    void Promise.resolve(panel.getLayout()).then((layout: unknown) => {
      if (layout && typeof layout === "object" && "side" in layout) {
        setup?.classList.toggle("sidebar-left", layout.side === "left");
      }
    }).catch(() => {});
  }
  void chrome.windows
    .getCurrent()
    .then((browserWindow) => {
      if (browserWindow.id === undefined) throw new Error("Window unavailable");
      browserWindowId = browserWindow.id;
      renderStep();
      void refreshState();
    })
    .catch(() => {
      if (panelStatus) panelStatus.textContent = "Open nextcard sync from the Extensions menu in your browser.";
      renderStep();
      void refreshState();
    });

  openButton.addEventListener("click", () => {
    if (completed || step === PIN) return;
    void openPanel();
    if (step === SIGN_IN) {
      void chrome.runtime
        .sendMessage({ type: "SIGN_IN_NEXTCARD" })
        .then((response: unknown) => {
          if (
            typeof response !== "object" ||
            response === null ||
            !("ok" in response) ||
            response.ok !== true
          )
            throw new Error("Sign-in unavailable");
          if (step === SIGN_IN && panelStatus)
            panelStatus.textContent =
              "Finish signing in on the nextcard tab. We’ll bring you back here to continue.";
        })
        .catch(() => {
          if (step === SIGN_IN && panelStatus)
            panelStatus.textContent =
              "Could not start sign-in. Open the extension and select Sign in to nextcard.";
        });
    }
  });
}

offersLink?.addEventListener("click", (event) => {
  if (!(offersLink instanceof HTMLAnchorElement) || !savedOffers) return;
  event.preventDefault();
  void openDashboard(offersLink.href);
});
skipButton?.addEventListener("click", () => {
  if (step !== PIN || completed) return;
  pinSkipped = !pinned;
  reviewingPin = false;
  if (signedIn) void openPanel();
  goTo(signedIn ? ACTIVATE : SIGN_IN);
  void refreshState();
});
backButton?.addEventListener("click", () => {
  reviewingPin = pinned;
  pinSkipped = false;
  goTo(PIN);
});
const onStorageChanged = () => {
  void refreshState();
};
const onFocus = () => {
  void refreshState();
};
const onResize = () => {
  if (completed) return;
  if (step === OPEN || step === PIN) void refreshState();
  else void refreshPanelVisibility();
};
const onVisibilityChanged = () => {
  if (!document.hidden) void refreshState();
  else pointToExtensions(false);
};
function skipFromSidebar(message: unknown, sender: chrome.runtime.MessageSender) {
  if (step !== PIN || document.hidden || browserWindowId === undefined
    || sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("src/popup/popup.html")
    || !message || typeof message !== "object" || !("type" in message)
    || message.type !== "SKIP_SETUP_PIN" || !("windowId" in message)
    || message.windowId !== browserWindowId) return;
  skipButton?.click();
}
chrome.runtime.onMessage.addListener(skipFromSidebar);
chrome.storage.onChanged.addListener(onStorageChanged);
window.addEventListener("focus", onFocus);
window.addEventListener("resize", onResize);
document.addEventListener("visibilitychange", onVisibilityChanged);
window.addEventListener(
  "pagehide",
  () => {
    pointToExtensions(false);
    if (refreshTimer) clearInterval(refreshTimer);
    chrome.runtime.onMessage.removeListener(skipFromSidebar);
    chrome.storage.onChanged.removeListener(onStorageChanged);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("resize", onResize);
    document.removeEventListener("visibilitychange", onVisibilityChanged);
  },
  { once: true },
);
