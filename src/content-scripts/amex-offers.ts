import { sameCardSuffix } from "../lib/card-digits";
import { completeAmexListing, createConfirmedPlan, enrolledIds, isAmexIssuerEnrolledStatus } from "./amex-confirmed-plan";
import { cardSetKey, sameSession } from "../lib/offer-discovery";
import { watchOfferSignIn } from "./sign-in-offers";
import type { ObservedCard } from "../lib/offer-discovery";
import { readOfferSelection, selectEligibleOffers } from "../lib/offer-selection";
import { createAmexOfferContentLoader } from "./amex-offer-content";
import { readOfferContent } from "../lib/offer-content";

/**
 * Amex Offers — discover cards and enroll all eligible merchant offers.
 *
 * Card discovery: parses the dashboard HTML for the Transit-encoded productsList.
 * Offer listing: uses Offers Hub APIs via executeScript (MAIN world).
 * Enrollment: tries CreateCardAccountOfferEnrollment.v1 first, then falls
 * back to CreateOffersHubEnrollment.web.v1 via executeScript (MAIN world).
 *
 * All API calls run in MAIN world via the service worker's chrome.scripting.executeScript
 * to avoid CORS issues (same-site origin, session cookies included).
 */

import {
  buildSharedOfferGroups,
  isExplicitlyEligibleAmexOffer,
  type SharedOfferGroup,
  type SharedOfferSnapshot,
} from "./amex-offer-groups";

// ── Types ──────────────────────────────────────────────────

interface AmexCard {
  id: string;
  name: string;
  lastDigits: string | null;
  accountKey: string | null;
}

export interface AmexOffer {
  offerId: string;
  name: string;
  status: string;
  shortDescription: string | null;
  detailsText?: string;
  termsText?: string;
  category: string | null;
  expirationText: string | null;
  merchantUrl: string | null;
  merchantLogoUrl: string | null;
  redemptionChannel: "online" | "in_store" | "both" | null;
}

interface AmexOfferList {
  offers: AmexOffer[];
  eligibleCount: number | null;
  complete: boolean;
  rawOfferCount?: number;
}

const MAX_AMEX_OFFER_PAGES = 50;
const AMEX_API_TIMEOUT_MS = 25_000;
// Stop submitting offers when Amex cannot confirm their status reliably.
const AMEX_VERIFICATION_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_UNVERIFIED_OFFERS = 3;

interface AmexApiResult {
  status: number;
  data: unknown;
  error?: string;
}

interface AmexEnrollResult {
  result: "added" | "skipped" | "failed" | "unknown";
  endpoint?: "card_account" | "offers_hub";
  status?: number;
  purpose?: unknown;
  message?: unknown;
  explanationCode?: unknown;
  failureReason?: string;
  retryAfterMs?: number;
  error?: string;
}

// ── Helpers ────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeLocale(locale: unknown): string {
  const value = readString(locale)?.replace("_", "-") ?? "en-US";
  return value.toLowerCase() === "en-us" ? "en-US" : value;
}

function randomCorrelationId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getUserOffset(date = new Date()): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, "0");
  const minutes = String(abs % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
}

function formatRequestDateTime(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    "-",
    pad(date.getMonth() + 1),
    "_",
    pad(date.getDate()),
    "T",
    pad(date.getHours()),
    ":",
    pad(date.getMinutes()),
    ":",
    pad(date.getSeconds()),
    getUserOffset(date),
  ].join("");
}

function readLastDigits(product: Record<string, unknown>): string | null {
  const candidates = [
    product.display_account_number,
    product.displayAccountNumber,
    product.lastDigits,
    product.lastFour,
    product.last4,
    product.maskedAccountNumber,
    product.accountNumber,
  ];

  for (const candidate of candidates) {
    const text = readString(candidate);
    const digits = text?.match(/\d+(?!.*\d)/)?.[0] ?? null;
    // Amex exposes a five-digit account suffix in some surfaces. Preserve it
    // for matching, without ever sending a full account number to NextCard.
    if (digits && digits.length >= 4) return digits.slice(-5);
  }

  return null;
}

function readProductId(product: Record<string, unknown>): string | null {
  const candidates = [
    product.id,
    product.accountToken,
    product.opaqueAccountId,
    product.accountNumberProxy,
  ];

  for (const candidate of candidates) {
    const id = readString(candidate);
    if (id) return id;
  }

  return null;
}

function readProductName(product: Record<string, unknown>): string {
  const candidates = [
    product.description,
    product.productDescription,
    product.displayName,
    product.productName,
    product.name,
    product.shortName,
  ];

  for (const candidate of candidates) {
    const name = readString(candidate);
    if (name) return name;
  }

  return "Unknown Card";
}

function readAccountKey(product: Record<string, unknown>): string | null {
  const candidates = [
    product.accountKey,
    product.account_key,
    product.accountKeyValue,
    product.account_key_value,
  ];

  for (const candidate of candidates) {
    const key = readString(candidate);
    if (key) return key;
  }

  return null;
}

function isInactiveProduct(product: Record<string, unknown>): boolean {
  const rawStatuses = [
    product.status,
    product.accountStatus,
    product.account_status,
    product.cardStatus,
    product.card_status,
  ];

  return rawStatuses
    .flatMap((status) => Array.isArray(status) ? status : [status])
    .some((status) => {
      const text = readString(status)?.toLowerCase();
      return Boolean(text && /cancel|closed|\binactive\b|^not[ _-]active$|^deactivated$/.test(text));
    });
}

function normalizeProductRecords(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter((item): item is Record<string, unknown> => (
      typeof item === "object" && item !== null
    ));
  }

  if (!value || typeof value !== "object") return [];
  const root = value as Record<string, unknown>;
  const registry = root.registry as Record<string, unknown> | undefined;
  const registryTypes = registry?.types as Record<string, unknown> | undefined;
  const directTypes = root.types as Record<string, unknown> | undefined;
  const cardProducts = registryTypes?.CARD_PRODUCT ?? directTypes?.CARD_PRODUCT;

  if (Array.isArray(cardProducts)) {
    return cardProducts.filter((item): item is Record<string, unknown> => (
      typeof item === "object" && item !== null
    ));
  }

  const details = root.details as Record<string, unknown> | undefined;
  const detailTypes = details?.types as Record<string, unknown> | undefined;
  const detailCardProduct = detailTypes?.CARD_PRODUCT as Record<string, unknown> | undefined;
  const productsList = detailCardProduct?.productsList as Record<string, unknown> | undefined;

  if (productsList && typeof productsList === "object") {
    return Object.entries(productsList).flatMap(([id, product]) => {
      if (!product || typeof product !== "object") return [];
      return [{ id, ...(product as Record<string, unknown>) }];
    });
  }

  return [];
}

function isGenericAmexCardName(name: string | null | undefined): boolean {
  if (!name) return true;
  const normalized = name.trim().toLowerCase();
  return (
    normalized === "amex card" ||
    normalized === "american express card" ||
    normalized === "unknown card" ||
    /^card\s*[·.*-]*\s*\d{0,4}$/.test(normalized)
  );
}

