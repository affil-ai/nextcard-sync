import { z } from "zod";
import { isMfaPage, pageLoginState } from "../lib/login-state-monitor";
import { showOverlay, removeOverlay, updateOverlayProgress } from "../lib/overlay";

const operationSchema = z.object({
  provider: z.string(),
  kind: z.enum(["rewards", "offers", "bofa"]),
  operationId: z.string(),
  status: z.enum(["account_check", "waiting_for_login", "mfa_challenge", "extracting"]),
  progressMessage: z.string().nullish(),
});
let showing = false;
let pending = false;
let suspended = false;

// The worker binds the banner to this tab and run, never just an issuer name.
// Polling also covers existing tabs and login redirects whose scraper loads late.
async function refresh() {
  if (pending) return;
  pending = true;
  try {
    const response: unknown = await chrome.runtime.sendMessage({ type: "GET_PAGE_OVERLAY_STATUS" });
    if (suspended) return;
    const result = operationSchema.safeParse(response);
    if (!result.success) {
      if (showing) removeOverlay();
      showing = false;
      return;
    }
    const { provider, kind, operationId, status, progressMessage } = result.data;
    const login = kind === "rewards" ? pageLoginState(provider) : undefined;
    let pageStatus = status;
    if (status !== "account_check") {
      if (login === "mfa_challenge" || (status === "waiting_for_login" && isMfaPage())) {
        pageStatus = "mfa_challenge";
      } else if (login === "logged_out" || (provider === "hyatt" && login === "unknown")) {
        pageStatus = "waiting_for_login";
      }
    }
    showOverlay(pageStatus, { provider, kind, operationId });
    if (pageStatus === "extracting" && progressMessage) updateOverlayProgress(progressMessage);
    showing = true;
  } catch {
    // A transient worker disconnect should not erase a useful sign-in prompt.
  } finally {
    pending = false;
  }
}
function start() {
  suspended = false;
  void refresh();
  return setInterval(() => { void refresh(); }, 1_000);
}
let timer = start();
window.addEventListener("pagehide", () => {
  suspended = true;
  clearInterval(timer);
  if (showing) removeOverlay();
  showing = false;
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted && suspended) timer = start();
});
