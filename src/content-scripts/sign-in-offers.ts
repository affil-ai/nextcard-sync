import { isMfaPage } from "../lib/login-state-monitor";
import {
  cardSetKey, sameSession, verifiedSession, type DiscoveryIssuer, type ObservedCard, type VerifiedSession,
} from "../lib/offer-discovery";

// Login boundaries are shared across tabs by the worker. A route alone never
// proves ownership. Only an authenticated card listing can establish a binding.
function pageState(issuer: DiscoveryIssuer) {
  const path = (location.pathname + location.hash).toLowerCase();
  if (/\b(logout|signout|logoff|login|signin|signoff)\b/.test(path)
    || Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).some(input => input.offsetParent !== null)) return "login";
  if (isMfaPage()) return "challenge";
  const account = issuer === "amex"
    ? location.hostname === "global.americanexpress.com" && /^\/(dashboard|offers|rewards|card-benefits|account|activity|statements)(\/|#|$)/.test(path)
    : /^\/web\/auth\//.test(path);
  return account ? "account" : "other";
}

export function watchOfferSignIn<T extends { id: string }>(
  issuer: DiscoveryIssuer,
  listCards: () => Promise<T[]>,
  read: (current: () => Promise<boolean>, cards: T[]) => Promise<ObservedCard[] | null>,
  customer?: () => string | null,
) {
  let cached: { proof: VerifiedSession; cards: T[]; customer?: string | null } | undefined;
  async function session(refresh = false): Promise<VerifiedSession | null> {
    if (typeof window === "undefined" || window.top !== window || pageState(issuer) !== "account") return null;
    const token = generation;
    const id = customer?.();
    if (customer && !id) return null;
    const epoch: unknown = await chrome.runtime.sendMessage({ type: "OFFER_LOGIN_EPOCH", issuer });
    if (typeof epoch !== "string" || !epoch || token !== generation) return null;
    if (!refresh && cached && cached.proof.session === epoch && cached.customer === id) return cached.proof;
    const cards = await listCards();
    const key = await cardSetKey(issuer, cards.map(card => card.id));
    const login = id ? await cardSetKey(issuer, [id]) : key;
    if (!key || !login || token !== generation || id !== customer?.() || pageState(issuer) !== "account") return null;
    const proof = { issuer, login, cards: key, session: epoch };
    cached = { proof, cards, customer: id };
    return proof;
  }
  let generation = 0;
  const verify = async () => session(true);
  if (typeof window === "undefined" || window.top !== window) return verify;
  let prompt: HTMLElement | undefined;
  let promptId: string | undefined;
  function clear() {
    generation++;
    cached = undefined;
    prompt?.remove();
    prompt = undefined;
    promptId = undefined;
  }
  let previous: string | undefined;
  function notify() {
    const state = pageState(issuer);
    if (previous === state) return;
    previous = state;
    clear();
    if (state === "other") return;
    const type = state === "account" ? "OFFER_SIGN_IN" : "OFFER_LOGIN_BOUNDARY";
    void chrome.runtime.sendMessage({ type, issuer }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    if (message.type === "OFFER_SIGN_IN_PROOF" && message.issuer === issuer) {
      void session(message.refresh === true).then(reply).catch(() => reply(null));
      return true;
    }
    if (message.type === "STOP_SIGN_IN_OFFERS" || message.type === "HIDE_SIGN_IN_OFFERS" && message.id === promptId) {
      clear();
      return;
    }
    if (message.type !== "READ_SIGN_IN_OFFERS" && message.type !== "SHOW_SIGN_IN_OFFERS") return;
    const expected = verifiedSession.safeParse(message.session).data;
    if (expected?.issuer !== issuer) return;
    const token = generation;
    const current = async () => token === generation && sameSession(expected, await session()) && token === generation;
    void (async () => {
      if (!await current()) return null;
      if (message.type === "READ_SIGN_IN_OFFERS") {
        if (!cached) return null;
        const result = await read(current, cached.cards);
        if (!result || !sameSession(expected, await session(true))) return null;
        return await current() ? result : null;
      }
      if (typeof message.id !== "string" || !Number.isInteger(message.count) || message.count < 1 || !Number.isInteger(message.picks)
        || message.picks < 1 || message.picks > message.count || document.hidden) return null;
      prompt?.remove();
      promptId = message.id;
      prompt = showReminder(issuer, message.count, message.picks, review => {
        clear();
        void chrome.runtime.sendMessage({
          type: review ? "REVIEW_SIGN_IN_OFFERS" : "DISMISS_SIGN_IN_OFFERS", issuer, id: message.id,
        }).catch(() => {});
      });
      return true;
    })().then(reply).catch(() => reply(null));
    return true;
  });
  let timer = window.setInterval(notify, 2000);
  window.addEventListener("hashchange", notify);
  window.addEventListener("popstate", notify);
  window.addEventListener("pagehide", () => { window.clearInterval(timer); clear(); });
  window.addEventListener("pageshow", event => {
    if (event.persisted) {
      previous = undefined;
      timer = window.setInterval(notify, 2000);
      notify();
    }
  });
  notify();
  return verify;
}

function showReminder(issuer: DiscoveryIssuer, count: number, picks: number, close: (review: boolean) => void) {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = `
    :host{all:initial;position:fixed;bottom:20px;right:20px;max-width:calc(100% - 40px);z-index:2147483646}
    aside{font:14px/1.45 system-ui,sans-serif;color:#342019;background:white;padding:16px;border-radius:16px;
      border:1px solid #e7e2df;box-shadow:0 8px 30px #34201922;width:290px;max-width:100%;box-sizing:border-box}
    strong{font-size:16px}p{margin:5px 0 14px}
    button{color:inherit;font:600 13px/1.4 system-ui;cursor:pointer;padding:10px;border-radius:9px;background:white;border:0}
    button:first-of-type{background:#ffb55a;margin-right:6px}
    button:hover{box-shadow:inset 0 0 0 1px #915000}
  `;
  const panel = document.createElement("aside");
  panel.setAttribute("aria-label", "nextcard offers");
  panel.setAttribute("aria-live", "polite");
  const title = document.createElement("strong");
  title.textContent = count + " new " + (issuer === "amex" ? "Amex" : "Chase") + (count === 1 ? " offer" : " offers");
  const text = document.createElement("p");
  text.textContent = picks === 1 ? "Includes a nextcard pick." : "Includes " + picks + " nextcard picks.";
  const review = document.createElement("button");
  review.type = "button";
  review.textContent = "Review offers";
  review.onclick = () => close(true);
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "Maybe later";
  dismiss.onclick = () => close(false);
  panel.onkeydown = event => { if (event.key === "Escape") close(false); };
  panel.append(title, text, review, dismiss);
  shadow.append(style, panel);
  document.body.append(host);
  return host;
}
