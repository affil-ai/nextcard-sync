import type { OfferOperationCard } from "./offer-operation";
import type { OfferEvidence, ReviewOffer } from "./offer-selection";

export interface EligibleCard {
  card: OfferOperationCard;
  offer: ReviewOffer;
}

export interface SmartOffer {
  id: string;
  eligible: EligibleCard[];
  pick: boolean;
}

// A single check belongs to one Amex session. Never combine separate checks,
// merchant names, or the partial list of a card that did not finish loading.
export function groupSmartOffers(cards: OfferOperationCard[]): SmartOffer[] | null {
  if (!cards.length || new Set(cards.map(card => card.key)).size !== cards.length) return null;
  const groups = new Map<string, SmartOffer>();
  for (const card of cards) {
    if (!card.key || card.countStatus !== "complete" || !card.offers || card.availableCount !== card.offers.length) return null;
    for (const offer of card.offers) {
      if (!offer.id) return null;
      const group = groups.get(offer.id) ?? { id: offer.id, eligible: [], pick: false };
      const first = group.eligible[0]?.offer;
      if (group.eligible.some(entry => entry.card.key === card.key)
        || first && (first.name !== offer.name || first.value !== offer.value
          || first.expiration !== offer.expiration || first.channel !== offer.channel)) return null;
      group.eligible.push({ card, offer });
      group.pick ||= offer.evidence?.isNextcardPick === true;
      groups.set(offer.id, group);
    }
  }
  return Array.from(groups.values()).sort((a, b) => Number(b.pick) - Number(a.pick)
    || Number(b.eligible.length > 1) - Number(a.eligible.length > 1));
}

export function validSmartSelection(
  cards: OfferOperationCard[],
  selected: Record<string, string[]>,
  total: number | null,
) {
  const groups = groupSmartOffers(cards);
  if (!groups || !total || total < 1) return false;
  const eligible = new Map(groups.map(group => [group.id, group.eligible]));
  const assigned = new Set<string>();
  for (const [key, ids] of Object.entries(selected)) {
    if (!ids.length) return false;
    for (const id of ids) {
      if (assigned.has(id) || !eligible.get(id)?.some(entry => entry.card.key === key)) return false;
      assigned.add(id);
    }
  }
  return assigned.size === total;
}

type Earn = NonNullable<OfferEvidence["earn"]>;
export function describeEarn(earn: Earn) {
  return String(earn.rate) + (earn.unit === "cash" ? "% back" : "×") + " · " + earn.description;
}

interface Recommendation {
  reason: string;
  suggested?: string;
  validUntil?: number;
}

export interface Assignment extends SmartOffer, Recommendation {
  // Missing is unresolved. Null is the member's explicit skip.
  choice?: string | null;
}

function creditFor(entry: EligibleCard, spent: Map<string, number>, now: number) {
  const credit = entry.offer.evidence?.credit;
  if (!credit || !credit.stackable || !credit.enrollmentSatisfied || credit.validUntil <= now) return;
  const key = JSON.stringify([entry.card.key, credit.periodKey]);
  const cents = Math.min(credit.eligibleCents, credit.remainingCents - (spent.get(key) ?? 0));
  if (cents > 0) return { ...credit, key, cents };
}

function recommend(group: SmartOffer, spent: Map<string, number>, now: number): Recommendation {
  if (group.eligible.length === 1) return { suggested: group.eligible[0].card.key, reason: "Only eligible card" };

  const credits = group.eligible.flatMap(entry => {
    const credit = creditFor(entry, spent, now);
    return credit ? [{ key: entry.card.key, credit }] : [];
  }).sort((a, b) => b.credit.cents - a.credit.cents);
  const best = credits[0];
  if (best) {
    if (best.credit.cents === credits[1]?.credit.cents) return { reason: "Equal credits. Choose a card." };
    const amount = (best.credit.cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD",
      minimumFractionDigits: 0, maximumFractionDigits: 2 });
    return { suggested: best.key, reason: amount + " available · " + best.credit.name, validUntil: best.credit.validUntil };
  }

  // A category multiplier and a base rate can be compared only in the same
  // reward currency. A category label alone cannot outrank a better return.
  const rates = group.eligible.flatMap(({ card, offer }) => {
    const earn = offer.evidence?.earn;
    return earn && earn.validUntil > now ? [{ key: card.key, earn }] : [];
  }).sort((a, b) => b.earn.rate - a.earn.rate);
  if (rates.length !== group.eligible.length || rates.some(row => row.earn.unit !== rates[0].earn.unit)) {
    return { reason: "We can’t verify a better return. Choose a card." };
  }
  const [first, second] = rates;
  if (first.earn.rate === second.earn.rate) return { reason: "Same rewards rate. Choose a card." };
  return { suggested: first.key, reason: describeEarn(first.earn), validUntil: Math.min(...rates.map(row => row.earn.validUntil)) };
}

export function assignSmartOffers(
  groups: SmartOffer[],
  choices: ReadonlyMap<string, string | null>,
  now: number,
): Assignment[] {
  const spent = new Map<string, number>();
  const result = new Map<string, Assignment>();
  // Reserve known uses first, including overrides and single-card purchases.
  // Recomputing the draft releases skipped uses without moving manual choices.
  const priority = (group: SmartOffer) => choices.has(group.id) ? 0 : group.eligible.length === 1 ? 1 : 2;
  for (const group of [...groups].sort((a, b) => priority(a) - priority(b))) {
    const recommendation = recommend(group, spent, now);
    const choice = choices.has(group.id) ? choices.get(group.id) : recommendation.suggested;
    const destination = group.eligible.find(entry => entry.card.key === choice);
    if (destination) {
      const reserved = creditFor(destination, spent, now);
      if (reserved) spent.set(reserved.key, (spent.get(reserved.key) ?? 0) + reserved.cents);
    }
    result.set(group.id, { ...group, ...recommendation, choice: destination || choice === null ? choice : undefined });
  }
  return groups.flatMap(group => result.get(group.id) ?? []);
}

export function selectionByCard(rows: Assignment[]) {
  const selected = new Map<string, string[]>();
  for (const { id, choice } of rows) {
    if (!choice) continue;
    const ids = selected.get(choice) ?? [];
    ids.push(id);
    selected.set(choice, ids);
  }
  return Object.fromEntries(selected);
}
