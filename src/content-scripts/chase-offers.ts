import { watchOfferSignIn } from "./sign-in-offers";
import type { ObservedCard } from "../lib/offer-discovery";
import { readOfferSelection, selectEligibleOffers } from "../lib/offer-selection";
import { readOfferContent } from "../lib/offer-content";
import { forwardAnalyticsEvent } from "../lib/analytics-events";

/**
 * Chase Offers — discover cards and enroll all eligible merchant offers.
 *
 * Card discovery: POST to accounts list API (same-origin, credentials included).
 * Offer listing: GET to customer-offers API with path-params header.
 * Enrollment: GET to reco.chase.com (cross-site, credentials omitted — no CORS issues).
 *
 * All runs from the content script on secure*.chase.com. Card/offer APIs are
 * same-origin so no CORS. Enrollment is cross-origin but credentials:"omit" means no preflight.
 */

// ── Types ──────────────────────────────────────────────────

interface ChaseCard {
  id: string;
  name: string;
  lastDigits: string | null;
}

interface ChaseOffer {
  offerId: string;
  name: string;
  status: string;
  recommendationIdentifier: string;
  offerImpressionTokenIdentifier: string;
  offerSessionTokenIdentifier: string;
  offerDisplaySequenceNumber: number | null;
  cardId: string;
  offerHeaderText: string | null;
  offerRewardTypeCode: string | null;
  offerAmount: number | null;
  maximumRewardAmount: number | null;
  minimumSpendAmount: number | null;
  category: string | null;
  offerEndTimestamp: string | null;
  shortMessageText: string | null;
  detailsText?: string;
  termsText?: string;
  merchantUrl: string | null;
  merchantLogoUrl: string | null;
  redemptionChannel: "online" | "in_store" | "both" | null;
}

// ── Helpers ────────────────────────────────────────────────

function getHostname(): string {
  return location.hostname.replace(".chase.com", "");
}

function getEnterprisePartyId(): string | null {
  const cookies = document.cookie;
  const pc = cookies.split(";").find((c) => c.trim().startsWith("PC_1_0="));
  if (!pc) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(pc.split("=").slice(1).join("=")); } catch { return null; }
  const match = decoded.match(/ECI=([^|]+)/);
  return match ? match[1] : null;
}

function normalizeChaseOfferStatus(status: string | null | undefined): string {
  return (status ?? "").trim().toUpperCase();
}

function isChaseActivatedOffer(offer: ChaseOffer): boolean {
  return normalizeChaseOfferStatus(offer.status) === "ACTIVATED";
}

function isChaseActivatableOffer(offer: ChaseOffer): boolean {
  const status = normalizeChaseOfferStatus(offer.status);
  return status === "NEW" || status === "SERVED";
}

class ChaseReadError extends Error {
  constructor(readonly code: "session_expired" | "request_failed" | "invalid_response") {
    super(code === "session_expired" ? "Sign in to Chase again, then check offers."
      : code === "invalid_response" ? "Chase returned an unexpected response. Check again."
      : "Chase could not return your offers. Check again.");
  }
}

async function readChaseResponse(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 401 || response.status === 403) throw new ChaseReadError("session_expired");
  if (!response.ok) throw new ChaseReadError("request_failed");
  const data: unknown = await response.json().catch(() => { throw new ChaseReadError("invalid_response"); });
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ChaseReadError("invalid_response");
  return Object.fromEntries(Object.entries(data));
}

// ── Card Discovery ─────────────────────────────────────────