function mergeDiscoveredCards(
  productCards: AmexCard[],
  dashboardCards: AmexCard[],
): AmexCard[] {
  if (productCards.length === 0) return dashboardCards;
  if (dashboardCards.length === 0) return productCards;

  const merged = productCards.map((card, index) => {
    const match =
      dashboardCards.find((candidate) => candidate.id === card.id)
      ?? dashboardCards.find((candidate) => candidate.accountKey && candidate.accountKey === card.accountKey)
      ?? dashboardCards.find((candidate) => (
        candidate.lastDigits
        && card.lastDigits
        && sameCardSuffix(candidate.lastDigits, card.lastDigits)
      ))
      ?? dashboardCards[index];

    if (!match) return card;

    return {
      id: card.id,
      name: isGenericAmexCardName(card.name) ? match.name : card.name,
      lastDigits: card.lastDigits ?? match.lastDigits,
      accountKey: card.accountKey ?? match.accountKey,
    };
  });

  for (const dashboardCard of dashboardCards) {
    const alreadyMerged = merged.some((card) => (
      card.id === dashboardCard.id
      || Boolean(card.accountKey && card.accountKey === dashboardCard.accountKey)
      || Boolean(card.lastDigits && card.lastDigits === dashboardCard.lastDigits)
    ));
    if (!alreadyMerged) merged.push(dashboardCard);
  }

  return merged;
}

/** Route an API call through the service worker's executeScript (MAIN world) */
function amexApiFetch(url: string, options: { method: string; headers: Record<string, string>; body?: string }, timeoutMs = AMEX_API_TIMEOUT_MS): Promise<AmexApiResult> {
  return new Promise((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ status: 0, data: null, error: "Timed out waiting for Amex API response" });
    }, timeoutMs);

    chrome.runtime.sendMessage(
      { type: "AMEX_OFFERS_FETCH", url, method: options.method, headers: options.headers, body: options.body },
      (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (chrome.runtime.lastError || !resp) resolve({ status: 0, data: null });
        else resolve(resp);
      },
    );
  });
}

/** Inject products.js into the Amex page's MAIN world and read digitalData.products from localStorage */
function injectAndReadProducts(inactive: Set<string>): Promise<AmexCard[]> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "AMEX_OFFERS_READ_PRODUCTS" }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.products) resolve([]);
      else {
        const products = normalizeProductRecords(resp.products);
        const cards: AmexCard[] = products
          .filter((p) => {
            const id = readProductId(p);
            if (!id) return false;
            if (isInactiveProduct(p)) inactive.add(id);
            return !inactive.has(id);
          })
          .map((p) => ({
            id: readProductId(p) ?? "",
            name: readProductName(p),
            lastDigits: readLastDigits(p),
            accountKey: readAccountKey(p),
          }));
        resolve(cards);
      }
    });
  });
}

// ── Card Discovery ─────────────────────────────────────────

/** Primary: read digitalData.products from the Amex page (injected via MAIN world) */
async function discoverCardsFromProducts(inactive: Set<string>): Promise<AmexCard[]> {
  try {
    const cards = await injectAndReadProducts(inactive);
    return cards;
  } catch (e) {
    console.error("[NextCard Amex Offers] digitalData.products error:", e);
    return [];
  }
}

