import { z } from "zod";
import { getAuth, getAuthGeneration } from "../lib/auth";
import {
  getCurrentHouseholdOperationScope, getSelectedHouseholdMember, getStoredHouseholdContext,
  isLegacyHouseholdOperationMode,
} from "../lib/household-context";
import {
  cardSetKey, availableOffers, discoveryChoice, discoveryIssuer, discoveryKeyPrefix, newOfferReminder,
  observedCard, sameSession, verifiedSession,
  type Availability, type DiscoveryChoice, type DiscoveryIssuer, type DiscoverySettings, type VerifiedSession,
} from "../lib/offer-discovery";
import type { OfferOperationCard, OfferOperationState } from "../lib/offer-operation";
import type { OfferEvidence } from "../lib/offer-selection";
import { saveAutomaticOffers } from "../lib/sync-offers-to-nextcard";
import type { OfferOperationStore } from "./offer-operation-store";

const preference = z.object({
  asked: z.boolean(),
  binding: z.string().optional(),
  seen: z.array(z.string()).optional(),
  available: z.number().optional(),
  checkedAt: z.number().optional(),
});
const reminders = z.object({ muted: z.boolean(), lastShown: z.number().optional() });
const prompt = z.object({ tabId: z.number(), id: z.string(), proof: z.string() });
const promptKey = (issuer: DiscoveryIssuer) => discoveryKeyPrefix + "notice:" + issuer;