async function discoverCards(): Promise<ChaseCard[]> {
  const host = getHostname();
  try {
    const resp = await fetch(`https://${host}.chase.com/svc/rr/accounts/secure/v1/dashboard/overview/accounts/list`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Accept: "*/*",
        "x-jpmc-csrf-token": "NONE",
        "x-jpmc-channel": "id=C30",
      },
      credentials: "include",
      body: "refresh=false",
    }).catch((error: unknown) => {
      forwardAnalyticsEvent("issuer_request_failed", { issuer: "chase", endpoint: "accounts_list", status: "network_error" });
      throw error;
    });
    if (!resp.ok) {
      forwardAnalyticsEvent("issuer_request_failed", { issuer: "chase", endpoint: "accounts_list", status: resp.status });
    }

    const data = await readChaseResponse(resp);
    if (!Array.isArray(data.accounts)) throw new ChaseReadError("invalid_response");

    const accounts = (data.accounts ?? []) as Record<string, unknown>[];
    return accounts
      .filter((a) => {
        const detail = a.detail as Record<string, unknown> | undefined;
        if (detail?.closed) return false;
        return a.groupType === "CARD";
      })
      .map((a) => ({
        id: String(a.id ?? ""),
        name: (a.nickname ?? a.productDescription ?? "Unknown Card") as string,
        lastDigits: (a.mask ?? null) as string | null,
      }));
  } catch (e) {
    throw e instanceof ChaseReadError ? e : new ChaseReadError("request_failed");
  }
}

// ── Offer Listing ──────────────────────────────────────────

const CUSTOMER_OFFERS_PATH = "ccb/marketing/offer-management/digital-customer-targeted-offers/v3/customer-offers?offer-count=&offerStatusNameList=NEW,ACTIVATED,SERVED&source-application-system-name=CHASE_WEB&source-request-component-name=OFFERS_HUB_CAROUSELS&is-include-summary=true";

// Chase's offers hub reads offers through its marketing gateway. Offer reads through the older
// profile gateway started failing on Dec 11 2026, so that gateway is only a fallback.
const CUSTOMER_OFFERS_GATEWAYS = ["svc/gw/mkt/secure/gateway", "svc/wr/profile/secure/gateway"] as const;

/** Returns the first successful gateway response, or the primary gateway's failure. */
async function fetchCustomerOffers(host: string, headers: Record<string, string>, current?: () => Promise<boolean>): Promise<Response> {
  let primaryFailure: Response | null = null;
  for (const gateway of CUSTOMER_OFFERS_GATEWAYS) {
    if (current && !await current()) throw new ChaseReadError("session_expired");
    const resp = await fetch(`https://${host}.chase.com/${gateway}/${CUSTOMER_OFFERS_PATH}`, {
      method: "GET",
      headers: { ...headers, "x-jpmc-client-request-id": crypto.randomUUID() },
      credentials: "include",
    }).catch(() => null);
    if (resp?.ok) return resp;
    const status = resp?.status ?? "network_error";
    console.warn("[NextCard Chase Offers] offer read failed", { gateway, status });
    forwardAnalyticsEvent("issuer_request_failed", { issuer: "chase", endpoint: "customer_offers", gateway, status });
    primaryFailure ??= resp;
  }
  if (primaryFailure) return primaryFailure;
  throw new ChaseReadError("request_failed");
}