/** Fallback: parse the dashboard HTML for Transit-encoded productsList */
async function discoverCardsFromDashboard(inactive: Set<string>): Promise<AmexCard[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch("https://global.americanexpress.com/dashboard", {
      credentials: "include",
      headers: { accept: "text/html" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!resp.ok || resp.url.includes("/login")) return [];

    const html = await resp.text();
    const startToken = "window.__INITIAL_STATE__ = ";
    const startIdx = html.indexOf(startToken);
    if (startIdx === -1) return [];

    let raw = html.substring(startIdx + startToken.length);
    const endIdx = raw.indexOf(";\n");
    if (endIdx === -1) return [];
    raw = raw.substring(0, endIdx);

    let decoded: string;
    try { decoded = JSON.parse(raw); } catch { decoded = raw; }

    const plIdx = decoded.indexOf("productsList");
    if (plIdx === -1) return [];

    const chunk = decoded.substring(plIdx, plIdx + 50000);
    const cards: AmexCard[] = [];
    const tokenPattern = /"([A-Z0-9]{10,20})",\["\^ "/g;
    let match;

    while ((match = tokenPattern.exec(chunk)) !== null) {
      const accountToken = match[1];
      if (cards.some((c) => c.id === accountToken)) continue;

      // A neighboring product may have a different status. Bound the lookup
      // to this entry even when its display number or status is absent.
      const section = chunk.slice(tokenPattern.lastIndex, match.index + 3000).split(/"[A-Z0-9]{10,20}",\["\^ "/, 1)[0];

      const descMatch = section.match(/"description","([^"]+)"/);
      const name = descMatch ? descMatch[1] : `Card ····${accountToken.slice(-4)}`;

      const statusMatch = section.match(/"account_status",\["([^"]+)"/);
      if (statusMatch && isInactiveProduct({ account_status: statusMatch[1] })) inactive.add(accountToken);
      if (inactive.has(accountToken)) continue;

      const digitsMatch = section.match(/"display_account_number","(\d+)"/);
      const lastDigits = digitsMatch ? digitsMatch[1].slice(-5) : null;

      let accountKey: string | null = null;
      const keyMatch = decoded.match(new RegExp(`"accountToken","${accountToken}","accountKey","([^"]+)"`));
      if (keyMatch) accountKey = keyMatch[1];

      cards.push({ id: accountToken, name, lastDigits, accountKey });
    }

    return cards;
  } catch (e) {
    console.error("[NextCard Amex Offers] discoverCardsFromDashboard error:", e);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/** Try digitalData.products first, fall back to dashboard HTML parsing */
async function discoverCards(exact = false): Promise<AmexCard[]> {
  // Both sources can list the same product. A stale fallback must not revive
  // a card explicitly identified as inactive by the other source.
  const inactive = new Set<string>();
  const productCards = await discoverCardsFromProducts(inactive);
  const dashboardCards = await discoverCardsFromDashboard(inactive);
  const products = productCards.filter(card => !inactive.has(card.id));
  // Manual labels may use suffixes. A binding must agree on actual card
  // identifiers across all available sources, even if their suffixes match.
  if (exact && products.length && dashboardCards.length
    && await cardSetKey("amex", products.map(card => card.id)) !== await cardSetKey("amex", dashboardCards.map(card => card.id))) return [];
  return mergeDiscoveredCards(products, dashboardCards);
}

// ── Offer Listing ──────────────────────────────────────────

function parseModernOffer(o: Record<string, unknown>): AmexOffer {
  return {
    offerId: (o.id ?? o.source_id ?? "") as string,
    name: (o.name ?? "Unknown") as string,
    status: readString(o.status) ?? "",
    shortDescription: (o.short_description ?? null) as string | null,
    detailsText: readOfferContent(o.long_description),
    termsText: readOfferContent(o.terms),
    category: (o.category ?? null) as string | null,
    expirationText: (o.expiry_date ?? null) as string | null,
    merchantUrl: ((o.cta as Record<string, unknown> | undefined)?.url ?? null) as string | null,
    merchantLogoUrl: (o.logo_url ?? null) as string | null,
    redemptionChannel: (() => {
      const types = (o.redemption_types as string[] | undefined) ?? [];
      const hasOnline = types.includes("ONLINE");
      const hasInStore = types.includes("IN_STORE");
      if (hasOnline && hasInStore) return "both" as const;
      if (hasOnline) return "online" as const;
      if (hasInStore) return "in_store" as const;
      return null;
    })(),
  };
}

function parseLegacyOffer(o: Record<string, unknown>): AmexOffer {
  return {
    offerId: (o.offerId ?? o.id ?? "") as string,
    name: (o.title ?? o.merchantName ?? "Unknown") as string,
    status: isRecord(o.enrollmentDetails) ? readString(o.enrollmentDetails.status) ?? "" : "",
    shortDescription: (o.shortDescription ?? null) as string | null,
    detailsText: readOfferContent(o.longDescription),
    category: ((o.applicableCategories as Array<{ text: string }> | undefined)?.[0]?.text ?? null) as string | null,
    expirationText: ((o.expiration as { text: string } | undefined)?.text ?? null) as string | null,
    merchantUrl: ((o.longDescription as string | undefined)?.match(/(?:at|website)\s+(?:[\w.-]+\.(?:com|net|org|co|io|shop|store)\b)/i)?.[0]?.replace(/^(?:at|website)\s+/i, "") ?? null) as string | null,
    merchantLogoUrl: (o.image ?? null) as string | null,
    redemptionChannel: (() => {
      const filters = (o.applicableFilters as Array<{ optionType: string }> | undefined) ?? [];
      const types = filters.map((f) => f.optionType);
      const hasOnline = types.includes("ONLINE");
      const hasInStore = types.includes("IN_STORE");
      if (hasOnline && hasInStore) return "both" as const;
      if (hasOnline) return "online" as const;
      if (hasInStore) return "in_store" as const;
      return null;
    })(),
  };
}

function isUnenrolledOffer(offer: AmexOffer): boolean {
  return isExplicitlyEligibleAmexOffer(offer.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readLegacyOfferPage(
  data: Record<string, unknown>,
  sectionName: "recommendedOffers" | "addedToCard",
  pageKey: string,
): Record<string, unknown>[] | null {
  const section = data[sectionName];
  if (!isRecord(section) || !isRecord(section.offersList)) return null;

  const page = section.offersList[pageKey];
  if (!Array.isArray(page) || !page.every(isRecord)) return null;
  return page;
}

async function listOffersLegacyPage(
  cardId: string,
  locale: string,
  pageNumber: number,
  timeoutMs = AMEX_API_TIMEOUT_MS,
): Promise<AmexOfferList | null> {
  const pageKey = `page${pageNumber}`;

  try {
    const resp = await amexApiFetch("https://functions.americanexpress.com/ReadOffersHubPresentation.web.v1", {
      method: "POST",
      headers: { accept: "application/json", "ce-source": "WEB", "content-type": "application/json" },
      body: JSON.stringify({
        accountNumberProxy: cardId,
        locale,
        offerPage: pageKey,
        requestType: "OFFERSHUB_LANDING",
      }),
    }, timeoutMs);

    if (resp.status !== 200 || !resp.data) return null;

    if (!isRecord(resp.data)) return null;
    const data = resp.data;
    const recList = readLegacyOfferPage(data, "recommendedOffers", pageKey);
    const addedList = readLegacyOfferPage(data, "addedToCard", pageKey);
    if (!recList || !addedList) return null;

    const all = [...recList, ...addedList];
    const offers = all
      .filter((o) => o.offerType === "MERCHANT")
      .map(parseLegacyOffer);
    if (offers.some((offer) => !offer.offerId)) return null;

    return {
      offers,
      eligibleCount: offers.filter(isUnenrolledOffer).length,
      complete: false,
      rawOfferCount: all.length,
    };
  } catch (e) {
    console.error(`[NextCard Amex Offers] listOffersLegacyPage(${pageKey}) error:`, e);
    return null;
  }
}

async function listOffersModern(
  cardId: string,
  locale: string,
  statuses: string[] = ["ELIGIBLE"],
  timeoutMs = AMEX_API_TIMEOUT_MS,
): Promise<AmexOfferList | null> {
  try {
    const resp = await amexApiFetch("https://functions.americanexpress.com/ReadCardAccountOffersList.v1", {
      method: "POST",
      headers: {
        accept: "application/json",
        "ce-source": "offers.list",
        "content-type": "application/json",
        "one-data-correlation-id": randomCorrelationId(),
      },
      body: JSON.stringify({
        accountNumberProxy: cardId,
        locale,
        source: "STANDARD",
        typeOf: "MERCHANT",
        status: statuses,
        offerRequestType: "LIST",
        userOffset: getUserOffset(),
      }),
    }, timeoutMs);

    if (resp.status !== 200 || !resp.data) return null;

    const data = resp.data as Record<string, unknown>;
    const all = (data.offers ?? []) as Record<string, unknown>[];
    const counts = isRecord(data.count) ? data.count : null;
    const eligibleCount = counts?.eligible;
    const enrolledCount = counts?.enrolled;
    const offers = all
      .filter((offer) => offer.type === "MERCHANT")
      .map(parseModernOffer);
    const isEligibleOnlyRequest = statuses.length === 1 && statuses[0] === "ELIGIBLE";
    // The modern endpoint has no pagination. A combined listing is complete
    // only when both totals agree with explicitly reported issuer statuses.
    const complete = Array.isArray(data.offers) && typeof eligibleCount === "number"
      && offers.filter(isUnenrolledOffer).length === eligibleCount
      && (isEligibleOnlyRequest ? offers.length === eligibleCount
        : typeof enrolledCount === "number" && offers.length === eligibleCount + enrolledCount
          && offers.filter(offer => isAmexIssuerEnrolledStatus(offer.status)).length === enrolledCount);

    return {
      offers,
      eligibleCount: typeof eligibleCount === "number" ? eligibleCount : null,
      complete,
    };
  } catch (e) {
    console.error("[NextCard Amex Offers] listOffersModern error:", e);
    return null;
  }
}

async function listOffers(cardId: string, locale = "en-US"): Promise<AmexOfferList | null> {
  const legacyOffers = await listOffersLegacyPage(cardId, locale, 1);
  if (legacyOffers && legacyOffers.offers.length > 0) return legacyOffers;
  return await listOffersModern(cardId, locale);
}

async function listAllOffers(cardId: string, locale = "en-US", deadline?: number, current?: () => Promise<boolean>): Promise<AmexOfferList | null> {
  const readTimeout = () => deadline === undefined ? AMEX_API_TIMEOUT_MS : Math.max(0, Math.min(AMEX_API_TIMEOUT_MS, deadline - Date.now()));
  if (readTimeout() === 0) return null;
  const firstPage = await listOffersLegacyPage(cardId, locale, 1, readTimeout());
  if (!firstPage) {
    if (readTimeout() === 0 || current && !await current()) return null;
    // Discovery must also observe offers added directly or through another app.
    // Combined listings require independently verifiable totals for both states.
    return await listOffersModern(cardId, locale, ["ELIGIBLE", "ENROLLED"], readTimeout());
  }
  if (firstPage.rawOfferCount === 0) {
    return { ...firstPage, complete: true };
  }

  const offersById = new Map<string, AmexOffer>();
  for (const offer of firstPage.offers) {
    if (offer.offerId) offersById.set(offer.offerId, offer);
  }

  for (let pageNumber = 2; pageNumber <= MAX_AMEX_OFFER_PAGES; pageNumber += 1) {
    if (current && !await current()) return null;
    const page = readTimeout() > 0 ? await listOffersLegacyPage(cardId, locale, pageNumber, readTimeout()) : null;
    if (!page) {
      return {
        offers: Array.from(offersById.values()),
        eligibleCount: Array.from(offersById.values()).filter(isUnenrolledOffer).length,
        complete: false,
      };
    }
    if (page.rawOfferCount === 0) {
      const offers = Array.from(offersById.values());
      return {
        offers,
        eligibleCount: offers.filter(isUnenrolledOffer).length,
        complete: true,
      };
    }

    let foundNewOffer = false;
    for (const offer of page.offers) {
      if (!offer.offerId || offersById.has(offer.offerId)) continue;
      offersById.set(offer.offerId, offer);
      foundNewOffer = true;
    }

    // A page containing only non-merchant offers is valid but has nothing to
    // sync. Keep paging; only an actually empty raw page ends the snapshot.
    if (page.offers.length > 0 && !foundNewOffer) {
      const offers = Array.from(offersById.values());
      return {
        offers,
        eligibleCount: offers.filter(isUnenrolledOffer).length,
        complete: false,
      };
    }
  }

  const offers = Array.from(offersById.values());
  return {
    offers,
    eligibleCount: offers.filter(isUnenrolledOffer).length,
    complete: false,
  };
}

async function readOfferDetails(cardId: string, offerId: string, locale: string): Promise<AmexOffer | null> {
  try {
    const resp = await amexApiFetch("https://functions.americanexpress.com/ReadCardAccountOffersList.v1", {
      method: "POST",
      headers: {
        accept: "application/json",
        "ce-source": "offers.details",
        "content-type": "application/json",
        "one-data-correlation-id": randomCorrelationId(),
      },
      body: JSON.stringify({
        accountNumberProxy: cardId,
        identifier: offerId,
        locale,
        source: "STANDARD",
        identifierType: "OFFER",
        offerRequestType: "DETAILS",
        userOffset: getUserOffset(),
        requestDateTimeWithOffset: formatRequestDateTime(),
      }),
    });

    if (resp.status !== 200 || !resp.data) return null;
    return parseModernOffer(resp.data as Record<string, unknown>);
  } catch (e) {
    console.error("[NextCard Amex Offers] readOfferDetails error:", e);
    return null;
  }
}

const loadOfferContent = createAmexOfferContentLoader();
async function enrichOfferContent(cardId: string, offers: AmexOffer[], locale: string, runId: string | null) {
  await loadOfferContent(offers, {
    isActive: () => activeOfferRunId === runId && !cancelled,
    readDetails: (offer) => readOfferDetails(cardId, offer.offerId, locale),
    getCachedOfferIds: async (batch) => {
      const response: unknown = await chrome.runtime.sendMessage({
        type: "AMEX_OFFERS_CACHED_TERMS",
        offers: batch.map(offer => ({
          issuerOfferId: offer.offerId, merchantName: offer.name,
          offerValue: offer.shortDescription, expirationDate: offer.expirationText,
        })),
      });
      if (!Array.isArray(response) || !response.every(id => typeof id === "string")) return null;
      return response;
    },
  });
}

// ── Enrollment ─────────────────────────────────────────────

let cancelled = false;
let activeOfferRunId: string | null = null;
let sharedEnrollmentUseOffersHubFallback = false;
let pendingSharedPreflight: {
  id: string;
  selectedCardId: string;
  groups: Array<SharedOfferGroup<AmexCard, AmexOffer>>;
} | null = null;

function isRunActive(runId: string): boolean {
  return activeOfferRunId === runId && !cancelled;
}

// Amex starts returning transient failures if enrollment bursts too quickly.
const ENROLL_BASE_DELAY_MS = 150;
const ENROLL_JITTER_MIN_MS = 50;
const ENROLL_JITTER_MAX_MS = 150;
const ENROLL_PAUSE_THRESHOLD = 100;
const ENROLL_PAUSE_DELAY_MS = 3000;
const OFFER_BATCH_REFETCH_DELAY_MS = 4500;
const MAX_EMPTY_BATCH_POLLS = 4;
const MAX_STALE_BATCH_POLLS = 4;
let enrollRequestsSincePause = 0;

function enrollJitter(): number {
  return Math.floor(Math.random() * (ENROLL_JITTER_MAX_MS - ENROLL_JITTER_MIN_MS + 1)) + ENROLL_JITTER_MIN_MS;
}

function sendProgress(data: Record<string, unknown>) {
  chrome.runtime.sendMessage({ type: "AMEX_OFFERS_PROGRESS", ...data }).catch(() => {});
}

/** Enroll a single offer via MAIN world executeScript */
function enrollSingleOffer(
  cardId: string,
  offerId: string,
  locale: string,
  runId: string,
): Promise<AmexEnrollResult> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "AMEX_OFFERS_ENROLL_ONE", cardId, offerId, locale, runId },
      (resp) => {
        if (chrome.runtime.lastError || !resp) resolve({ result: "failed", error: chrome.runtime.lastError?.message });
        else resolve({ ...resp, result: resp.result ?? "failed" });
      },
    );
  });
}

function enrollSharedOfferGroup(
  targets: Array<{ cardId: string; offerId: string }>,
  locale: string,
  useOffersHubFallback: boolean,
  runId: string,
): Promise<AmexEnrollResult[]> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: "AMEX_OFFERS_ENROLL_GROUP",
        targets,
        locale,
        useOffersHubFallback,
        runId,
      },
      (response) => {
        if (chrome.runtime.lastError || !response || !Array.isArray(response.results)) {
          resolve(targets.map(() => ({
            result: "failed",
            error: chrome.runtime.lastError?.message ?? "Amex enrollment group did not return a result",
          })));
          return;
        }
        resolve(response.results.map((result: AmexEnrollResult) => ({
          ...result,
          result: result.result ?? "failed",
        })));
      },
    );
  });
}

