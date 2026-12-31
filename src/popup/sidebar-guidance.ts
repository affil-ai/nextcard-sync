import { WELCOME_PAGE_PATH } from "../lib/welcome";
import type { PageOverlayOperation } from "../lib/overlay";

type Operation = Pick<PageOverlayOperation, "kind" | "provider" | "operationId">;

// Request a fresh acknowledgement instead of persisting an "open" flag.
// Chrome can destroy a side panel without sending a final lifecycle event.
export function listenForGuidance(isGuiding: (operation: Operation) => boolean) {
  let windowId: number | undefined;
  let guideTab: number | undefined;
  const cue = document.getElementById("setupPinCue");
  void chrome.windows?.getCurrent().then((current) => {
    windowId = current.id;
  }).catch(() => {});

  function clearCue(tabId: number) {
    if (guideTab !== tabId || !cue) return;
    guideTab = undefined;
    cue.hidden = true;
  }
  document.getElementById("skipSidebarPin")?.addEventListener("click", () => {
    if (guideTab === undefined || windowId === undefined || cue?.hidden) return;
    void chrome.runtime.sendMessage({ type: "SKIP_SETUP_PIN", windowId }).catch(() => {});
    clearCue(guideTab);
  });
  chrome.tabs?.onUpdated?.addListener((id, change) => {
    if (change.url && change.url !== chrome.runtime.getURL(WELCOME_PAGE_PATH)) clearCue(id);
  });
  chrome.tabs?.onRemoved?.addListener(clearCue);
  chrome.tabs?.onActivated?.addListener((active) => {
    if (guideTab !== undefined && active.windowId === windowId && active.tabId !== guideTab) clearCue(guideTab);
  });
  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (!sender || windowId === undefined || !message || typeof message !== "object" || !("type" in message)
      || sender.id !== chrome.runtime.id) return false;
    if ((message.type === "IS_SETUP_PANEL_OPEN" || message.type === "SETUP_PIN_CUE")
      && sender.url === chrome.runtime.getURL(WELCOME_PAGE_PATH)
      && sender.tab?.windowId === windowId && sender.tab.id !== undefined) {
      if (message.type === "IS_SETUP_PANEL_OPEN") {
        if (!document.hidden) respond(true);
        return false;
      }
      if (!cue || !("show" in message)) return false;
      if (message.show === true && sender.tab.active && !document.hidden) {
        guideTab = sender.tab.id;
        cue.hidden = false;
        respond(true);
      } else clearCue(sender.tab.id);
    }
    if (message.type === "IS_SIDEBAR_GUIDING" && !sender.tab && !document.hidden
      && "windowId" in message && message.windowId === windowId
      && "provider" in message && typeof message.provider === "string"
      && "operationId" in message && typeof message.operationId === "string"
      && "kind" in message && (message.kind === "offers" || message.kind === "rewards" || message.kind === "bofa")
      && isGuiding({ kind: message.kind, operationId: message.operationId, provider: message.provider })) {
      respond(true);
    }
    return false;
  });
}
