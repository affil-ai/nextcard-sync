import { readOfferSelection, selectEligibleOffers } from "../lib/offer-selection";
import { readOfferContent } from "../lib/offer-content";
/**
 * Citi Offers — discover cards and enroll all eligible merchant offers.
 *
 * All Citi API calls go through the service worker's executeScript (MAIN world)
 * because Citi's API requires same-origin context with session cookies.
 * Auth headers are built from Citi cookies read via document.cookie in MAIN world.
 */

// ── Types ──────────────────────────────────────────────────

interface CitiCard {
  accountId: string;
  name: string;
  lastDigits: string | null;
  displayAccountNumber: string | null;
}

interface CitiOffer {
  offerId: string;
  name: string;
  enrolled: boolean;
  offerTitle: string | null;
  offerDiscountType: string | null;
  merchantCategory: string | null;
  offerEndDate: string | null;
  redemptionType: string | null;
  merchantImageUrl: string | null;
  detailsText?: string;
  termsText?: string;
  merchantUrl?: string;
}

// ── Helpers ────────────────────────────────────────────────

class CitiReadError extends Error {
  constructor(readonly code: "session_expired" | "request_failed" | "invalid_response") {
    super(code === "session_expired" ? "Sign in to Citi again, then check offers."
      : code === "invalid_response" ? "Citi returned an unexpected response. Check again."
      : "Citi could not return your offers. Check again.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Use the requesting tab's Citi session. Never treat a failed read as an empty listing. */
function citiFetch(url: string, method: string, body: string | null): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ status: 0, data: null }), 30_000);
    chrome.runtime.sendMessage(
      { type: "CITI_OFFERS_FETCH", url, method, body },
      (resp: unknown) => {
        clearTimeout(timeout);
        if (chrome.runtime.lastError || !isRecord(resp) || typeof resp.status !== "number") {
          resolve({ status: 0, data: null });
        } else {
          resolve({ status: resp.status, data: resp.data });
        }
      },
    );
  });
}

function readCitiResponse(resp: { status: number; data: unknown }): Record<string, unknown> {
  if (resp.status === 401 || resp.status === 403) throw new CitiReadError("session_expired");
  if (resp.status !== 200) throw new CitiReadError("request_failed");
  if (!isRecord(resp.data)) throw new CitiReadError("invalid_response");
  return resp.data;
}

// ── Card Discovery ─────────────────────────────────────────

async function discoverCards(): Promise<CitiCard[]> {
  const resp = await citiFetch(
    "https://online.citi.com/gcgapi/prod/public/v1/v2/digital/customers/dashboardTiles/accountDetails",
    "GET",
    null,
  );

  const data = readCitiResponse(resp);
  const creditCard = data.creditCardAccount;
  if (!isRecord(creditCard) || !Array.isArray(creditCard.accountDetails)) {
    throw new CitiReadError("invalid_response");
  }
  const accounts: Record<string, unknown>[] = [];
  for (const account of creditCard.accountDetails) {
    if (!isRecord(account) || typeof account.accountStatus !== "string"
      || typeof account.accountId !== "string" || !account.accountId) {
      throw new CitiReadError("invalid_response");
    }
    accounts.push(account);
  }

  return accounts
    .filter((a) => {
      // Log why cards are filtered out
      return a.accountStatus === "ACTIVE";
    })
    .map((a) => ({
      accountId: (a.accountId ?? "") as string,
      name: (a.productName ?? a.accountName ?? "Unknown Card") as string,
      lastDigits: (a.displayAccountNumber ?? null) as string | null,
      displayAccountNumber: (a.displayAccountNumber ?? null) as string | null,
    }));
}

// ── Offer Listing ──────────────────────────────────────────