async function verifyEnrollment(cardId: string, offerId: string, locale: string, runId: string, attempts = 3): Promise<"enrolled" | "eligible" | "unknown"> {
  const deadline = Date.now() + AMEX_VERIFICATION_TIMEOUT_MS;
  let observedEligible = false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (activeOfferRunId !== runId || Date.now() >= deadline) return "unknown";
    const modern = await listOffersModern(cardId, locale, ["ELIGIBLE", "ENROLLED"], Math.min(AMEX_API_TIMEOUT_MS, deadline - Date.now()));
    if (activeOfferRunId !== runId) return "unknown";
    const modernMatch = modern?.offers.find((offer) => offer.offerId === offerId);
    if (modernMatch) {
      if (isAmexIssuerEnrolledStatus(modernMatch.status)) return "enrolled";
      observedEligible = true;
    } else if (!modern && Date.now() < deadline) {
      const legacy = await listAllOffers(cardId, locale, deadline);
      const legacyMatch = legacy?.offers.find((offer) => offer.offerId === offerId);
      if (legacyMatch) {
        if (isAmexIssuerEnrolledStatus(legacyMatch.status)) return "enrolled";
        observedEligible = true;
      }
    }
    if (Date.now() >= deadline) return "unknown";
    if (attempt < attempts - 1) await delay(Math.min(2000 + enrollJitter(), deadline - Date.now()));
  }
  return observedEligible ? "eligible" : "unknown";
}

type EnrolledOfferSyncMessage = Omit<import("../lib/sync-offers-to-nextcard").OfferSyncPayload["offers"][number], "enrolledAt">;

function toEnrolledOfferSyncMessage(offer: AmexOffer): EnrolledOfferSyncMessage {
  const description = offer.shortDescription ?? "";
  const percentage = description.match(/(\d+(?:\.\d+)?)\s*%\s*back/i);
  const cash = description.match(/earn\s+\$(\d+(?:,\d+)*(?:\.\d+)?)\s*back/i);
  const points = description.match(/earn\s+([\d,]+)\s+(?:Membership Rewards|MR)/i);
  const spend = description.match(/Spend\s+\$(\d+(?:,\d+)*(?:\.\d+)?)/i);
  const maximum = description.match(/up to (?:a total of )?\$(\d+(?:,\d+)*(?:\.\d+)?)/i);

  let rewardType: EnrolledOfferSyncMessage["rewardType"] = null;
  let rewardAmount: number | null = null;
  let rewardCurrency: string | null = null;
  if (points) {
    rewardType = "points";
    rewardAmount = Number(points[1].replace(/,/g, ""));
    rewardCurrency = "MR";
  } else if (percentage) {
    rewardType = "percentage";
    rewardAmount = Number(percentage[1]);
    rewardCurrency = "cash";
  } else if (cash) {
    rewardType = "flat_cash";
    rewardAmount = Number(cash[1].replace(/,/g, ""));
    rewardCurrency = "cash";
  }

  return {
    issuerOfferId: offer.offerId,
    merchantName: offer.name,
    offerValue: offer.shortDescription,
    detailsText: offer.detailsText,
    termsText: offer.termsText,
    category: offer.category,
    expirationDate: offer.expirationText,
    rewardType,
    rewardAmount,
    rewardCurrency,
    maxReward: maximum ? Number(maximum[1].replace(/,/g, "")) : null,
    minSpend: spend ? Number(spend[1].replace(/,/g, "")) : null,
    merchantUrl: offer.merchantUrl,
    merchantLogoUrl: offer.merchantLogoUrl,
    redemptionChannel: offer.redemptionChannel,
  };
}

