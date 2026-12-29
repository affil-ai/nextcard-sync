import { hasSavedActivations, isOfferIssuer } from "../lib/offer-operation";
import type { BofaPortalState } from "../providers/bofa-offers";
import type { OfferIssuer, OfferOperationSnapshot } from "../lib/offer-operation";
import type { NextCardAuth } from "../lib/types";

export type OffersSetupIssuer = OfferIssuer | "bofa";
export interface BofaOffersSetupState { state: BofaPortalState | null; pending: boolean; error: string | null; }
export function isOffersSetupIssuer(value: unknown): value is OffersSetupIssuer { return value === "bofa" || isOfferIssuer(value); }

const OFFERS_SETUP_COMPLETED_KEY_PREFIX = "offersSetupCompleted:";

export function getOffersSetupCompletedStorageKey(
  auth: Pick<NextCardAuth, "email" | "signedInAt"> | null,
) {
  if (!auth) return null;
  const accountIdentity = auth.email?.trim().toLowerCase() || auth.signedInAt;
  return `${OFFERS_SETUP_COMPLETED_KEY_PREFIX}${accountIdentity}`;
}

// Setup is complete once the first activation has actually reached nextcard.
// Rewards are optional. A closed review is history, never a live selection.
export function getOffersSetupState(
  snapshot: OfferOperationSnapshot,
  preferredIssuer: OffersSetupIssuer | null = null,
  bofa: BofaOffersSetupState = { state: null, pending: false, error: null },
) {
  const portal = preferredIssuer === "bofa" && !snapshot.active;
  const latest = Object.values(snapshot.history).sort((left, right) =>
    Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  const operation = portal ? bofa.state : snapshot.active
    ?? (preferredIssuer && preferredIssuer !== "bofa" ? snapshot.history[preferredIssuer] : latest);
  const issuer = portal ? "bofa" : snapshot.active?.issuer ?? preferredIssuer ?? latest?.issuer ?? null;
  if (portal && (bofa.pending || bofa.state?.reconnecting)) return { stage: "check_offers", issuer };
  if (portal && bofa.error) return { stage: "result", issuer };
  if (!operation) return { stage: "choose_issuer", issuer };
  if (hasSavedActivations(operation)) {
    return { stage: "complete", issuer };
  }
  if ((portal && bofa.state?.reviewFinished) ||
      (!snapshot.active && operation.phase === "ready_to_add") ||
      (operation.phase === "cancelled" && !operation.added)) {
    return { stage: "choose_issuer", issuer };
  }
  if (!portal && !snapshot.active) return { stage: "result", issuer };
  if (["opening", "waiting_for_login", "checking"].includes(operation.phase)) {
    return { stage: "check_offers", issuer };
  }
  if (["ready_to_add", "ready", "adding", "activating"].includes(operation.phase)) {
    return { stage: "review_offers", issuer };
  }
  return { stage: "result", issuer };
}
