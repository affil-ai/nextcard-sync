import type { VerifiedSession } from "./offer-discovery";

export interface OfferProgram {
  verifiedSession: () => Promise<VerifiedSession | null>;
  activate: (target: {
    runId: string;
    reviewId: string;
    cardId: string;
    offerId: string;
  }) => Promise<"added" | "failed" | "unknown">;
}