async function prepareSharedOfferGroups(
  selectedCardId: string,
  cards: AmexCard[],
  locale: string,
): Promise<Array<SharedOfferGroup<AmexCard, AmexOffer>>> {
  const results = await Promise.all(cards.map(async (card) => {
    const snapshot = await listAllOffers(card.id, locale);
    return [card.id, snapshot] as const;
  }));
  const snapshots = new Map<string, SharedOfferSnapshot<AmexOffer>>();
  for (const [cardId, snapshot] of results) {
    if (snapshot) snapshots.set(cardId, snapshot);
  }
  const matchingGroups = buildSharedOfferGroups(selectedCardId, cards, snapshots);
  const selectedSnapshot = snapshots.get(selectedCardId);
  if (!selectedSnapshot?.complete) return matchingGroups;

  const matchingOfferIds = new Set(matchingGroups.map((group) => group.offerId));
  const selectedCard = cards.find((card) => card.id === selectedCardId);
  if (!selectedCard) return matchingGroups;
  const selectedOnlyGroups = selectedSnapshot.offers.flatMap((offer) => (
    !matchingOfferIds.has(offer.offerId) && isExplicitlyEligibleAmexOffer(offer.status)
      ? [{ offerId: offer.offerId, targets: [{ card: selectedCard, offer }] }]
      : []
  ));
  return [...matchingGroups, ...selectedOnlyGroups];
}

function readAmexCardsFromMessage(value: unknown): AmexCard[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry)) return [];
    const id = readString(entry.id);
    const name = readString(entry.name);
    if (!id || !name) return [];
    return [{
      id,
      name,
      lastDigits: readString(entry.lastDigits),
      accountKey: readString(entry.accountKey),
    }];
  });
}

async function runSharedEnrollment(
  runId: string,
  selectedCardId: string,
  cards: AmexCard[],
  locale: string,
  preflightGroups?: Array<SharedOfferGroup<AmexCard, AmexOffer>>,
  maxOffers: number | null = null,
) {
  cancelled = false;
  sharedEnrollmentUseOffersHubFallback = false;
  const groups = preflightGroups ?? await prepareSharedOfferGroups(selectedCardId, cards, locale);
  const enrolledByCard = new Map<string, { card: AmexCard; offers: AmexOffer[] }>();
  let skipped = 0;
  let failed = 0;
  let unverified = 0;
  let sessionExpired = false;
  let lastError: string | null = null;

  if (groups.length === 0 || !isRunActive(runId)) {
    chrome.runtime.sendMessage({
      type: "AMEX_OFFERS_COMPLETE",
      runId,
      added: 0,
      failed: 0,
      unverified: 0,
      sessionExpired: false,
      lastError: cancelled ? null : "Matching offers changed or could not be fully checked. No cards were activated.",
      cancelled: !isRunActive(runId),
      rounds: 0,
      enrolledByCard: [],
    }).catch(() => {});
    return;
  }

  let completedGroups = 0;
  const availableTargetCount = groups.reduce(
    (count, group) => count + group.targets.length,
    0,
  );
  const totalTargets =
    maxOffers == null
      ? availableTargetCount
      : Math.min(availableTargetCount, maxOffers);
  for (let index = 0; index < groups.length && isRunActive(runId) && !sessionExpired; index += 1) {
    const group = groups[index];
    const addedSoFar = Array.from(enrolledByCard.values()).reduce((count, entry) => count + entry.offers.length, 0);
    const remainingAllowance =
      maxOffers == null ? group.targets.length : Math.max(0, maxOffers - addedSoFar);
    if (remainingAllowance === 0) break;
    sendProgress({ runId, status: "enrolling", added: addedSoFar, failed, unverified, processed: addedSoFar + failed + unverified, verifying: false, total: totalTargets, round: index + 1 });
    const groupTargets = group.targets.slice(0, remainingAllowance);
    const targets = groupTargets.map(({ card, offer }) => ({
      cardId: card.id,
      offerId: offer.offerId,
    }));
    const results = await enrollSharedOfferGroup(
      targets,
      locale,
      sharedEnrollmentUseOffersHubFallback,
      runId,
    );
    if (
      !sharedEnrollmentUseOffersHubFallback
      && results.some((result) => (
        result.endpoint === "offers_hub"
        || result.failureReason === "rate_limited"
        || result.failureReason === "network_or_cors"
      ))
    ) {
      // The service worker has already retried only the failed targets through
      // Offers Hub. Keep using that fallback for the rest of this run.
      sharedEnrollmentUseOffersHubFallback = true;
    }
    // Requests already handed to Amex cannot be cancelled, but do not begin
    // the potentially slow verification phase after the user presses Cancel.
    if (!isRunActive(runId)) break;

    sendProgress({ runId, added: addedSoFar, failed, unverified, processed: addedSoFar + failed + unverified, verifying: true, total: totalTargets });
    const verifiedTargets = await Promise.all(groupTargets.map(async (target, targetIndex) => ({
      target,
      result: results[targetIndex] ?? { result: "failed", error: "Missing enrollment result" },
      verification: results[targetIndex]?.result === "added" || results[targetIndex]?.result === "skipped"
        ? "enrolled"
        : await verifyEnrollment(target.card.id, target.offer.offerId, locale, runId),
    })));

    for (const { target, result, verification } of verifiedTargets) {
      if (result.status === 401) {
        sessionExpired = true;
        lastError = "Your Amex session expired. Log in to Amex, then run again.";
      }
      if (verification === "enrolled") {
        const entry = enrolledByCard.get(target.card.id) ?? { card: target.card, offers: [] };
        entry.offers.push(target.offer);
        enrolledByCard.set(target.card.id, entry);
        if (result.result === "skipped") skipped += 1;
      } else if (verification === "unknown" || result.result === "unknown") {
        unverified += 1;
      } else {
        failed += 1;
        lastError = formatEnrollError(result);
      }
    }
    completedGroups += 1;
    const processedAdded = Array.from(enrolledByCard.values()).reduce((count, entry) => count + entry.offers.length, 0);
    sendProgress({ runId, added: processedAdded, failed, unverified, processed: processedAdded + failed + unverified, verifying: false, total: totalTargets });

    if (isRunActive(runId) && !sessionExpired && index < groups.length - 1) {
      await delay(ENROLL_BASE_DELAY_MS + enrollJitter());
    }
  }

  const added = Array.from(enrolledByCard.values()).reduce((count, entry) => count + entry.offers.length, 0);
  chrome.runtime.sendMessage({
    type: "AMEX_OFFERS_COMPLETE",
    runId,
    added,
    skipped,
    failed,
    unverified,
    cancelled: !isRunActive(runId),
    sessionExpired,
    lastError,
    rounds: completedGroups,
    enrolledByCard: Array.from(enrolledByCard.values()).map(({ card, offers }) => ({
      cardId: card.id,
      cardName: card.name,
      cardLastDigits: card.lastDigits,
      enrolledOffers: offers.map(toEnrolledOfferSyncMessage),
    })),
  }).catch(() => {});
}

