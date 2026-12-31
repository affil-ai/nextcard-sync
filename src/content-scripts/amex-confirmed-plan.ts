import { sameSession, type VerifiedSession } from "../lib/offer-discovery";
import type { OfferProgram } from "../lib/offer-permissions";
import { readOfferSelection } from "../lib/offer-selection";
import { isExplicitlyEligibleAmexOffer } from "./amex-offer-groups";
import type { AmexOffer } from "./amex-offers";

interface Card {
  id: string;
  name: string;
  lastDigits: string | null;
}
interface Target {
  card: Card;
  offer: AmexOffer;
}

interface Listing {
  complete: boolean;
  offers: AmexOffer[];
}

interface Review {
  runId: string;
  reviewId: string;
  session: VerifiedSession;
  cards: Card[];
  listings: Listing[];
}

export function completeAmexListing<T extends Listing>(list: T | null): list is T & { complete: true } {
  return Boolean(list?.complete && list.offers.every(offer => offer.offerId &&
    (isExplicitlyEligibleAmexOffer(offer.status) || isAmexIssuerEnrolledStatus(offer.status)))
    && new Set(list.offers.map(offer => offer.offerId)).size === list.offers.length);
}

export function isAmexIssuerEnrolledStatus(status: string | null | undefined) {
  return ["ENROLLED", "ADDED"].includes((status ?? "").trim().toUpperCase());
}

export function enrolledIds(listings: (Listing | null)[]) {
  return new Set(listings.flatMap(list => list?.offers
    .filter(offer => isAmexIssuerEnrolledStatus(offer.status)).map(offer => offer.offerId) ?? []));
}

function sameTerms(before: AmexOffer, after: AmexOffer) {
  return before.name === after.name && before.shortDescription === after.shortDescription
    && before.expirationText === after.expirationText && before.redemptionChannel === after.redemptionChannel
    && (!after.termsText || before.termsText === after.termsText)
    && (!after.detailsText || before.detailsText === after.detailsText);
}

// A grant lives in this issuer document only. Refresh, account change, expiry
// or consuming it once prevents a delayed message from resubmitting the plan.
export function createConfirmedPlan(
  program: OfferProgram,
  reload: (cardId: string) => Promise<Listing | null>,
  current: (runId: string, reviewId: string) => Promise<boolean>,
  progress: (runId: string, counts: { added: number; failed: number; unverified: number; total: number }) => void,
) {
  let review: Review | undefined;
  let pending: { planId: string; targets: Target[]; expires: number } | undefined;

  function reset(next?: Review) {
    pending = undefined;
    review = next;
  }

  async function sameLogin(active: Review) {
    const latest = await program.verifiedSession().catch(() => null);
    return active === review && sameSession(active.session, latest);
  }

  async function validate(runId: string, reviewId: string, requested: unknown) {
    pending = undefined;
    const active = review;
    const selection = readOfferSelection(requested);
    if (!active || active.runId !== runId || active.reviewId !== reviewId || !selection
      || !await sameLogin(active)) return;
    const fresh = await Promise.all(active.cards.map(card => reload(card.id)));
    if (!fresh.every(completeAmexListing) || !await sameLogin(active)) return;
    const enrolled = enrolledIds([...active.listings, ...fresh]);
    const assigned = new Set<string>();
    const targets: Target[] = [];
    for (const [cardId, ids] of Object.entries(selection)) {
      const index = active.cards.findIndex(card => card.id === cardId);
      if (index < 0 || !ids.length) return;
      for (const id of ids) {
        if (assigned.has(id) || enrolled.has(id)) return;
        const offer = active.listings[index]?.offers.find(item => item.offerId === id);
        const latest = fresh[index]?.offers.find(item => item.offerId === id);
        if (!offer || !latest || !isExplicitlyEligibleAmexOffer(offer.status)
          || !isExplicitlyEligibleAmexOffer(latest.status) || !sameTerms(offer, latest)) return;
        assigned.add(id);
        targets.push({ card: active.cards[index], offer });
      }
    }
    if (!targets.length) return;
    pending = { targets, planId: crypto.randomUUID(), expires: Date.now() + 30_000 };
    return pending.planId;
  }

  function take(runId: string, reviewId: string, planId: string) {
    const active = review;
    const grant = pending;
    const activate = program.activate;
    if (!active || active.reviewId !== reviewId || active.runId !== runId || !grant
      || grant.planId !== planId || grant.expires <= Date.now()) return;
    pending = undefined;
    return async () => {
      const counts = { added: 0, failed: 0, unverified: 0, total: grant.targets.length };
      const verified = new Map<Card, AmexOffer[]>();
      let lastError: string | null = null;
      for (const { card, offer } of grant.targets) {
        if (!await current(runId, reviewId).catch(() => false) || !await sameLogin(active)) {
          lastError = "The account or review changed. Check offers again.";
          break;
        }
        const outcome = await activate({ runId, reviewId, cardId: card.id, offerId: offer.offerId })
          .catch(() => "unknown");
        if (outcome === "added") {
          counts.added++;
          const saved = verified.get(card) ?? [];
          saved.push(offer);
          verified.set(card, saved);
        } else if (outcome === "failed") {
          counts.failed++;
          lastError = "Amex couldn’t activate every offer. Check offers again.";
        } else {
          counts.unverified++;
          lastError = "Amex couldn’t confirm an activation. Check Amex before trying again.";
        }
        progress(runId, { ...counts });
        if (counts.unverified) break;
      }
      if (active === review) reset();
      return { ...counts, lastError, verified };
    };
  }
  return { reset, validate, take };
}
