// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { openOffers, openRewards } from "./shared";
import { setDisplayedHouseholdScope } from "../state";
import type { HouseholdExtensionContext } from "../../lib/household-context";

afterEach(() => { setDisplayedHouseholdScope(null, null); vi.unstubAllGlobals(); });

it("preserves the selected household member when opening program details", async () => {
  const create = vi.fn();
  vi.stubGlobal("chrome", { tabs: { create, query: async () => [] } });
  const context: HouseholdExtensionContext = {
    protocolVersion: 2, minimumExtensionVersion: "0.8.1", recommendedExtensionVersion: "0.9.3", accountScopeId: "household", contextRevision: "1",
    primaryMemberId: "primary", householdActivated: true,
    capabilities: { householdReads: true, householdWrites: true, loyaltyReads: true, loyaltyWrites: true, memberIssuerCardSync: true, memberOfferReads: true, memberOfferWrites: true, combinedReads: true },
    members: [
      { id: "primary", displayName: "Primary", isPrimary: true, lifecycleVersion: 1 },
      { id: "member-2", displayName: "Mom", isPrimary: false, lifecycleVersion: 1 },
      { id: "member-3", displayName: "Dad", isPrimary: false, lifecycleVersion: 1 },
    ],
  };
  setDisplayedHouseholdScope(context, "member-2");
  await openRewards("/dashboard/rewards?program=marriott&q=Marriott+Bonvoy");
  const memberUrl = new URL(create.mock.calls[0][0].url);
  expect(memberUrl.searchParams.get("member")).toBe("member-2");
  expect(memberUrl.searchParams.get("assignedTo")).toBe("member-2");
  expect(memberUrl.searchParams.get("program")).toBe("marriott");
  expect(memberUrl.searchParams.has("q")).toBe(false);
  setDisplayedHouseholdScope(context, "member-3");
  await openRewards("/dashboard/rewards?program=marriott&member=member-2");
  expect(new URL(create.mock.calls[1][0].url).searchParams.get("member")).toBe("member-3");
  await openOffers("Coffee & Tea");
  const wallet = new URL(create.mock.calls[2][0].url);
  expect(wallet.searchParams.get("assignedTo")).toBe("member-3");
  expect(wallet.searchParams.get("member")).toBe("member-3");
  expect(wallet.searchParams.get("q")).toBe("Coffee & Tea");
  expect(wallet.searchParams.get("sort")).toBe('[{"id":"recent","desc":true}]');
  setDisplayedHouseholdScope(context, "primary");
  await openRewards("/dashboard/rewards?program=marriott&member=member-2");
  expect(new URL(create.mock.calls[3][0].url).searchParams.has("member")).toBe(false);
  await openOffers();
  const all = new URL(create.mock.calls[4][0].url);
  expect(all.searchParams.has("assignedTo")).toBe(false);
  expect(all.searchParams.has("q")).toBe(false);
});

it("reuses the right profile's Offers tab without reloading it on a second click", async () => {
  const create = vi.fn();
  const update = vi.fn();
  const tabs = [
    { id: 1, active: true, url: "https://nextcard.com/dashboard/offers?member=other" },
    { id: 2, active: false, url: "https://www.nextcard.com/dashboard/offers/?q=old" },
    { id: 3, active: false, url: "https://nextcard.com/dashboard/offers-archive" },
  ];
  const query = vi.fn(async () => tabs);
  vi.stubGlobal("chrome", { tabs: { create, update, query } });
  const activation = { issuer: "chase", instants: [1796905800000] } satisfies Parameters<typeof openOffers>[1];
  await Promise.all([openOffers(null, activation), openOffers(null, activation)]);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ currentWindow: true }));
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(2, { active: true, url: expect.stringContaining("activation=chase.1796905800000") });
  const current = new URL(update.mock.calls[0][1].url);
  current.hostname = "www.nextcard.com";
  current.searchParams.sort();
  tabs[1].url = current.href;
  await openOffers(null, activation);
  expect(update).toHaveBeenLastCalledWith(2, { active: true });
  tabs[1].active = true;
  await openOffers(null, activation);
  expect(update).toHaveBeenCalledTimes(2);
  expect(create).not.toHaveBeenCalled();
});

it("creates one new tab if the matching dashboard was closed during the lookup", async () => {
  const create = vi.fn();
  const update = vi.fn().mockRejectedValue(new Error("closed"));
  const get = vi.fn().mockRejectedValue(new Error("closed"));
  const query = async () => [{ id: 4, active: false, url: "https://nextcard.com/dashboard/rewards" }];
  vi.stubGlobal("chrome", { tabs: { create, update, get, query } });
  await openRewards("/dashboard/rewards?program=chase");
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({ active: true, url: "https://nextcard.com/dashboard/rewards?program=chase" });
});

it("leaves other members, a pending navigation and other dashboard tools untouched", async () => {
  const create = vi.fn();
  const update = vi.fn();
  const query = async () => [
    { id: 10, url: "https://nextcard.com/dashboard/offers?member=other" },
    { id: 11, url: "https://nextcard.com/dashboard/offers", pendingUrl: "https://nextcard.com/dashboard/cards" },
    { id: 12, url: "https://nextcard.com/dashboard/offers/terms" },
    { id: 13, url: "https://unrelated.invalid/dashboard/offers" },
  ];
  vi.stubGlobal("chrome", { tabs: { create, update, query } });
  await openOffers();
  expect(update).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
});