function formatEnrollError(result: AmexEnrollResult): string | null {
  if (result.failureReason === "already_enrolled_elsewhere") return "Amex reports this offer is already activated elsewhere and did not confirm it on this card.";
  const pieces = [
    result.status ? `HTTP ${result.status}` : null,
    typeof result.explanationCode === "string" ? result.explanationCode : null,
    typeof result.purpose === "string" ? result.purpose : null,
    typeof result.message === "string" ? result.message : null,
    typeof result.error === "string" ? result.error : null,
  ].filter(Boolean);
  return pieces.length > 0 ? pieces.join(" - ") : null;
}

async function runEnrollment(
  cardId: string,
  locale: string,
  runId: string,
  maxOffers: number | null,
  selectedIds?: string[],
) {
  cancelled = false;
  enrollRequestsSincePause = 0;

  let totalAdded = 0;
  let totalAlreadyAdded = 0;
  let totalFailed = 0;
  let totalUnverified = 0;
  let totalEligible = selectedIds?.length ?? 0;
  let round = 0;
  const MAX_ROUNDS = 50;
  const enrolledOffers: AmexOffer[] = [];
  const observedActiveOffers: AmexOffer[] = [];
  const enrolledOfferIds = new Set<string>();
  const failedOfferIds = new Set<string>();
  let emptyBatchPolls = 0;
  let staleBatchPolls = 0;
  let lastError: string | null = null;
  let sessionExpired = false;
  let consecutiveUnverified = 0;
  let verificationUnavailable = false;
  function reportProgress(details: Record<string, unknown> = {}) {
    sendProgress({ runId, round, added: totalAdded, skipped: totalAlreadyAdded, failed: totalFailed,
      unverified: totalUnverified, processed: enrolledOfferIds.size + failedOfferIds.size,
      total: totalEligible || undefined, verifying: false, ...details });
  }

  while (
    round < MAX_ROUNDS
    && isRunActive(runId)
    && !sessionExpired
    && !verificationUnavailable
    && (maxOffers == null || totalAdded - totalAlreadyAdded < maxOffers)
  ) {
    round++;
    reportProgress({ runId, status: "fetching", round, added: totalAdded });

    const offerList = selectedIds ? await listAllOffers(cardId, locale) : await listOffers(cardId, locale);
    if (!offerList) { lastError = "Could not check Amex offers. Check again."; break; }
    if (selectedIds && round === 1) {
      try {
        for (const offer of selectEligibleOffers(offerList.offers, selectedIds)) {
          if (!isAmexIssuerEnrolledStatus(offer.status) || enrolledOfferIds.has(offer.offerId)) continue;
          enrolledOfferIds.add(offer.offerId);
          observedActiveOffers.push(offer);
          totalAdded++;
          totalAlreadyAdded++;
        }
      }
      catch { lastError = "A selected offer is no longer available. Check offers again."; break; }
    }

    const eligible = offerList.offers.filter((o) => (
      o.offerId
      && (!selectedIds || selectedIds.includes(o.offerId))
      && isUnenrolledOffer(o)
      && !enrolledOfferIds.has(o.offerId)
      && !failedOfferIds.has(o.offerId)
    ));

    totalEligible = selectedIds ? selectedIds.length : Math.max(
      totalEligible,
      offerList.eligibleCount ?? 0,
      enrolledOfferIds.size + failedOfferIds.size + eligible.length,
    );
    const displayedTotal = totalEligible;

    if (eligible.length === 0) {
      const completedOfferCount = enrolledOfferIds.size + failedOfferIds.size;
      if ((offerList.eligibleCount ?? 0) > completedOfferCount && emptyBatchPolls < MAX_EMPTY_BATCH_POLLS) {
        emptyBatchPolls++;
        reportProgress({
          runId,
          status: "checking_new",
          round,
          added: totalAdded,
          total: totalEligible,
        });
        await delay(OFFER_BATCH_REFETCH_DELAY_MS + enrollJitter());
        continue;
      }
      break;
    }

    reportProgress({ runId, status: "enrolling", round, added: totalAdded, total: displayedTotal });

    let roundAdded = 0;

    for (const offer of eligible) {
      if (!isRunActive(runId)) break;
      if (maxOffers != null && totalAdded - totalAlreadyAdded >= maxOffers) break;

      const offerForSync = offer;
      const result = await enrollSingleOffer(cardId, offerForSync.offerId, locale, runId);
      if (activeOfferRunId !== runId) return;
      reportProgress({ verifying: result.status !== 401, total: displayedTotal });
      const verification = result.status === 401
        ? "eligible"
        : await verifyEnrollment(cardId, offerForSync.offerId, locale, runId, result.failureReason === "already_enrolled_elsewhere" ? 1 : 3);
      if (activeOfferRunId !== runId) return;

      if (verification === "enrolled") {
        if (!enrolledOfferIds.has(offerForSync.offerId)) {
          enrolledOfferIds.add(offerForSync.offerId);
          totalAdded++;
          roundAdded++;
          if (result.result === "skipped" || result.failureReason === "already_enrolled_elsewhere") {
            observedActiveOffers.push({ ...offerForSync, status: "ENROLLED" });
          } else {
            enrolledOffers.push(offerForSync);
          }
        }
        consecutiveUnverified = 0;
        if (result.result === "skipped" || result.failureReason === "already_enrolled_elsewhere") totalAlreadyAdded++;
      } else {
        lastError = formatEnrollError(result);
        if (result.status === 401) {
          sessionExpired = true;
          lastError = "Your Amex session expired. Log in to Amex, then run again.";
          console.warn("[NextCard Amex Offers] Amex session expired during enrollment");
        } else if (verification === "unknown" || result.result === "unknown") {
          totalUnverified++;
          consecutiveUnverified++;
          failedOfferIds.add(offerForSync.offerId);
        } else {
          consecutiveUnverified = 0;
          totalFailed++;
          failedOfferIds.add(offerForSync.offerId);
        }
        console.warn("[NextCard Amex Offers] Amex enrollment could not be verified");
      }

      if (consecutiveUnverified >= MAX_CONSECUTIVE_UNVERIFIED_OFFERS) {
        verificationUnavailable = true;
        lastError = "Amex isn't confirming offer status. The remaining offers were not attempted. Some attempted offers may already be active; refresh Amex before trying again.";
      }

      reportProgress({ runId, added: totalAdded, skipped: totalAlreadyAdded, failed: totalFailed, unverified: totalUnverified, round, total: displayedTotal, error: lastError });

      if (sessionExpired || verificationUnavailable || !isRunActive(runId)) break;

      // Proactive rate limiting
      enrollRequestsSincePause++;
      if (enrollRequestsSincePause >= ENROLL_PAUSE_THRESHOLD) {
        await delay(ENROLL_PAUSE_DELAY_MS + enrollJitter());
        enrollRequestsSincePause = 0;
      } else {
        await delay(ENROLL_BASE_DELAY_MS + enrollJitter());
      }
    }

    if (sessionExpired || verificationUnavailable) break;

    if (roundAdded === 0) {
      const completedOfferCount = enrolledOfferIds.size + failedOfferIds.size;
      if ((offerList.eligibleCount ?? totalEligible) > completedOfferCount && staleBatchPolls < MAX_STALE_BATCH_POLLS) {
        staleBatchPolls++;
        reportProgress({
          runId,
          status: "checking_new",
          round,
          added: totalAdded,
          total: totalEligible,
        });
        await delay(OFFER_BATCH_REFETCH_DELAY_MS + enrollJitter());
        continue;
      }
      break;
    }

    emptyBatchPolls = 0;
    staleBatchPolls = 0;

    if (selectedIds) break;
    if (round < MAX_ROUNDS && isRunActive(runId)) {
      reportProgress({ runId, status: "checking_new", round, added: totalAdded });
      await delay(OFFER_BATCH_REFETCH_DELAY_MS + enrollJitter());
    }
  }

  // Already-active offers are issuer observations, not new Nextcard activations.
  let observationSaveStatus: "saved" | "queued_for_retry" | "failed" | undefined;
  if (observedActiveOffers.length > 0) {
    const saved: unknown = await syncDetectedSnapshot({ id: cardId, name: selectedCardName,
      lastDigits: selectedCardLastDigits, accountKey: null }, observedActiveOffers, runId);
    observationSaveStatus = isRecord(saved) && (saved.saveStatus === "saved" || saved.saveStatus === "queued_for_retry")
      ? saved.saveStatus : "failed";
    if (activeOfferRunId !== runId) return;
  }

  chrome.runtime.sendMessage({
    type: "AMEX_OFFERS_COMPLETE",
    runId,
    added: totalAdded,
    skipped: totalAlreadyAdded,
    failed: totalFailed,
    unverified: totalUnverified,
    lastError,
    sessionExpired,
    cancelled: !isRunActive(runId),
    rounds: round,
    observationSaveStatus,
    total: totalEligible,
    processed: enrolledOfferIds.size + failedOfferIds.size,
    cardId,
    cardName: selectedCardName,
    cardLastDigits: selectedCardLastDigits,
    enrolledOffers: enrolledOffers.map((o) => {
      const desc = o.shortDescription ?? "";
      // Parse structured reward from shortDescription
      // Patterns: "earn 5,000 Membership Rewards® points", "earn $5 back", "Earn 15% back"
      let rewardType: "percentage" | "flat_cash" | "points" | null = null;
      let rewardAmount: number | null = null;
      let rewardCurrency: string | null = null;
      let maxReward: number | null = null;
      let minSpend: number | null = null;

      const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%\s*back/i);
      const cashMatch = desc.match(/earn\s+\$(\d+(?:,\d+)*(?:\.\d+)?)\s*back/i);
      const ptsMatch = desc.match(/earn\s+([\d,]+)\s+(?:Membership Rewards|MR)/i);
      const spendMatch = desc.match(/Spend\s+\$(\d+(?:,\d+)*(?:\.\d+)?)/i);
      const maxMatch = desc.match(/up to (?:a total of )?\$(\d+(?:,\d+)*(?:\.\d+)?)/i);

      if (ptsMatch) {
        rewardType = "points";
        rewardAmount = parseFloat(ptsMatch[1].replace(/,/g, ""));
        rewardCurrency = "MR";
      } else if (pctMatch) {
        rewardType = "percentage";
        rewardAmount = parseFloat(pctMatch[1]);
        rewardCurrency = "cash";
      } else if (cashMatch) {
        rewardType = "flat_cash";
        rewardAmount = parseFloat(cashMatch[1].replace(/,/g, ""));
        rewardCurrency = "cash";
      }

      if (spendMatch) {
        minSpend = parseFloat(spendMatch[1].replace(/,/g, ""));
      }
      if (maxMatch) {
        maxReward = parseFloat(maxMatch[1].replace(/,/g, ""));
      }

      return {
        issuerOfferId: o.offerId,
        merchantName: o.name,
        offerValue: o.shortDescription,
        detailsText: o.detailsText,
        termsText: o.termsText,
        category: o.category,
        expirationDate: o.expirationText,
        rewardType,
        rewardAmount,
        rewardCurrency,
        maxReward,
        minSpend,
        merchantUrl: o.merchantUrl,
        merchantLogoUrl: o.merchantLogoUrl,
        redemptionChannel: o.redemptionChannel,
      };
    }),
  }).catch(() => {});
}