async function listOffers(cardIds: string[], primaryCardId: string, current?: () => Promise<boolean>): Promise<ChaseOffer[]> {
  const host = getHostname();
  const epi = getEnterprisePartyId();
  if (!epi) {
    throw new ChaseReadError("session_expired");
  }

  const pathParams = {
    enterprisePartyIdentifier: epi,
    digitalAccountIdentifierList: cardIds,
    primaryDigitalAccountIdentifierList: [primaryCardId],
  };

  try {
    const resp = await fetchCustomerOffers(host, {
      Accept: "application/json, text/plain, */*",
      "path-params": JSON.stringify(pathParams),
      "channel-identifier": "C30",
      "channel-type": "WEB",
      "x-jpmc-channel": "id=C30",
      "x-jpmc-csrf-token": "NONE",
    }, current);

    const data = await readChaseResponse(resp);
    if (!Array.isArray(data.customerOffers)) throw new ChaseReadError("invalid_response");

    const customerOffers = data.customerOffers as Record<string, unknown>[] | undefined;
    if (!customerOffers?.length) return [];

    const customerOffer = customerOffers[0];
    const offerSessionTokenIdentifier = typeof customerOffer.customerOfferSessionTokenIdentifier === "string"
      ? customerOffer.customerOfferSessionTokenIdentifier
      : "";
    if (!Array.isArray(customerOffer.offers)) throw new ChaseReadError("invalid_response");
    const offers = (customerOffer.offers ?? []) as Record<string, unknown>[];

    return offers
      .map((o) => {
        const details = o.offerDetails as Record<string, unknown> | undefined;
        const display = o.offerDisplayDetails as Record<string, unknown> | undefined;
        const merchant = o.merchantDetails as Record<string, unknown> | undefined;
        const merchantName = (o.MerchantName ?? merchant?.merchantName ?? details?.merchantName ?? details?.offerTitle ?? display?.offerHeaderText ?? "Unknown") as string;
        const options = (details?.offerOptions as Array<Record<string, unknown>> | undefined)?.[0];
        const categories = o.offerCategories as Array<{ offerCategoryName: string }> | undefined;
        return {
          offerId: (o.offerIdentifier ?? "") as string,
          name: merchantName,
          status: typeof o.offerStatusName === "string" ? o.offerStatusName : "",
          recommendationIdentifier: (o.recommendationIdentifier ?? "") as string,
          offerImpressionTokenIdentifier: (o.offerImpressionTokenIdentifier ?? "") as string,
          offerSessionTokenIdentifier,
          offerDisplaySequenceNumber: typeof o.rankNumber === "number" ? o.rankNumber - 1 : null,
          cardId: primaryCardId,
          offerHeaderText: (display?.offerHeaderText ?? null) as string | null,
          offerRewardTypeCode: (options?.offerRewardTypeCode ?? null) as string | null,
          offerAmount: (options?.offerAmount ?? null) as number | null,
          maximumRewardAmount: (options?.maximumRewardOfferAmount ?? null) as number | null,
          minimumSpendAmount: (options?.minimumSpendingAmount ?? null) as number | null,
          category: (categories?.[0]?.offerCategoryName ?? null) as string | null,
          offerEndTimestamp: (details?.offerEndTimestamp ?? null) as string | null,
          shortMessageText: (display?.shortMessageText ?? null) as string | null,
          detailsText: readOfferContent(display?.rewardDescriptionText) ?? readOfferContent(display?.shortMessageText),
          termsText: readOfferContent(display?.termsAndConditionsText) ?? readOfferContent(display?.rewardDescriptionText),
          merchantUrl: ((display?.links as Record<string, Record<string, unknown>> | undefined)?.displayLink?.linkText ?? null) as string | null,
          merchantLogoUrl: ((display?.images as Record<string, Record<string, unknown>> | undefined)?.logo?.imageLinkUrlText ?? null) as string | null,
          redemptionChannel: (() => {
            const locs = (display?.locationRestrictions as Array<{ locationName: string }> | undefined) ?? [];
            const names = locs.map((l) => l.locationName);
            if (names.includes("ONLINE") && names.some((n) => n.includes("LOCATION") || n.includes("STORE"))) return "both" as const;
            if (names.includes("ONLINE")) return "online" as const;
            if (names.length > 0) return "in_store" as const;
            return null;
          })(),
        };
      });
  } catch (e) {
    throw e instanceof ChaseReadError ? e : new ChaseReadError("request_failed");
  }
}

// ── Enrollment ─────────────────────────────────────────────

function buildEnrollmentUrl(
  version: "v1" | "v2",
  offer: ChaseOffer,
  epi: string,
): string {
  const params = new URLSearchParams({
    "recommendation-event-type-code": "CLICK",
    "recommendation-identifier": offer.recommendationIdentifier,
    "enterprise-party-identifier": epi,
    "source-application-system-name": "CHASE_WEB",
    "source-request-component-name": version === "v2" ? "OFFERS_HUB_CAROUSELS" : "OFFERS_HUB_ALL",
    "offer-identifier": offer.offerId,
    "offer-impression-token-identifier": offer.offerImpressionTokenIdentifier,
    "request-context": "MERCHANT_OFFERS",
    "offer-session-token-identifier": version === "v2" ? offer.offerSessionTokenIdentifier : "",
    "digital-account-identifier": offer.cardId,
  });

  if (version === "v2" && offer.offerDisplaySequenceNumber !== null) {
    params.set("offer-display-sequence-number", String(offer.offerDisplaySequenceNumber));
  }

  return `https://reco.chase.com/events/recoengine/public/recommendation/ccb/sales-relationship/crm/personalization-recommendation-interactions/${version}/customer-interaction?${params}`;
}

