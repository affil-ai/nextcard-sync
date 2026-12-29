import { hideOverlay, showOverlay, updateOverlayProgress } from "../lib/overlay";

function readBonusPage() {
  if (location.origin !== "https://card.discover.com" ||
      !/^\/web\/rewards\/5percent(?:\/|$)/i.test(location.pathname)) return "unknown";
  const page = document.querySelector<HTMLElement>("main, [role=main]") ?? document.body;
  const text = page.innerText ?? page.textContent ?? "";
  if (/technical difficulties|temporarily unavailable|unable to process|something went wrong/i.test(text)) return "unavailable";

  const activate = [...page.querySelectorAll("button, a, [role=button]")].find((el) => {
    if (!(el instanceof HTMLElement) || el.matches(":disabled, [aria-disabled=true]")
        || el.closest("[hidden], [aria-hidden=true]") || el.checkVisibility?.() === false) return false;
    const label = (el.textContent?.trim() || el.getAttribute("aria-label") || "").replace(/\s+/g, " ");
    return /^activate now$/i.test(label)
      || (el.matches("button.activate-btn[data-testid='dfs-react-ui__button']") && /^activate\b/i.test(label));
  });
  if (activate instanceof HTMLElement) return activate;

  // An FAQ like "If you've activated…" and a missing button are not proof.
  // Require a positive status at the start of a line or sentence.
  const confirmation = /^(?:you(?:'|’)ve (?:successfully )?activated|you (?:have )?(?:already )?(?:successfully )?activated|you(?:'|’)re (?:now |already )?activated|(?:your )?(?:quarterly )?(?:5% (?:cashback )?)?(?:bonus|category|categories) (?:is |are |has been |have been )?(?:now |already )?activated|activation (?:confirmed|successful|complete))\b/i;
  if (text.split(/[.!?\n]+/).some((line) => confirmation.test(line.trim().replace(/\s+/g, " ")))) return "active";
  return "unknown";
}

async function waitForBonusPage(submitted: boolean) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = readBonusPage();
    if (result === "active" || result === "unavailable" || (!submitted && result instanceof HTMLElement)) return result;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return "unknown";
}

async function activateBonus() {
  showOverlay("extracting");
  updateOverlayProgress("Checking your quarterly bonus…");
  const first = await waitForBonusPage(false);
  const submitted = first instanceof HTMLElement;
  if (submitted) {
    updateOverlayProgress("Waiting for Discover to confirm…");
    first.click();
  }
  const outcome = submitted ? await waitForBonusPage(true) : first;
  if (outcome === "active") {
    hideOverlay("done");
    return { success: true, alreadyActive: !submitted };
  }
  hideOverlay("error");
  return {
    success: false,
    error: outcome === "unavailable"
      ? "Discover is having technical difficulties. Check your bonus on Discover before trying again."
      : "We couldn’t confirm activation. Check the quarterly bonus in your Discover account.",
  };
}

let pending: ReturnType<typeof activateBonus> | undefined;
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== "DISCOVER_BONUS_ACTIVATE") return;
  pending ??= activateBonus().catch(() => {
    hideOverlay("error");
    return { success: false, error: "Check your bonus on Discover. We couldn’t verify it." };
  }).finally(() => { pending = undefined; });
  void pending.then(sendResponse);
  return true;
});