async function listOffers(accountId: string): Promise<CitiOffer[]> {
  const resp = await citiFetch(
    "https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/merchantOffers/retrieve",
    "POST",
    JSON.stringify({ accountId }),
  );

  const data = readCitiResponse(resp);
  if (!Array.isArray(data.merchantOffers)) throw new CitiReadError("invalid_response");
  const merchantOffers = data.merchantOffers;

  // Flatten offers from all categories, deduplicate by offerId
  const seen = new Set<string>();
  const offers: CitiOffer[] = [];

  for (const group of merchantOffers) {
    if (!isRecord(group) || !Array.isArray(group.offers)) throw new CitiReadError("invalid_response");
    for (const o of group.offers) {
      if (!isRecord(o) || typeof o.offerId !== "string" || !o.offerId) {
        throw new CitiReadError("invalid_response");
      }
      const offerId = o.offerId;
      if (seen.has(offerId)) continue;
      seen.add(offerId);
      offers.push({
        offerId,
        name: (o.merchantName ?? o.offerTitle ?? "Unknown") as string,
        enrolled: (o.enrollmentStatus === "ENROLLED") || (o.enrolled === true) || (o.offerStatus === "ENROLLED"),
        offerTitle: (o.offerTitle ?? null) as string | null,
        offerDiscountType: (o.offerDiscountType ?? null) as string | null,
        merchantCategory: (o.merchantCategory ?? null) as string | null,
        offerEndDate: (o.offerEndDate ?? null) as string | null,
        redemptionType: (o.redemptionType ?? null) as string | null,
        merchantImageUrl: (o.merchantImageURL ?? null) as string | null,
      });
    }
  }

  return offers;
}

// Citi's listing omits restrictions. Fetch offerDetails separately, keeping
// failed enrichment optional and scoped to the card that supplied the offer.
type CitiOfferContent = Pick<CitiOffer, "detailsText" | "termsText" | "merchantUrl">;
const offerContentCache = new Map<string, { capturedAt: number; content: CitiOfferContent }>();
const pendingOfferContent = new Map<string, Promise<CitiOfferContent | null>>();
let activeDetailRequests = 0;
const detailRequestWaiters: Array<() => void> = [];

async function withDetailRequestSlot(read: () => Promise<CitiOfferContent | null>, isActive: () => boolean) {
  if (activeDetailRequests >= 3) await new Promise<void>(resolve => detailRequestWaiters.push(resolve));
  else activeDetailRequests++;
  try {
    return isActive() ? await read() : null;
  } finally {
    const next = detailRequestWaiters.shift();
    if (next) next();
    else activeDetailRequests--;
  }
}

async function readOfferDetails(accountId: string, offerId: string): Promise<CitiOfferContent | null> {
  const response = await citiFetch(
    "https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/geolocation/merchantOffers/offerDetails",
    "POST",
    JSON.stringify({ accountId, offerId }),
  );
  const details = readCitiResponse(response).MerchantOfferDetails;
  if (!isRecord(details) || details.offerId !== offerId || !Array.isArray(details.merchantOfferText)) return null;
  const texts = details.merchantOfferText.filter(isRecord);
  const text = texts.find(text => text.languagePreference === "ENGLISH")
    ?? texts.find(text => text.languagePreference == null);
  if (!text) return null;
  const description = [readOfferContent(text.offerDescription), readOfferContent(text.offerLongDescription)]
    .filter((value): value is string => value !== undefined);
  const detailsText = [...new Set(description)].join("\n\n") || undefined;
  const termsText = readOfferContent(text.termsAndConditionsText);
  let merchantUrl: string | undefined;
  if (typeof details.websiteUrl === "string") {
    try {
      const url = new URL(details.websiteUrl);
      if (url.protocol === "https:" || url.protocol === "http:") merchantUrl = url.href;
    } catch { /* An invalid merchant URL must not discard valid offer text. */ }
  }
  return { detailsText, termsText, merchantUrl };
}

async function enrichOfferContent(
  entries: Array<{ card: CitiCard; offers: CitiOffer[] }>,
  isActive: () => boolean,
) {
  const queue = entries.flatMap(({ card, offers }) => offers.map(offer => ({ accountId: card.accountId, offer })));
  const unavailableAccounts = new Set<string>();
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < queue.length && isActive()) {
      const { accountId, offer } = queue[next++];
      const key = JSON.stringify([accountId, offer.offerId, offer.offerTitle, offer.offerEndDate]);
      const cached = offerContentCache.get(key);
      let content = cached && Date.now() - cached.capturedAt < 5 * 60_000 ? cached.content : null;
      if (!content) {
        if (unavailableAccounts.has(accountId)) continue;
        let pending = pendingOfferContent.get(key);
        if (!pending) {
          pending = withDetailRequestSlot(() => readOfferDetails(accountId, offer.offerId), isActive).catch((error: unknown) => {
            // Do not issue hundreds more detail reads after an expired session,
            // rate limit, or issuer outage. The listing remains usable.
            if (error instanceof CitiReadError) unavailableAccounts.add(accountId);
            return null;
          });
          pendingOfferContent.set(key, pending);
        }
        content = await pending;
        pendingOfferContent.delete(key);
        // Failed reads and descriptions without terms remain retryable.
        if (content?.termsText) offerContentCache.set(key, { capturedAt: Date.now(), content });
      }
      if (content && isActive()) Object.assign(offer, content);
    }
  }));
}