function syncDetectedSnapshot(card: AmexCard, offers: AmexOffer[], runId: string | null, capturedAt?: string, observedAt = capturedAt ?? new Date().toISOString(), accountCardIds?: string[], reviewId?: string) {
  return chrome.runtime.sendMessage({
    type: "AMEX_OFFERS_DETECTED",
    runId,
    reviewId,
    cardId: card.id,
    cardName: card.name,
    cardLastDigits: card.lastDigits,
    observedAt,
    accountCardIds,
    snapshotComplete: capturedAt !== undefined,
    snapshotCapturedAt: capturedAt,
    observedIssuerOfferIds: capturedAt ? offers.map((offer) => offer.offerId).filter(Boolean) : undefined,
    detectedOffers: offers.filter(o => isUnenrolledOffer(o) || isAmexIssuerEnrolledStatus(o.status)).map((offer) => ({
      ...toEnrolledOfferSyncMessage(offer),
      status: isUnenrolledOffer(offer) ? "detected" : "enrolled",
    })),
  }).catch(() => {});
}

const verifyLogin = watchOfferSignIn("amex", () => discoverCards(true), async (current, cards) => {
  const observations: ObservedCard[] = [];
  for (const card of cards) {
    if (!await current()) return null;
    const list = await listAllOffers(card.id, "en-US", undefined, current);
    if (!completeAmexListing(list)) return null;
    observations.push({
      id: card.id, name: card.name, lastDigits: card.lastDigits,
      offers: list.offers.map((offer): ObservedCard["offers"][number] => ({
        ...toEnrolledOfferSyncMessage(offer),
        status: isUnenrolledOffer(offer) ? "detected" : "enrolled",
      })),
    });
  }
  return observations;
});

// ── Message listener ───────────────────────────────────────

let selectedCardName = "";
let selectedCardLastDigits: string | null = null;

