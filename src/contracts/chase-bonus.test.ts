import { expect, it } from "vitest";
import { chaseBonusCardDigits, describeChaseBonuses, readChaseBonusResult } from "./chase-bonus";

it("uses only valid card suffixes from the synced wallet and submits each once", () => {
  expect(chaseBonusCardDigits({
    cardName: null, lastFourDigits: "1234", pendingPoints: null, availablePoints: null, benefits: [],
    _allCards: [{ lastFourDigits: "1234" }, { lastFourDigits: "0001" }, { lastFourDigits: "1234" },
      { lastFourDigits: "12345678" }, null],
  })).toEqual(["1234", "0001"]);
});

it("separates confirmed Chase bonuses, unsuccessful attempts and skipped bonuses", () => {
  const result = readChaseBonusResult("1234", {
    offersFound: 3, enrollments: [
      { offerName: "A", success: true },
      { offerName: "B", success: false, error: "raw response" },
    ],
  });
  expect(describeChaseBonuses(result)).toBe("•••• 1234\nA · Activated\nB · Not confirmed\n1 unavailable for activation");
  expect(describeChaseBonuses(readChaseBonusResult("1234", { offersFound: 0, enrollments: [] })))
    .toContain("No matching bonuses");
  for (const raw of [null, { ok: true }, { error: "Unknown", offersFound: 0, enrollments: [] }]) {
    expect(describeChaseBonuses(readChaseBonusResult("1234", raw))).toContain("Couldn’t verify");
  }
});