function toSyncOffer(offer: CitiOffer) {
  const amountMatch = offer.offerTitle?.match(/(\$?\d+(?:\.\d+)?)\s*%?\s*Back/i);
  const rewardType = offer.offerDiscountType === "PERCENTAGE" || offer.offerTitle?.includes("%")
    ? "percentage" : offer.offerDiscountType === "ABSOLUTE" ? "flat_cash" : null;
  const redemptionChannel = offer.redemptionType === "Online" ? "online"
    : offer.redemptionType === "Online_instore" ? "both" : offer.redemptionType ? "in_store" : null;
  return {
    issuerOfferId: offer.offerId,
    merchantName: offer.name,
    offerValue: offer.offerTitle,
    detailsText: offer.detailsText,
    termsText: offer.termsText,
    category: offer.merchantCategory,
    expirationDate: offer.offerEndDate,
    rewardType,
    rewardAmount: amountMatch ? parseFloat(amountMatch[1].replace("$", "")) : null,
    rewardCurrency: "cash",
    maxReward: null,
    minSpend: null,
    merchantUrl: offer.merchantUrl ?? (offer.name.includes(".") ? offer.name : null),
    merchantLogoUrl: offer.merchantImageUrl,
    redemptionChannel,
  };
}

function publishDetectedOffers(entries: Array<{ card: CitiCard; offers: CitiOffer[] }>, runId: string | null, detailsUpdated = false) {
  for (const { card, offers } of entries) {
    if (!offers.length) continue;
    chrome.runtime.sendMessage({
      type: "CITI_OFFERS_DETECTED", runId, accountId: card.accountId,
      cardName: card.name, cardLastDigits: card.lastDigits,
      detectedOffers: offers.map(toSyncOffer),
      ...(detailsUpdated ? { reviewOffers: offers.filter(offer => !offer.enrolled).map(offer => ({
        id: offer.offerId, name: offer.name, value: offer.offerTitle,
        details: offer.detailsText ?? null, terms: offer.termsText ?? null,
      })) } : {}),
    }).catch(() => {});
  }
}

function enrichAndPublish(entries: Array<{ card: CitiCard; offers: CitiOffer[] }>, runId: string | null) {
  const isActive = () => activeOfferRunId === runId && !cancelled;
  void enrichOfferContent(entries, isActive).then(() => {
    if (isActive()) publishDetectedOffers(entries, runId, true);
  }).catch(() => {});
}

// ── Enrollment ─────────────────────────────────────────────

let cancelled = false;
let activeOfferRunId: string | null = null;
let useFallbackUrl = false;

async function enrollOffer(offerId: string, accountId: string): Promise<boolean> {
  const url = useFallbackUrl
    ? "https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/merchantOffers/enrollment"
    : "https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/accounts/rewards/specialOffers/enrollMerchantOffer";

  const resp = await citiFetch(url, "POST", JSON.stringify({ offerId, accountId }));

  // 404 on primary → switch to fallback
  if (resp.status === 404 && !useFallbackUrl) {
    useFallbackUrl = true;
    return enrollOffer(offerId, accountId);
  }

  if (resp.status !== 200) return false;

  const data = resp.data as Record<string, unknown> | null;
  return !!((data?.EnrolledOfferInfo as Record<string, unknown>)?.enrollmentId || data?.enrollmentId);
}

// ── Runner ─────────────────────────────────────────────────