async function digest(parts: string[]) {
  const data = new TextEncoder().encode(JSON.stringify(parts));
  const bytes = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

async function profile() {
  const generation = getAuthGeneration();
  const context = await getStoredHouseholdContext();
  if (!context || !context.accountScopeId || !await getAuth()) return;
  const member = await getSelectedHouseholdMember(context);
  if (!member || (!member.isPrimary && (!context.capabilities.memberOfferWrites
    || !context.capabilities.memberOfferReads))) return;
  const scope = await getCurrentHouseholdOperationScope();
  if (!scope && (!member.isPrimary || !await isLegacyHouseholdOperationMode())) return;
  if (scope && (scope.accountScopeId !== context.accountScopeId || scope.memberId !== member.id
    || scope.memberLifecycleVersion !== member.lifecycleVersion || scope.contextRevision !== context.contextRevision)) return;
  const key = discoveryKeyPrefix + await digest([context.accountScopeId, member.id,
    String(member.lifecycleVersion)]);
  const version = await digest([key, context.contextRevision, String(generation)]);
  if (getAuthGeneration() !== generation) return;
  return { key, version, scope };
}

async function loadBank(key: string) {
  const result = preference.safeParse((await chrome.storage.local.get(key))[key]);
  return result.success ? result.data : preference.parse({ asked: false });
}

async function loadReminders(key: string) {
  const result = reminders.safeParse((await chrome.storage.local.get(key))[key]);
  return result.success ? result.data : reminders.parse({ muted: false });
}

function tabIsBank(issuer: DiscoveryIssuer, sender: chrome.runtime.MessageSender) {
  if (sender.id !== chrome.runtime.id || sender.tab?.id == null || sender.frameId !== 0) return false;
  return issuer === "amex"
    ? sender.origin === "https://global.americanexpress.com" || sender.origin === "https://www.americanexpress.com"
    : /^https:\/\/secure(?:0[1357]a)?\.chase\.com$/.test(sender.origin ?? "");
}

async function getSession(tabId: number, issuer: DiscoveryIssuer, refresh = false) {
  const result = verifiedSession.safeParse(await chrome.tabs.sendMessage(tabId,
    { type: "OFFER_SIGN_IN_PROOF", issuer, refresh }).catch(() => null));
  return result.success && result.data.issuer === issuer ? result.data : null;
}

async function offerKeys(active: ReadonlyMap<string, boolean>) {
  const keys = await Promise.all(Array.from(active, async ([id, pick]): Promise<[string, boolean]> =>
    [await digest([id]), pick]));
  return new Map(keys);
}

export function createSignInOffers(store: OfferOperationStore, refreshOffers?: () => Promise<void>) {
  // Only the service worker owns preferences. Serialize short state changes,
  // never hold the lock over network I/O or a member's revocation.
  let queue = Promise.resolve();
  function ordered<T>(op: () => Promise<T>): Promise<T> {
    const pending = queue.then(op);
    queue = pending.then(() => {}, () => {});
    return pending;
  }
  const running = new Map<DiscoveryIssuer, AbortController>();
  const waiting = new Map<DiscoveryIssuer, number>();

  // Chrome can suspend the worker while a reminder is still on screen. Keep
  // only a single-use receipt in session storage, never the bank's identifiers.
  async function takePrompt(issuer: DiscoveryIssuer, id?: string) {
    const key = promptKey(issuer);
    const notice = prompt.safeParse((await chrome.storage.session.get(key))[key]).data;
    if (!notice || id !== undefined && notice.id !== id) return;
    await chrome.storage.session.remove(key);
    return notice;
  }

  function clearPrompt(issuer?: DiscoveryIssuer) {
    for (const bank of issuer ? [issuer] : discoveryIssuer.options) {
      void ordered(() => takePrompt(bank)).then(notice => {
        if (notice) return chrome.tabs.sendMessage(notice.tabId, { type: "HIDE_SIGN_IN_OFFERS", id: notice.id });
      }).catch(() => {});
    }
  }

  function interrupt(issuer?: DiscoveryIssuer) {
    if (issuer) waiting.delete(issuer);
    else waiting.clear();
    for (const [bank, controller] of running) if (!issuer || issuer === bank) controller.abort();
    clearPrompt(issuer);
  }

  async function settings(): Promise<DiscoverySettings | null> {
    const owner = await profile();
    if (!owner) return null;
    const prefs = await loadReminders(owner.key);
    const banks = await Promise.all(discoveryIssuer.options.map(async issuer => {
      const bank = await loadBank(owner.key + issuer);
      return { issuer, asked: bank.asked, supported: true, enabled: Boolean(bank.binding),
        available: bank.available, checkedAt: bank.checkedAt };
    }));
    return { profile: owner.version, muted: prefs.muted, banks };
  }

  async function change(message: Record<string, unknown>) {
    const owner = await profile();
    if (!owner || message.profile !== owner.version) return null;
    const issuer = discoveryIssuer.safeParse(message.issuer);
    if (issuer.success) interrupt(issuer.data);
    else if (message.muted === true) clearPrompt();
    await ordered(async () => {
      if ((await profile())?.version !== owner.version) return;
      if (issuer.success) {
        // Re-enabling always goes through a manual check that proves the login.
        await chrome.storage.local.set({ [owner.key + issuer.data]: { asked: true } });
      } else if (typeof message.muted === "boolean") {
        const prefs = await loadReminders(owner.key);
        await chrome.storage.local.set({ [owner.key]: { ...prefs, muted: message.muted } });
      }
    });
    return settings();
  }

  async function binding(session: VerifiedSession) {
    return digest([session.issuer, session.login, session.cards]);
  }

  async function claim(session: VerifiedSession, version: string) {
    const key = discoveryKeyPrefix + await digest([version, session.issuer, session.login, session.session]);
    if ((await chrome.storage.session.get(key))[key]) return false;
    await chrome.storage.session.set({ [key]: true });
    return true;
  }

  // Consent applies only to the login observed on BOTH sides of the manual
  // check. In particular a change of profile cannot repurpose a pending opt-in.
  async function manualCheck(issuer: DiscoveryIssuer, tabId: number, choice?: DiscoveryChoice) {
    interrupt(issuer);
    const owner = await profile();
    if (!owner || (choice && owner.version !== choice.profile)) return;
    const key = owner.key + issuer;
    const bank = await loadBank(key);
    if (choice?.enabled === false) {
      await change({ profile: owner.version, issuer });
      return;
    }
    if (!bank.binding && !choice?.enabled) return;
    const before = await getSession(tabId, issuer, true);
    if (!before) return;
    const proof = await binding(before);
    if (bank.binding && bank.binding !== proof) return;
    return async (cards: OfferOperationCard[]) => {
      if (!cards.length || cards.some(c => c.countStatus !== "complete" || !c.offers || c.availableCount !== c.offers.length)) return;
      if (!sameSession(before, await getSession(tabId, issuer, true))
        || before.cards !== await cardSetKey(issuer, cards.map(c => c.key))) return;
      const ids = await offerKeys(availableOffers(issuer, cards.flatMap(c =>
        (c.offers ?? []).map(o => ({ id: o.id, cardKey: c.key, status: "detected", isNextcardPick: false })))));
      return ordered(async () => {
        const latest = await loadBank(key);
        if ((await profile())?.version !== owner.version || latest.binding !== bank.binding || latest.asked !== bank.asked) return;
        const registered = await chrome.storage.local.get(null);
        for (const [other, data] of Object.entries(registered)) {
          if (other !== key && other.startsWith(discoveryKeyPrefix)
            && preference.safeParse(data).data?.binding === proof) return;
        }
        await claim(before, owner.key);
        await chrome.storage.local.set({ [key]: { asked: true, binding: proof, checkedAt: Date.now(),
          seen: Array.from(new Set([...(latest.seen ?? []), ...ids.keys()])), available: ids.size } });
      });
    };
  }

  async function signedIn(issuer: DiscoveryIssuer, tabId: number) {
    if (running.has(issuer)) {
      // Coalesce redirect bursts, but do not lose a real second sign-in that
      // completes while the original listing is still in flight.
      waiting.set(issuer, tabId);
      return;
    }
    const controller = new AbortController();
    running.set(issuer, controller);
    try {
      const owner = await profile();
      if (!owner) return;
      const key = owner.key + issuer;
      const bank = await loadBank(key);
      if (!bank.binding || (await store.getSnapshot()).active) return;
      const session = await getSession(tabId, issuer, true);
      if (!session || await binding(session) !== bank.binding) return;
      const current = async () => !controller.signal.aborted
        && (await profile())?.version === owner.version
        && !(await store.getSnapshot()).active
        && (await loadBank(key)).binding === bank.binding
        && sameSession(session, await getSession(tabId, issuer))
        && !controller.signal.aborted;
      if (!await current() || !await claim(session, owner.key) || !await current()) return;
      const now = Date.now();
      const capturedAt = new Date(now).toISOString();
      controller.signal.addEventListener("abort", () => {
        void chrome.tabs.sendMessage(tabId, { type: "STOP_SIGN_IN_OFFERS" }).catch(() => {});
      }, { once: true });
      const response: unknown = await chrome.tabs.sendMessage(tabId, { type: "READ_SIGN_IN_OFFERS", session });
      const parsed = z.array(observedCard).min(1).safeParse(response);
      if (!parsed.success || !await current()) return;
      const cardIds = parsed.data.map(c => c.id);
      if (new Set(cardIds).size !== cardIds.length || cardIds.length > 100
        || parsed.data.some(c => new Set(c.offers.map(o => o.issuerOfferId)).size !== c.offers.length)
        || session.cards !== await cardSetKey(issuer, cardIds) || !await current()) return;
      const observations: Availability[] = [];
      // An Amex enrollment consumes the matching offer for the entire login.
      // Do not post a conflicting available row if a sibling card still lists it.
      const enrolled = new Set(issuer === "amex" ? parsed.data.flatMap(card => card.offers
        .filter(offer => offer.status === "enrolled").map(offer => offer.issuerOfferId)) : []);
      for (const card of parsed.data) {
        const eligible = card.offers.filter(offer => offer.status === "enrolled" || !enrolled.has(offer.issuerOfferId));
        const evidence = new Map<string, OfferEvidence>();
        const saved = await saveAutomaticOffers({
          issuer, scope: owner.scope, issuerCardId: card.id, issuerCardName: card.name,
          issuerCardLastDigits: card.lastDigits, accountCardIds: cardIds,
          offers: eligible.map(o => ({ ...o, detectedAt: capturedAt })),
          snapshot: { complete: true, capturedAt, observedIssuerOfferIds: card.offers.map(o => o.issuerOfferId) },
        }, evidence, { current, signal: controller.signal });
        if (!saved) return;
        for (const offer of eligible) observations.push({
          cardKey: card.id, id: offer.issuerOfferId, status: offer.status,
          isNextcardPick: evidence.get(offer.issuerOfferId)?.isNextcardPick === true,
        });
      }
      const available = await offerKeys(availableOffers(issuer, observations));
      if (!await current()) return;
      const notice = await ordered(async () => {
        const prefs = await loadReminders(owner.key);
        const latest = await loadBank(key);
        if (controller.signal.aborted || (await profile())?.version !== owner.version
          || latest.binding !== bank.binding || (latest.checkedAt ?? 0) >= now) return;
        const known = new Set(latest.seen);
        const notify = newOfferReminder(latest.seen ? known : undefined, available, { ...prefs, now });
        for (const id of available.keys()) known.add(id);
        await chrome.storage.local.set({
          [key]: { ...latest, seen: [...known], available: available.size, checkedAt: now },
          ...(notify ? { [owner.key]: { ...prefs, lastShown: now } } : {}),
        });
        return notify;
      });
      if (!await current()) return;
      void refreshOffers?.().catch(() => {});
      if (notice && !(await loadReminders(owner.key)).muted) {
        const id = crypto.randomUUID();
        const proof = await digest([owner.key, session.login, session.session, id]);
        await ordered(async () => {
          if (controller.signal.aborted || (await loadReminders(owner.key)).muted) return;
          await chrome.storage.session.set({ [promptKey(issuer)]: { tabId, id, proof } });
        });
        if (!await current() || (await loadReminders(owner.key)).muted) return;
        const shown = await chrome.tabs.sendMessage(tabId, { type: "SHOW_SIGN_IN_OFFERS", session, id, ...notice }).catch(() => false);
        if (shown !== true) await ordered(() => takePrompt(issuer, id));
      }
    } finally {
      running.delete(issuer);
      const next = waiting.get(issuer);
      waiting.delete(issuer);
      if (next !== undefined) await signedIn(issuer, next);
    }
  }

  async function review(tabId: number, issuer: DiscoveryIssuer, id: string, start: (issuer: DiscoveryIssuer) => Promise<unknown>) {
    const notice = await ordered(() => takePrompt(issuer, id));
    if (!notice || notice.tabId !== tabId) return;
    const owner = await profile();
    const session = await getSession(tabId, issuer, true);
    if (!owner || !session || notice.proof !== await digest([owner.key, session.login, session.session, id])
      || (await loadReminders(owner.key)).muted
      || (await loadBank(owner.key + issuer)).binding !== await binding(session)
      || (await profile())?.version !== owner.version || (await store.getSnapshot()).active) return;
    await chrome.storage.local.set({ pendingDestination: "offers" });
    return start(issuer);
  }

  function onPhaseChange(state: OfferOperationState) {
    interrupt();
    if (state.phase === "adding" && discoveryIssuer.safeParse(state.issuer).success) {
      void ordered(async () => {
        const owner = await profile();
        if (!owner) return;
        const key = owner.key + state.issuer;
        const bank = await loadBank(key);
        if (bank.binding) await chrome.storage.local.set({ [key]: { ...bank, available: undefined } });
      });
    }
  }

  function handle(message: Record<string, unknown>, sender: chrome.runtime.MessageSender,
    start: (issuer: DiscoveryIssuer) => Promise<unknown>) {
    if (sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL("src/popup/popup.html")) {
      if (message.type === "GET_OFFER_DISCOVERY") return settings();
      if (message.type === "SET_OFFER_DISCOVERY") return change(message);
    }
    const bank = discoveryIssuer.safeParse(message.issuer);
    const tabId = sender.tab?.id;
    if (!bank.success || tabId == null || !tabIsBank(bank.data, sender)) return;
    // Shared browser-session generation survives worker suspension and redirects.
    // Never read or persist a bank session token. Login/MFA invalidates old tabs.
    const epochKey = discoveryKeyPrefix + "epoch:" + bank.data;
    if (message.type === "OFFER_LOGIN_BOUNDARY") {
      interrupt(bank.data);
      return ordered(() => chrome.storage.session.remove(epochKey));
    }
    if (message.type === "OFFER_LOGIN_EPOCH") return ordered(async () => {
      const previous = (await chrome.storage.session.get(epochKey))[epochKey];
      if (typeof previous === "string") return previous;
      const epoch = crypto.randomUUID();
      await chrome.storage.session.set({ [epochKey]: epoch });
      return epoch;
    });
    if (message.type === "OFFER_SIGN_IN") return signedIn(bank.data, tabId);
    const id = message.id;
    if (typeof id !== "string" || !id) return;
    const issuer = bank.data;
    if (message.type === "DISMISS_SIGN_IN_OFFERS") return ordered(async () => { await takePrompt(issuer, id); });
    if (message.type === "REVIEW_SIGN_IN_OFFERS") {
      // Chrome requires the panel open call in the click's event turn.
      if (sender.tab?.windowId === undefined) return;
      const opened = chrome.sidePanel.open({ windowId: sender.tab.windowId });
      return opened.then(() => review(tabId, issuer, id, start));
    }
  }

  return { manualCheck, interrupt, onPhaseChange, handle };
}

export type SignInOffers = ReturnType<typeof createSignInOffers>;
export function readDiscoveryChoice(value: unknown) {
  return discoveryChoice.safeParse(value).data;
}
