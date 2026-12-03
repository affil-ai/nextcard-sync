import type { ProviderSyncTabOpener } from "../core/tab-utils";
import type {
  CapitalOneLoyaltyData,
  ProviderId,
  PushToNextCardResult,
} from "../../lib/types";
import type { ProviderDefinition } from "../../providers/provider-registry";
import type { createRuntimeStateStore } from "../core/runtime-state";
import {
  navigateAndWait,
  triggerExtraction,
} from "../core/tab-utils";

type RuntimeStateStore = ReturnType<typeof createRuntimeStateStore>;

interface TravelCreditData {
  remaining: number;
  total: number;
  period: string | null;
}

interface CapitalOneSummaryCard {
  name: string;
  lastDigits: string;
}

interface CapitalOneSyncDeps {
  openSyncTab: ProviderSyncTabOpener;
  providerRegistry: Record<ProviderId, ProviderDefinition>;
  stateStore: RuntimeStateStore;
  extensionNavigatingTabs: Set<number>;
  capitalOneTravelRedirects: Map<number, (url: string) => boolean>;
  waitForGenericLoginAndExtract: (
    providerId: "capitalone",
    attemptId: string,
    tabId: number,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  isProviderAttemptMessage: (
    message: Record<string, unknown>,
    providerId: "capitalone",
    attemptId: string,
    type?: string,
  ) => boolean;
  pushToNextCard: (
    providerId: "capitalone",
    data: unknown,
  ) => Promise<PushToNextCardResult>;
}

type CapitalOneBenefit = CapitalOneLoyaltyData["benefits"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function parseDollarAmount(value: string) {
  const match = value.match(/\$([\d,]+(?:\.\d{1,2})?)/);
  if (!match) return null;

  const amount = Number.parseFloat(match[1].replace(/,/g, ""));
  return Number.isFinite(amount) ? amount : null;
}

function parseCapturedDollarAmount(value: string | undefined) {
  if (!value) return null;
  const amount = Number.parseFloat(value.replace(/,/g, ""));
  return Number.isFinite(amount) ? amount : null;
}

function findDollarNearLabel(lines: string[], label: RegExp) {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const labelMatch = line.match(label);
    if (!labelMatch) continue;

    const labelIndex = labelMatch.index ?? 0;
    const afterLabel = line.slice(labelIndex + labelMatch[0].length);
    const beforeLabel = line.slice(0, labelIndex);
    const inlineAmount =
      parseDollarAmount(afterLabel) ?? parseDollarAmount(beforeLabel);
    if (inlineAmount != null) return inlineAmount;

    for (const candidate of [lines[index + 1] ?? "", lines[index - 1] ?? ""]) {
      const amount = parseDollarAmount(candidate);
      if (amount != null) return amount;
    }
  }

  return null;
}

export function parseCapitalOneTravelCreditSnapshot(input: {
  topLines: string[];
  activityLines: string[];
}): TravelCreditData | null {
  const activityText = input.activityLines.join("\n");
  const remaining = findDollarNearLabel(
    input.topLines,
    /available\s+to\s+spend\s+on\s+travel|available/i,
  );
  if (remaining == null) return null;

  const grantMatch = activityText.match(
    /ANNUAL TRAVEL CREDIT[\s\S]{0,240}?\+\s*\$([\d,]+(?:\.\d{1,2})?)/i,
  );
  const grantedAmount = parseCapturedDollarAmount(grantMatch?.[1]);
  const displayedAnnualAmount = findDollarNearLabel(
    input.topLines,
    /^annual\s+travel\s+credit$/i,
  );
  const total = Math.max(
    remaining,
    grantedAmount ?? displayedAnnualAmount ?? remaining,
  );

  const renewLine = input.topLines.find((line) => /^Renews\s+/i.test(line));
  const period = renewLine ? renewLine.trim() : null;
  return { remaining, total, period };
}

function readSummaryCards(value: unknown): CapitalOneSummaryCard[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!isRecord(entry)) {
      return [];
    }