function sendProgress(data: Record<string, unknown>) {
  chrome.runtime.sendMessage({
    type: "CITI_OFFERS_PROGRESS",
    runId: activeOfferRunId,
    ...data,
  }).catch(() => {});
}

async function runEnrollment(
  selectedAccountIds: string[],
  cards: CitiCard[],
  maxOffers: number | null,
  selection: Record<string, string[]> | null,
) {
  cancelled = false;
  const runId = activeOfferRunId;
  useFallbackUrl = false;
  sendProgress({ status: "fetching" });

  let offersRemaining = maxOffers;
  const offersByCard: Array<{ card: CitiCard; offers: CitiOffer[] }> = [];
  for (const accountId of selectedAccountIds) {
    const card = cards.find((candidate) => candidate.accountId === accountId);
    if (!card || offersRemaining === 0) continue;
    const offers = await listOffers(accountId);
    const availableOffers = selectEligibleOffers(offers.filter((offer) => !offer.enrolled), selection?.[accountId]);
    const selectedOffers = offersRemaining == null
      ? availableOffers
      : availableOffers.slice(0, offersRemaining);
    offersByCard.push({ card, offers: selectedOffers });
    if (offersRemaining != null) offersRemaining -= selectedOffers.length;
  }
  // Reuse completed discovery reads, but never hold activation behind optional terms.
  for (const { card, offers } of offersByCard) {
    for (const offer of offers) {
      const key = JSON.stringify([card.accountId, offer.offerId, offer.offerTitle, offer.offerEndDate]);
      const cached = offerContentCache.get(key);
      if (cached && Date.now() - cached.capturedAt < 5 * 60_000) Object.assign(offer, cached.content);
    }
  }
  if (activeOfferRunId !== runId) return;
  const total = offersByCard.reduce((sum, entry) => sum + entry.offers.length, 0);

  if (total === 0) {
    chrome.runtime.sendMessage({
      type: "CITI_OFFERS_COMPLETE",
      runId,
      added: 0,
      failed: 0,
      total: 0,
      cancelled: false,
      enrolledByCard: [],
    }).catch(() => {});
    return;
  }

  let added = 0;
  let failed = 0;
  const enrolledByCard: Array<{ card: CitiCard; offers: CitiOffer[] }> = [];

  for (const entry of offersByCard) {
    const enrolledOffers: CitiOffer[] = [];
    for (const offer of entry.offers) {
      if (activeOfferRunId !== runId) return;
      if (cancelled) break;

      const ok = await enrollOffer(offer.offerId, entry.card.accountId);
      if (activeOfferRunId !== runId) return;
      if (ok) { added++; enrolledOffers.push(offer); }
      else failed++;

      sendProgress({ added, failed, total });
    }
    enrolledByCard.push({ card: entry.card, offers: enrolledOffers });
    if (cancelled) break;
  }

  chrome.runtime.sendMessage({
    type: "CITI_OFFERS_COMPLETE",
    runId,
    added,
    failed,
    total,
    cancelled,
    enrolledByCard: enrolledByCard.map(({ card, offers }) => ({
      accountId: card.accountId,
      cardName: card.name,
      cardLastDigits: card.lastDigits,
      enrolledOffers: offers.map(toSyncOffer),
    })),
  }).catch(() => {});
  enrichAndPublish(enrolledByCard, runId);
}