async function sendEnrollmentRequest(url: string, host: string): Promise<boolean> {
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json, text/plain, */*",
        origin: `https://${host}.chase.com`,
        referer: `https://${host}.chase.com/`,
      },
      credentials: "omit",
      redirect: "follow",
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function enrollOffer(offer: ChaseOffer, epi: string): Promise<boolean> {
  const host = getHostname();
  const canUseV2 = offer.offerSessionTokenIdentifier.length > 0
    && offer.offerDisplaySequenceNumber !== null;

  if (canUseV2 && await sendEnrollmentRequest(buildEnrollmentUrl("v2", offer, epi), host)) {
    return true;
  }

  return await sendEnrollmentRequest(buildEnrollmentUrl("v1", offer, epi), host);
}

// ── Runner ─────────────────────────────────────────────────

let cancelled = false;
let activeOfferRunId: string | null = null;

function sendProgress(data: Record<string, unknown>) {
  chrome.runtime.sendMessage({
    type: "CHASE_OFFERS_PROGRESS",
    runId: activeOfferRunId,
    ...data,
  }).catch(() => {});
}

async function runEnrollment(
  selectedCardIds: string[],
  allCardIds: string[],
  cards: ChaseCard[],
  maxOffers: number | null,
  selection: Record<string, string[]> | null,
) {
  cancelled = false;

  sendProgress({ status: "fetching" });
  let offersRemaining = maxOffers;
  const offersByCard: Array<{ card: ChaseCard; offers: ChaseOffer[] }> = [];
  for (const cardId of selectedCardIds) {
    const card = cards.find((candidate) => candidate.id === cardId);
    if (cancelled) break;
    if (!card || offersRemaining === 0) continue;
    const observedOffers = await listOffers(allCardIds, cardId);
    const availableOffers = selectEligibleOffers(observedOffers.filter(isChaseActivatableOffer), selection?.[cardId]);
    const offers = offersRemaining == null
      ? availableOffers
      : availableOffers.slice(0, offersRemaining);
    offersByCard.push({ card, offers });
    if (offersRemaining != null) offersRemaining -= offers.length;
  }
  const total = offersByCard.reduce((sum, entry) => sum + entry.offers.length, 0);

  if (total === 0) {
    chrome.runtime.sendMessage({
      type: "CHASE_OFFERS_COMPLETE",
      runId: activeOfferRunId,
      added: 0,
      failed: 0,
      total: 0,
      enrolledByCard: [],
    }).catch(() => {});
    return;
  }

  const epi = getEnterprisePartyId();
  if (!epi) throw new ChaseReadError("session_expired");

  let added = 0;
  let processed = 0;
  let failed = 0;
  sendProgress({ added, failed, total, processed, verifying: false });
  const enrolledByCard: Array<{ card: ChaseCard; offers: ChaseOffer[] }> = [];
  for (const entry of offersByCard) {
    const enrolledOffers: ChaseOffer[] = [];
    for (const offer of entry.offers) {
      if (cancelled) break;
      // Verify every attempted offer, including requests whose response was lost.
      enrolledOffers.push(offer);
      await enrollOffer(offer, epi).catch(() => false);
      processed++;
      sendProgress({ added, failed, total, processed, verifying: false });
    }
    enrolledByCard.push({ card: entry.card, offers: enrolledOffers });
    if (cancelled) break;
  }

  sendProgress({ added, failed, total, processed, verifying: true });

  // A successful enrollment HTTP response is not proof that Chase activated it.
  let unverified = 0;
  let verificationError: string | null = null;
  for (const entry of enrolledByCard) {
    const submitted = entry.offers;
    try {
      const observed = await listOffers(allCardIds, entry.card.id);
      const confirmed = submitted.filter((offer) => observed.some((current) => current.offerId === offer.offerId && isChaseActivatedOffer(current)));
      const stillEligible = submitted.filter((offer) => observed.some((current) => current.offerId === offer.offerId && isChaseActivatableOffer(current)));
      failed += stillEligible.length;
      unverified += submitted.length - confirmed.length - stillEligible.length;
      entry.offers = confirmed;
    } catch {
      unverified += submitted.length; entry.offers = [];
      verificationError = "Chase activation could not be verified. Check offers again before retrying activation.";
    }
  }
  added = enrolledByCard.reduce((sum, entry) => sum + entry.offers.length, 0);

  chrome.runtime.sendMessage({
    type: "CHASE_OFFERS_COMPLETE",
    runId: activeOfferRunId,
    added,
    failed,
    unverified,
    verificationError,
    total,
    cancelled,
    enrolledByCard: enrolledByCard.map(({ card, offers }) => ({
      cardId: card.id,
      cardName: card.name,
      cardLastDigits: card.lastDigits,
      enrolledOffers: offers.map((offer) => ({
        issuerOfferId: offer.offerId,
        merchantName: offer.name,
        offerValue: offer.offerHeaderText,
        detailsText: offer.detailsText,
        termsText: offer.termsText,
        category: offer.category,
        expirationDate: offer.offerEndTimestamp,
        rewardType: offer.offerRewardTypeCode === "PERCENTAGE" ? "percentage" : offer.offerRewardTypeCode === "FLAT_AMOUNT" ? "flat_cash" : null,
        rewardAmount: offer.offerAmount,
        rewardCurrency: "cash",
        maxReward: offer.maximumRewardAmount === 0 ? null : offer.maximumRewardAmount,
        minSpend: offer.minimumSpendAmount === 0 ? null : offer.minimumSpendAmount,
        merchantUrl: offer.merchantUrl,
        merchantLogoUrl: offer.merchantLogoUrl,
        redemptionChannel: offer.redemptionChannel,
      })),
    })),
  }).catch(() => {});
}

function chaseObservation(o: ChaseOffer): ObservedCard["offers"][number] {
  return {
    issuerOfferId: o.offerId,
    merchantName: o.name,
    offerValue: o.offerHeaderText,
    detailsText: o.detailsText,
    termsText: o.termsText,
    category: o.category,
    expirationDate: o.offerEndTimestamp,
    rewardType: o.offerRewardTypeCode === "PERCENTAGE" ? "percentage" : o.offerRewardTypeCode === "FLAT_AMOUNT" ? "flat_cash" : null,
    rewardAmount: o.offerAmount,
    rewardCurrency: "cash",
    maxReward: o.maximumRewardAmount === 0 ? null : o.maximumRewardAmount,
    minSpend: o.minimumSpendAmount === 0 ? null : o.minimumSpendAmount,
    merchantUrl: o.merchantUrl,
    merchantLogoUrl: o.merchantLogoUrl,
    redemptionChannel: o.redemptionChannel,
    status: isChaseActivatedOffer(o) ? "enrolled" : "detected",
  };
}

watchOfferSignIn("chase", discoverCards, async (current, cards) => {
  const cardIds = cards.map(card => card.id);
  const observations = [];
  for (const card of cards) {
    if (!await current()) return null;
    const offers = await listOffers(cardIds, card.id, current);
    if (offers.some(o => !isChaseActivatableOffer(o) && !isChaseActivatedOffer(o))) return null;
    observations.push({ ...card, offers: offers.map(chaseObservation) });
  }
  return observations;
}, getEnterprisePartyId);

// ── Message listener ───────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "CHASE_OFFERS_DISCOVER") {
    activeOfferRunId = typeof message.runId === "string" ? message.runId : activeOfferRunId;
    (async () => {
      const cards = await discoverCards();
      if (cards.length === 0) {
        sendResponse({ type: "CHASE_OFFERS_READY", cards: [], offerCounts: {}, error: "no_cards" });
        return;
      }
      const allCardIds = cards.map((c) => c.id);
      const capturedAt = new Date().toISOString();
      const probes = await Promise.all(cards.map((c) => listOffers(allCardIds, c.id)));
      const offerCounts: Record<string, number> = {};
      const incompleteCardIds: string[] = [];
      for (let i = 0; i < cards.length; i++) {
        const offers = probes[i];
        const activatableOffers = offers.filter(isChaseActivatableOffer);
        offerCounts[cards[i].id] = activatableOffers.length;
        console.info("[NextCard Chase Offers] card discovery summary:", {
          cardName: cards[i].name,
          lastDigits: cards[i].lastDigits,
          observed: offers.length,
          availableToActivate: activatableOffers.length,
          alreadyActivated: offers.length - activatableOffers.length,
        });

        const complete = offers.every(o => isChaseActivatableOffer(o) || isChaseActivatedOffer(o))
          && new Set(offers.map(o => o.offerId)).size === offers.length;
        if (!complete) incompleteCardIds.push(cards[i].id);
        chrome.runtime.sendMessage({
          type: "CHASE_OFFERS_DETECTED",
          reviewId: message.reviewId,
          snapshotComplete: complete, snapshotCapturedAt: capturedAt,
          observedIssuerOfferIds: offers.map(o => o.offerId),
          runId: activeOfferRunId,
          cardId: cards[i].id,
          cardName: cards[i].name,
          cardLastDigits: cards[i].lastDigits,
          detectedOffers: offers.filter(o => isChaseActivatableOffer(o) || isChaseActivatedOffer(o)).map(chaseObservation),
        }).catch(() => {});
      }
      sendResponse({
        type: "CHASE_OFFERS_READY",
        cards: cards.map((c) => ({ id: c.id, name: c.name, lastDigits: c.lastDigits })),
        offerCounts,
        incompleteCardIds,
        offersByCard: Object.fromEntries(cards.map((card, index) => [card.id,
          probes[index].filter(isChaseActivatableOffer).map((offer) => ({
            id: offer.offerId, name: offer.name, value: offer.offerHeaderText,
            details: offer.detailsText ?? null, terms: offer.termsText ?? null,
          }))])),
        error: undefined,
      });
    })().catch((error: unknown) => sendResponse({ cards: [],
      error: error instanceof ChaseReadError ? error.code : "request_failed" }));
    return true;
  }

  if (message.type === "CHASE_OFFERS_RUN") {
    activeOfferRunId = typeof message.runId === "string" ? message.runId : null;
    const cards = Array.isArray(message.cards)
      ? message.cards.filter((card: unknown): card is ChaseCard => (
          card !== null
          && typeof card === "object"
          && typeof (card as ChaseCard).id === "string"
          && typeof (card as ChaseCard).name === "string"
        ))
      : [];
    const selectedCardIds = Array.isArray(message.selectedCardKeys)
      ? message.selectedCardKeys.filter((cardId: unknown): cardId is string => (
          typeof cardId === "string"
        ))
      : [message.cardId].filter((cardId): cardId is string => typeof cardId === "string");
    runEnrollment(
      selectedCardIds,
      message.allCardIds ?? [message.cardId],
      cards.length > 0
        ? cards
        : [{
            id: message.cardId,
            name: (message.cardName as string) ?? "Chase card",
            lastDigits: (message.cardLastDigits as string) ?? null,
          }],
      typeof message.maxOffers === "number"
        ? Math.max(0, Math.floor(message.maxOffers))
        : null,
      readOfferSelection(message.selectedOfferIdsByCard),
    ).catch((error: unknown) => chrome.runtime.sendMessage({
      type: "CHASE_OFFERS_COMPLETE", runId: activeOfferRunId, added: 0, failed: 0,
      error: error instanceof Error ? error.message : "Chase could not return your offers. Check again.",
      enrolledByCard: [],
    }).catch(() => {}));
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === "CHASE_OFFERS_STOP") {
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