    const name = readString(entry.name);
    const lastDigits = readString(entry.lastDigits);
    if (!name || !lastDigits) {
      return [];
    }

    return [{ name, lastDigits }];
  });
}

export function createCapitalOneSync(options: CapitalOneSyncDeps) {
  function setCapitalOneProgress(
    message: string,
    status: "extracting" | "detecting_login" | "waiting_for_login" = "extracting",
  ) {
    options.stateStore.updateProvider("capitalone", {
      status,
      progressMessage: message,
    });
  }

  function waitForCapitalOneMessage(
    attemptId: string,
    messageType: string,
    timeoutMs = 60000,
  ) {
    let cleanup = () => {};
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error("Could not read your Capital One rewards balance. Open the rewards page, complete any security verification, then retry syncing."));
      }, timeoutMs);

      function listener(
        message: Record<string, unknown>,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response?: unknown) => void,
      ) {
        if (
          options.isProviderAttemptMessage(
            message,
            "capitalone",
            attemptId,
            messageType,
          )
        ) {
          cleanup();
          sendResponse({ ok: true });
          resolve(message);
          return true;
        }
      }

      cleanup = () => {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(listener);
      };

      chrome.runtime.onMessage.addListener(listener);
    });

    return { promise, cancel: () => cleanup() };
  }

  function getCapitalOneTotalRewards(result: Record<string, unknown>) {
    const data = isRecord(result.data) ? result.data : {};
    return readNumber(result.totalRewards) ?? readNumber(data.availablePoints);
  }

  async function scrapeCapitalOneTravelCredits(tabId: number, signal: AbortSignal) {
    // The annual credit balance lives in Capital One Travel, so we read it there.
    setCapitalOneProgress("Opening Capital One Travel credits...");
    await navigateAndWait(
      tabId,
      "https://travel.capitalone.com/travel-offers/#offers",
      options.extensionNavigatingTabs,
      signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5000));
    signal.throwIfAborted();

    setCapitalOneProgress("Finding Capital One travel credit activity...");
    const clickResults = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const elements = document.querySelectorAll("a, button");
        for (const element of elements) {
          if (element.textContent?.trim().includes("View activity")) {
            if (element instanceof HTMLElement) {
              element.click();
              return true;
            }
          }
        }
        return false;
      },
    });

    if (clickResults[0]?.result !== true) {
      console.warn("[NextCard SW] CapitalOne: 'View activity' button not found");
      return null;
    }

    await new Promise((resolve) => setTimeout(resolve, 3000));
    signal.throwIfAborted();

    setCapitalOneProgress("Reading Capital One travel credit balance...");
    const scrapeResults = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        function getVisibleLines(element: Element) {
          const text = element instanceof HTMLElement
            ? element.innerText
            : element.textContent ?? "";
          return text
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        }

        const modal = document.querySelector(
          ".travel-credit-history-modal-root, .travel-credit-history-modal-content",
        );
        if (!modal) {
          return null;
        }

        const topSection = modal.querySelector(
          ".travel-credit-history-modal-top-section",
        );
        if (!topSection) {
          return null;
        }

        const topLines = getVisibleLines(topSection);
        const bottomSection = modal.querySelector(
          ".travel-credit-history-modal-bottom-section",
        );
        const bottomLines = bottomSection ? getVisibleLines(bottomSection) : [];
        return { topLines, activityLines: bottomLines };
      },
    });

    const scraped = scrapeResults[0]?.result;
    if (!isRecord(scraped)) {
      return null;
    }
    const topLines = Array.isArray(scraped.topLines)
      ? scraped.topLines.filter((line): line is string => typeof line === "string")
      : [];
    const activityLines = Array.isArray(scraped.activityLines)
      ? scraped.activityLines.filter((line): line is string => typeof line === "string")
      : [];
    const travelCredit = parseCapitalOneTravelCreditSnapshot({
      topLines,
      activityLines,
    });
    if (!travelCredit) {
      return null;
    }
    return travelCredit;
  }

  async function capitalOneFinalize(
    attemptId: string,
    result: Record<string, unknown>,
    travelCredit: TravelCreditData | null = null,
  ) {
    const data = isRecord(result.data) ? result.data : {};
    const cards = readSummaryCards(result.cards);
    const totalRewards =
      readNumber(result.totalRewards) ?? readNumber(data.availablePoints);
    const rewardsLabel =
      readString(result.rewardsLabel) ?? readString(data.rewardsLabel) ?? "Rewards";

    const travelCreditBenefit: CapitalOneBenefit | null = travelCredit
      ? {
          name: "Annual Travel Credit",
          amountUsed:
            Math.round((travelCredit.total - travelCredit.remaining) * 100) / 100,
          totalAmount: travelCredit.total,
          remaining: travelCredit.remaining,
          period: travelCredit.period,
        }
      : null;

    const benefits = travelCreditBenefit ? [travelCreditBenefit] : [];

    const allCards = cards.length > 0
      ? cards.map((card, index) => {
          const isTopCard =
            card.name.toLowerCase().includes("venture x")
            || (index === 0 && cards.length === 1);
          return {
            cardName: `${card.name} (${card.lastDigits})`,
            lastFourDigits: card.lastDigits,
            availablePoints: index === 0 ? totalRewards : null,
            pendingPoints: null,
            rewardsLabel,
            benefits: isTopCard ? benefits : [],
          };
        })
      : [{
          cardName: readString(data.cardName),
          lastFourDigits: readString(data.lastFourDigits),
          availablePoints: totalRewards,
          pendingPoints: null,
          rewardsLabel,
          benefits,
        }];

    const primaryCard = allCards[0];
    const fullData: CapitalOneLoyaltyData = {
      cardName: primaryCard.cardName,
      lastFourDigits: primaryCard.lastFourDigits ?? null,
      availablePoints: totalRewards,
      pendingPoints: null,
      rewardsLabel,
      benefits: primaryCard.benefits,
    };

    const multiCardData = allCards.length > 1
      ? { ...fullData, _allCards: allCards }
      : fullData;

    options.stateStore.assertRunActive("capitalone", attemptId);
    setCapitalOneProgress("Saving Capital One rewards to nextcard...");
    options.stateStore.updateProvider("capitalone", {
      status: "extracting",
      data: multiCardData,
      error: null,
      progressMessage: "Saving Capital One rewards to nextcard...",
    });

    options.stateStore.assertRunActive("capitalone", attemptId);
    const pushResult = await options.pushToNextCard("capitalone", multiCardData);
    if (!pushResult.ok && !pushResult.awaitingConfirmation) {
      console.warn("[NextCard SW] CapitalOne push failed:", pushResult.error);
    }
    options.stateStore.finishSyncRun("capitalone", attemptId);
  }

  return async function startCapitalOneSync() {
    const attemptId = options.stateStore.beginSyncRun("capitalone").attemptId;
    const definition = options.providerRegistry.capitalone;
    options.stateStore.updateProvider("capitalone", {
      status: "detecting_login",
      error: null,
      progressMessage: "Opening Capital One...",
    });

    try {
      const tabId = await options.openSyncTab("capitalone", attemptId);

      // The account URL can appear before authentication and 2FA have finished.
      // Wait for the content script's authenticated page evidence instead.
      setCapitalOneProgress("Complete Capital One sign-in and any security verification. We'll wait here.", "waiting_for_login");
      let summaryResult = await options.waitForGenericLoginAndExtract(
        "capitalone", attemptId, tabId, 10 * 60_000,
      );
      options.stateStore.assertRunActive("capitalone", attemptId);

      if (getCapitalOneTotalRewards(summaryResult) == null) {
        try {
          setCapitalOneProgress("Opening Capital One rewards balance...");
          await navigateAndWait(
            tabId,
            "https://myaccounts.capitalone.com/rewards",
            options.extensionNavigatingTabs,
          );
          await new Promise((resolve) => setTimeout(resolve, 3000));
          const rewardsMessage = waitForCapitalOneMessage(
            attemptId,
            "CAPITALONE_REWARDS_DONE",
          );
          setCapitalOneProgress("Reading Capital One rewards balance...");
          try {
            await triggerExtraction({
              providerId: "capitalone",
              attemptId,
              tabId,
              assertRunActive: options.stateStore.assertRunActive,
            });
          } catch (error) {
            rewardsMessage.cancel();
            throw error;
          }
          const rewardsResult = await rewardsMessage.promise;
          const miles = readNumber(rewardsResult.miles);
          if (miles != null) {
            const summaryData = isRecord(summaryResult.data)
              ? summaryResult.data
              : {};
            summaryResult = {
              ...summaryResult,
              data: {
                ...summaryData,
                availablePoints: miles,
                cardName:
                  readString(summaryData.cardName) ??
                  readString(rewardsResult.cardName),
              },
              totalRewards: miles,
              rewardsLabel:
                readString(summaryResult.rewardsLabel) ??
                readString(rewardsResult.rewardsLabel) ??
                "Miles",
            };
          }
        } catch (error) {
          console.warn(
            "[NextCard SW] CapitalOne: failed to scrape rewards page balance:",
            error,
          );
        }
      }

      options.stateStore.assertRunActive("capitalone", attemptId);
      // An unreadable balance is unknown, never a successful empty sync. Keep
      // the rewards page open so the user can verify the amount and retry.
      if (getCapitalOneTotalRewards(summaryResult) == null) {
        throw new Error("Could not read your Capital One rewards balance. Open the rewards page, complete any security verification, then retry syncing.");
      }

      const travelAbort = new AbortController();
      const cancellation = options.stateStore.createRunCancelSignal("capitalone", attemptId);
      let finishBusinessRedirect = () => {};
      const businessRedirect = new Promise<null>((resolve) => {
        finishBusinessRedirect = () => resolve(null);
      });
      function handleBusinessRedirect(url: string) {
        if (!options.stateStore.isRunActive("capitalone", attemptId)) return false;
        if (new URL(url).origin !== "https://businesstravel.capitalone.com") return false;
        finishBusinessRedirect();
        travelAbort.abort();
        return true;
      }
      options.capitalOneTravelRedirects.set(tabId, handleBusinessRedirect);
      try {
        // Business Travel is a terminal result for the optional credit lookup.
        // The rewards balance was already read and can still be saved.
        const travelCredit = await Promise.race([
          scrapeCapitalOneTravelCredits(tabId, travelAbort.signal).catch((error) => {
            if (!travelAbort.signal.aborted) {
              console.warn("[NextCard SW] CapitalOne: failed to scrape travel credits:", error);
            }
            return null;
          }),
          businessRedirect,
          cancellation.promise,
        ]);
        await capitalOneFinalize(attemptId, summaryResult, travelCredit);
      } finally {
        cancellation.cancel();
        if (options.capitalOneTravelRedirects.get(tabId) === handleBusinessRedirect) {
          options.capitalOneTravelRedirects.delete(tabId);
        }
        travelAbort.abort();
      }
    } catch (error) {
      if (options.stateStore.wasRunCancelled("capitalone", attemptId, error)) {
        return;
      }

      const errorMessage =
        error instanceof Error ? error.message : "Sync failed";
      options.stateStore.updateProvider("capitalone", {
        status: "error",
        error: errorMessage,
        progressMessage: null,
      });
      console.error("[NextCard SW] CapitalOne sync error:", error);
    } finally {
      options.stateStore.finishSyncRun("capitalone", attemptId);
    }
  };
}