// ── Message listener ───────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "CITI_OFFERS_DISCOVER") {
    activeOfferRunId = typeof message.runId === "string" ? message.runId : activeOfferRunId;
    const runId = activeOfferRunId;
    cancelled = false;
    (async () => {
      const cards = await discoverCards();
      if (cards.length === 0) {
        sendResponse({ type: "CITI_OFFERS_READY", cards: [], offerCounts: {}, error: "no_cards" });
        return;
      }
      // One card's issuer error must not discard other cards' valid offers.
      // Omit failed counts/lists so the review shows unavailable, never zero.
      const probes = await Promise.allSettled(cards.map((c) => listOffers(c.accountId)));
      if (probes.every(probe => probe.status === "rejected")) {
        const first = probes[0];
        throw first.status === "rejected" ? first.reason : new CitiReadError("request_failed");
      }
      const entries = cards.flatMap((card, index) => {
        const probe = probes[index];
        return probe.status === "fulfilled" ? [{ card, offers: probe.value }] : [];
      });
      if (activeOfferRunId !== runId || cancelled) {
        sendResponse({ type: "CITI_OFFERS_READY", cards: [], offerCounts: {}, error: "stale_offer_operation" });
        return;
      }
      const offerCounts: Record<string, number> = {};
      for (let i = 0; i < cards.length; i++) {
        const probe = probes[i];
        if (probe.status === "rejected") continue;
        const offers = probe.value;
        offerCounts[cards[i].accountId] = offers.filter((o) => !o.enrolled).length;
      }
      publishDetectedOffers(entries, runId);
      sendResponse({
        type: "CITI_OFFERS_READY",
        // Start the review on a card that was checked successfully. Failed cards
        // stay visible with an unavailable count and no activatable offer list.
        cards: cards.map((card, index) => ({ card, checked: probes[index].status === "fulfilled" }))
          .sort((a, b) => Number(b.checked) - Number(a.checked))
          .map(({ card }) => ({ id: card.accountId, name: card.name, lastDigits: card.lastDigits })),
        offerCounts,
        offersByCard: Object.fromEntries(cards.flatMap((card, index) => {
          const probe = probes[index];
          return probe.status === "rejected" ? [] : [[card.accountId,
            probe.value.filter((offer) => !offer.enrolled).map((offer) => ({
              id: offer.offerId, name: offer.name, value: offer.offerTitle, details: offer.detailsText ?? null, terms: offer.termsText ?? null,
            })),
          ]];
        })),
        error: undefined,
      });
      // Return cards/counts immediately. Detail reads update the catalog and
      // existing review entries later, without holding the card picker open.
      enrichAndPublish(entries, runId);
    })().catch((error: unknown) => sendResponse({
      type: "CITI_OFFERS_READY", cards: [], offerCounts: {},
      error: error instanceof CitiReadError ? error.code : "request_failed",
    }));
    return true;
  }

  if (message.type === "CITI_OFFERS_RUN") {
    activeOfferRunId = typeof message.runId === "string" ? message.runId : null;
    const cards = Array.isArray(message.cards)
      ? message.cards.flatMap((card: unknown): CitiCard[] => {
          if (
            card === null
            || typeof card !== "object"
            || typeof (card as { id?: unknown }).id !== "string"
            || typeof (card as { name?: unknown }).name !== "string"
          ) {
            return [];
          }
          const candidate = card as { id: string; name: string; lastDigits?: unknown };
          return [{
            accountId: candidate.id,
            name: candidate.name,
            lastDigits: typeof candidate.lastDigits === "string" ? candidate.lastDigits : null,
            displayAccountNumber: typeof candidate.lastDigits === "string" ? candidate.lastDigits : null,
          }];
        })
      : [];
    const selectedAccountIds = Array.isArray(message.selectedCardKeys)
      ? message.selectedCardKeys.filter((accountId: unknown): accountId is string => (
          typeof accountId === "string"
        ))
      : [message.accountId].filter((accountId): accountId is string => (
          typeof accountId === "string"
        ));
    runEnrollment(
      selectedAccountIds,
      cards.length > 0
        ? cards
        : [{
            accountId: message.accountId,
            name: (message.cardName as string) ?? "Citi card",
            lastDigits: (message.cardLastDigits as string) ?? null,
            displayAccountNumber: (message.cardLastDigits as string) ?? null,
          }],
      typeof message.maxOffers === "number"
        ? Math.max(0, Math.floor(message.maxOffers))
        : null,
      readOfferSelection(message.selectedOfferIdsByCard),
    ).catch((error: unknown) => chrome.runtime.sendMessage({
      type: "CITI_OFFERS_COMPLETE", runId: activeOfferRunId, added: 0, failed: 0,
      error: error instanceof Error ? error.message : "Could not check selected offers. Check again.", enrolledByCard: [],
    }).catch(() => {}));
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === "CITI_OFFERS_STOP") {
    if (
      typeof message.runId === "string"
      && activeOfferRunId
      && message.runId !== activeOfferRunId
    ) {
      sendResponse({ ok: false });
      return true;
    }
    cancelled = true;
    sendResponse({ ok: true });
    return true;
  }
});