const confirmedPlan = createConfirmedPlan({
  verifiedSession: verifyLogin,
  async activate({ runId, reviewId, cardId, offerId }) {
    if (!isRunActive(runId)) return "unknown";
    const result: unknown = await chrome.runtime.sendMessage({
      type: "AMEX_OFFERS_PLAN_SUBMIT", runId, reviewId, cardId, offerId,
    });
    if (!isRunActive(runId) || result === "stop") return "unknown";
    const status = await verifyEnrollment(cardId, offerId, "en-US", runId);
    if (status === "enrolled") return "added";
    return status === "eligible" && result === "failed" ? "failed" : "unknown";
  },
}, cardId => listAllOffers(cardId),
  async (runId, reviewId) => isRunActive(runId) && await chrome.runtime.sendMessage({
    type: "AMEX_OFFERS_PLAN_CURRENT", runId, reviewId,
  }) === true && isRunActive(runId),
  (runId, counts) => sendProgress({ runId, ...counts }),
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "AMEX_OFFERS_VALIDATE_PLAN" || message.type === "AMEX_OFFERS_APPLY_PLAN") {
    const { runId, reviewId } = message;
    if (sender.id !== chrome.runtime.id || sender.tab || !isRunActive(runId)) {
      sendResponse({ ok: false });
      return false;
    }
    if (message.type === "AMEX_OFFERS_VALIDATE_PLAN") {
      void confirmedPlan.validate(runId, reviewId, message.selection)
        .then(planId => sendResponse({ planId })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    const run = confirmedPlan.take(runId, reviewId, message.planId);
    if (!run) {
      sendResponse({ ok: false, error: "Please review the current offers again." });
      return false;
    }
    sendResponse({ ok: true });
    void run().then(({ verified, ...counts }) => chrome.runtime.sendMessage({
      type: "AMEX_OFFERS_COMPLETE", runId, ...counts, cancelled: !isRunActive(runId),
      enrolledByCard: Array.from(verified, ([card, offers]) => ({
        cardId: card.id, cardName: card.name, cardLastDigits: card.lastDigits,
        enrolledOffers: offers.map(toEnrolledOfferSyncMessage),
      })),
    })).catch(() => {});
    return false;
  }
  if (message.type === "AMEX_OFFERS_DISCOVER") {
    confirmedPlan.reset();
    activeOfferRunId = typeof message.runId === "string" ? message.runId : activeOfferRunId;
    const discoveryRunId = activeOfferRunId;
    const reviewId = readString(message.reviewId) ?? undefined;
    cancelled = false;
    (async () => {
      const session = reviewId ? await verifyLogin().catch(() => null) : null;
      const cards = await discoverCards();
      if (cards.length === 0) {
        sendResponse({ type: "AMEX_OFFERS_READY", cards: [], offerCounts: {}, error: "no_cards" });
        return;
      }
      // Probe all cards in parallel — validates session and gets per-card unenrolled counts
      const probes = await Promise.all(cards.map((c) => listAllOffers(c.id).catch(() => null)));
      if (activeOfferRunId !== discoveryRunId || cancelled) {
        sendResponse({ type: "AMEX_OFFERS_READY", cards: [], offerCounts: {}, error: "cancelled" });
        return;
      }
      if (reviewId && discoveryRunId && session?.issuer === "amex"
        && session.cards === await cardSetKey("amex", cards.map(card => card.id))
        && probes.every(completeAmexListing) && sameSession(session, await verifyLogin().catch(() => null))) {
        confirmedPlan.reset({ session, runId: discoveryRunId, reviewId, cards, listings: probes });
      }
      const enrolled = enrolledIds(probes);
      const available = (offer: AmexOffer) => isUnenrolledOffer(offer) && !enrolled.has(offer.offerId);
      const offerCounts: Record<string, number> = {};
      for (let i = 0; i < cards.length; i++) {
        const snapshot = probes[i];
        if (snapshot) offerCounts[cards[i].id] = completeAmexListing(snapshot)
          ? snapshot.offers.filter(available).length
          : snapshot.eligibleCount ?? snapshot.offers.filter(available).length;
      }
      const snapshotCapturedAt = new Date().toISOString();
      // Save the initial listing immediately, even if the issuer tab closes before
      // optional detail reads finish. Later enrichment cannot reconcile availability.
      for (let i = 0; i < cards.length; i++) {
        const snapshot = probes[i];
        if (snapshot && (snapshot.offers.length > 0 || snapshot.complete)) {
          void syncDetectedSnapshot(cards[i], snapshot.offers, discoveryRunId, completeAmexListing(snapshot) ? snapshotCapturedAt : undefined, snapshotCapturedAt, cards.map(card => card.id), reviewId);
        }
      }
      // Show the card picker immediately. Full terms are a read-only enrichment
      // of this snapshot, with bounded concurrency and the same run/scope guards.
      const snapshots = new Map<string, SharedOfferSnapshot>();
      for (let index = 0; index < cards.length; index += 1) {
        const snapshot = probes[index];
        if (snapshot) snapshots.set(cards[index].id, snapshot);
      }
      const sharedOfferPreview = cards.map((card) => ({
        cardId: card.id,
        sharedOfferCount: buildSharedOfferGroups(card.id, cards, snapshots).length,
      }));
      sendResponse({
        type: "AMEX_OFFERS_READY",
        cards: cards.map((c) => ({ id: c.id, name: c.name, lastDigits: c.lastDigits, accountKey: c.accountKey, locale: "en-US" })),
        offerCounts,
        sharedOfferPreview,
        incompleteCardIds: cards.filter((_, i) => !completeAmexListing(probes[i])).map(card => card.id),
        offersByCard: Object.fromEntries(cards.map((card, index) => [card.id,
          probes[index] ? probes[index].offers.filter(available).map((offer) => ({
            id: offer.offerId, name: offer.name, value: offer.shortDescription,
            expiration: offer.expirationText, channel: offer.redemptionChannel,
            details: offer.detailsText ?? null, terms: offer.termsText ?? null,
          })) : null])),
        offerProbeError: probes.every((probe) => probe === null) ? "offer_probe_failed" : undefined,
        error: undefined,
      });

      for (let i = 0; i < cards.length; i++) {
        const offerList = probes[i];
        const offers = offerList?.offers ?? [];
        await enrichOfferContent(cards[i].id, offers, "en-US", discoveryRunId);
        if (activeOfferRunId !== discoveryRunId || cancelled) {
          return;
        }
        if (offers.some((offer) => offer.termsText || offer.detailsText)) {
          await chrome.runtime.sendMessage({
            type: "AMEX_OFFERS_REVIEW_DETAILS", runId: discoveryRunId, reviewId, cardId: cards[i].id,
            offers: offers.filter(isUnenrolledOffer).map((offer) => ({
              id: offer.offerId, name: offer.name, value: offer.shortDescription,
              details: offer.detailsText ?? null, terms: offer.termsText ?? null,
            })),
          }).catch(() => {});
          await syncDetectedSnapshot(cards[i], offers, discoveryRunId, undefined, snapshotCapturedAt, cards.map(card => card.id), reviewId);
        }
      }
    })();
    return true;
  }

  if (message.type === "AMEX_OFFERS_SHARED_PREFLIGHT") {
    void (async () => {
      const selectedCardId = readString(message.cardId);
      const cards = readAmexCardsFromMessage(message.cards);
      if (!selectedCardId || cards.length < 2) {
        sendResponse({ ok: false, error: "Matching cards could not be checked." });
        return;
      }
      const groups = await prepareSharedOfferGroups(selectedCardId, cards, normalizeLocale(message.locale));
      const sharedGroups = groups.filter((group) => group.targets.length > 1);
      const targetCards = Array.from(new Map(
        sharedGroups
          .flatMap((group) => group.targets.map((target) => target.card))
          .filter((card) => card.id !== selectedCardId)
          .map((card) => [card.id, card]),
      ).values()).map((card) => ({ name: card.name, lastDigits: card.lastDigits }));
      const preflightId = randomCorrelationId();
      pendingSharedPreflight = { id: preflightId, selectedCardId, groups };
      sendResponse({
        ok: true,
        preflightId,
        matchingOfferCount: sharedGroups.length,
        targetCards,
      });
    })();
    return true;
  }

  if (message.type === "AMEX_OFFERS_RUN") {
    selectedCardName = (message.cardName as string) ?? "";
    selectedCardLastDigits = (message.cardLastDigits as string) ?? null;
    const cardId = typeof message.cardId === "string" ? message.cardId : "";
    const locale = normalizeLocale(message.locale);
    const cards = readAmexCardsFromMessage(message.cards);
    const runId = readString(message.runId) ?? randomCorrelationId();
    const maxOffers =
      typeof message.maxOffers === "number"
        ? Math.max(0, Math.floor(message.maxOffers))
        : null;
    activeOfferRunId = runId;
    cancelled = false;
    if (message.addMatchingOffersAcrossCards === true && cards.length > 1) {
      const preflightIsCurrent = readString(message.sharedPreflightId) === pendingSharedPreflight?.id
        && pendingSharedPreflight.selectedCardId === cardId;
      if (!preflightIsCurrent || !pendingSharedPreflight) {
        sendResponse({ ok: false, error: "Matching offer preflight expired. Please confirm again." });
        return true;
      }
      const preflightGroups = pendingSharedPreflight.groups;
      pendingSharedPreflight = null;
      void runSharedEnrollment(
        runId,
        cardId,
        cards,
        locale,
        preflightGroups,
        maxOffers,
      );
    } else {
      void runEnrollment(cardId, locale, runId, maxOffers, readOfferSelection(message.selectedOfferIdsByCard)?.[cardId]);
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === "AMEX_OFFERS_STOP") {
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
