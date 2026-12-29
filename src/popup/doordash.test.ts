// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountDoorDashProvider } from "./doordash";
import { getDisplayedRewardsMemberId } from "./state";
vi.mock("./state", () => ({ getDisplayedRewardsMemberId: vi.fn(() => null) }));
import { normalizeDoorDashReads } from "../providers/doordash";

vi.mock("../lib/auth", () => ({
  getAuth: vi.fn(async () => ({
    token: "test-token",
    name: null,
    email: null,
    signedInAt: "login-a",
  })),
  getAuthGeneration: () => 1,
}));
let localValues: Record<string, unknown>;
let sendMessage: ReturnType<typeof vi.fn>;
let queryTabs: ReturnType<typeof vi.fn>;
let getTab: ReturnType<typeof vi.fn>;
let tabUpdated:
  | ((id: number, change: chrome.tabs.TabChangeInfo) => void)
  | undefined;
beforeEach(() => {
  vi.mocked(getDisplayedRewardsMemberId).mockReturnValue(null);
  localValues = {};
  tabUpdated = undefined;
  getTab = vi.fn(async (id: number) => ({ id, status: "complete", url: "https://www.doordash.com/manage-subscription" }));
  document.body.innerHTML =
    '<select id="householdMemberSelect"></select><section id="toolsTabPanel"></section><section id="syncTabPanel"><section id="doorDashProvider"></section></section>';
  sendMessage = vi.fn(async (message: { type: string }) =>
    message.type === "DOORDASH_BENEFITS" ? expectedReply()
      : message.type === "DOORDASH_USAGE_OPTIONS" ? { ok: true, options: [{ cardCreditId: "credit-a", label: "DoorDash grocery", periodStart: "2026-10-01", periodEnd: "2026-12-31", maxUses: 1, amountPerUse: 10, recordedUses: 0, recordedAmount: 0, availability: "unknown" }] }
      : message.type === "DOORDASH_TEST_CARDS"
      ? {
          ok: true,
          cards: [
            {
              userCardId: "card-a",
              name: "My card",
              catalogName: "Chase Freedom",
              lastFourDigits: "1234",
            },
          ],
        }
      : {
          ok: true,
          snapshot: normalizeDoorDashReads(
            [
              {
                source: "subscription",
                status: "ok",
                data: { plan_id: "plan-a", subscription_status: "ACTIVE", is_eligible_for_benefits: true },
              },
              {
                source: "validation:1",
                status: "ok",
                data: {
                  consumer_subscription_plan_benefit_membership_type:
                    "ChaseFreedom",
                },
              },
            ],
            "2026-10-16T12:00:00Z",
            "account-a",
          ),
        },
  );
  queryTabs = vi.fn(async () => [
    { id: 1, title: "DoorDash account A", active: true },
  ]);
  vi.stubGlobal("chrome", {
    tabs: {
      sendMessage: vi.fn(async () => ({ ok: true })),
      query: queryTabs,
      create: vi.fn(async () => ({ id: 3, status: "complete" })),
      update: vi.fn(async (id: number) => ({ id, status: "complete", url: "https://www.doordash.com/manage-subscription" })),
      get: getTab,
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: {
        addListener: vi.fn((listener: typeof tabUpdated) => {
          tabUpdated = listener;
        }),
        removeListener: vi.fn(),
      },
    },
    runtime: { id: "test", sendMessage, onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
    storage: {
      local: {
        get: vi.fn(async (key: string | string[]) => Object.fromEntries(
          (Array.isArray(key) ? key : [key]).map(name => [name, localValues[name]]),
        )),
        set: vi.fn(async (values: Record<string, unknown>) => {
          Object.assign(localValues, values);
        }),
      },
      onChanged: { addListener: vi.fn() },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());
function button() {
  const value = document.querySelector("#doorDashCheck");
  if (!(value instanceof HTMLButtonElement))
    throw new Error("Missing check button");
  return value;
}
it("renders empty campaigns as unobserved and clears results when switching accounts", async () => {
  queryTabs.mockResolvedValue([
    { id: 1, title: "DoorDash account A", active: true },
    { id: 2, title: "DoorDash account B" },
  ]);
  mountDoorDashProvider();
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  button().click();
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  expect(sendMessage).toHaveBeenCalledWith({ type: "DOORDASH_TEST_CHECK", tabId: 1 });
  expect(document.getElementById("doorDashTab")?.hidden).toBe(false);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Choose your linked card."));
  expect(document.body.textContent).not.toContain("Technical details");
  expect(document.body.textContent).not.toContain("Copy diagnostics");
  expect(document.body.textContent).not.toContain("plan-a");
  const select = document.querySelector("#doorDashTab");
  if (!(select instanceof HTMLSelectElement))
    throw new Error("Missing tab selector");
  select.value = "2";
  select.dispatchEvent(new Event("change"));
  expect(document.body.textContent).not.toContain("plan-a");
  button().click();
  await vi.waitFor(() =>
    expect(sendMessage).toHaveBeenCalledWith({
      type: "DOORDASH_TEST_CHECK",
      tabId: 2,
    }),
  );
});
it("removes previous account results when a refresh fails", async () => {
  mountDoorDashProvider();
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  button().click();
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Choose your linked card."));
  sendMessage.mockResolvedValueOnce({ ok: false, error: "Sign in again" });
  button().click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Sign in again"),
  );
  expect(document.body.textContent).not.toContain("plan-a");
  expect(button().disabled).toBe(false);
});
it("requires a card choice and only reports success after the backend acknowledges saving", async () => {
  mountDoorDashProvider();
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  button().click();
  const save = document.querySelector("#doorDashSave");
  const cards = document.querySelector("#doorDashCard");
  if (
    !(save instanceof HTMLButtonElement) ||
    !(cards instanceof HTMLSelectElement)
  )
    throw new Error("Missing save controls");
  await vi.waitFor(() => expect(cards.options.length).toBe(2));
  expect(save.disabled).toBe(true);
  cards.value = "card-a";
  cards.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  sendMessage.mockResolvedValueOnce({
    ok: true,
    saved: 1,
    snapshot: normalizeDoorDashReads([], "2026-10-16T12:00:00Z", "account-a"),
  });
  save.click();
  await vi.waitFor(() =>
    expect(document.querySelector(".provider-last-sync")?.textContent).toBe("Synced just now"),
  );
  expect(sendMessage).toHaveBeenCalledWith({
    type: "DOORDASH_TEST_SAVE",
    userCardId: "card-a",
  });
});
it("reuses an existing account association on later syncs", async () => {
  const checked = normalizeDoorDashReads(
    [
      {
        source: "validation:1",
        status: "ok",
        data: {
          consumer_subscription_plan_benefit_membership_type: "ChaseFreedom",
        },
      },
    ],
    "2026-10-16T12:00:00Z",
    "account-a",
  );
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") return expectedReply("likely_used");
    if (message.type === "DOORDASH_TEST_CARDS")
      return {
        ok: true,
        cards: [
          {
            userCardId: "card-a",
            name: "My card",
            catalogName: "Chase Freedom",
            lastFourDigits: "1234",
          },
        ],
        connectedUserCardId: "card-a",
      };
    if (message.type === "DOORDASH_TEST_SAVE")
      return { ok: true, saved: 1, snapshot: checked };
    return { ok: true, snapshot: checked };
  });
  mountDoorDashProvider();
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  button().click();
  await vi.waitFor(() =>
    expect(document.querySelector(".provider-last-sync")?.textContent).toBe("Synced just now"),
  );
  expect(sendMessage).toHaveBeenCalledWith({
    type: "DOORDASH_TEST_SAVE",
    userCardId: "card-a",
  });
});

it("keeps setup collapsed in Rewards and skips the tab picker for a single account", async () => {
  mountDoorDashProvider();
  const panel = document.getElementById("doorDashProvider");
  expect(panel?.parentElement?.id).toBe("syncTabPanel");
  expect(document.getElementById("toolsTabPanel")?.children.length).toBe(0);
  const setup = document.getElementById("doorDashConnection");
  expect(setup?.hidden).toBe(true);
  expect(button().textContent).toBe("Connect");
  button().click();
  await vi.waitFor(() =>
    expect(sendMessage).toHaveBeenCalledWith({
      type: "DOORDASH_TEST_CHECK",
      tabId: 1,
    }),
  );
  expect(document.getElementById("doorDashTab")?.hidden).toBe(true);
  const technical = document.querySelector(".doordash-technical");
  expect(technical instanceof HTMLDetailsElement && technical.open).toBe(false);
});

it("clears the linked card summary when the household profile changes", async () => {
  const checked = normalizeDoorDashReads(
    [
      {
        source: "validation:1",
        status: "ok",
        data: {
          consumer_subscription_plan_benefit_membership_type: "ChaseFreedom",
        },
      },
    ],
    "2026-10-16T12:00:00Z",
    "account-a",
  );
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") return expectedReply("likely_used");
    if (message.type === "DOORDASH_TEST_CARDS")
      return {
        ok: true,
        cards: [
          {
            userCardId: "card-a",
            name: "My card",
            catalogName: "Chase Freedom",
            lastFourDigits: null,
          },
        ],
        connectedUserCardId: "card-a",
      };
    if (message.type === "DOORDASH_TEST_SAVE")
      return { ok: true, saved: 1, snapshot: checked };
    return { ok: true, snapshot: checked };
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(document.querySelector(".provider-last-sync")?.textContent).toBe("Synced just now"));
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  document
    .getElementById("householdMemberSelect")
    ?.dispatchEvent(new Event("change"));
  expect(button().textContent).toBe("Connect");
  expect(
    document.querySelector(".doordash-provider-subtitle")?.textContent,
  ).toBe("Chase credits");
  expect(document.querySelector(".provider-last-sync")?.textContent).toBe("");
});

it("ignores an earlier profile's save response after switching household members", async () => {
  let resolveSave: ((response: unknown) => void) | undefined;
  const saveReply = new Promise((resolve) => { resolveSave = resolve; });
  sendMessage.mockImplementation(async (request: { type: string }) => {
    if (request.type === "DOORDASH_BENEFITS") return expectedReply();
    if (request.type === "DOORDASH_TEST_CARDS") return {
      ok: true, connectedUserCardId: "card-a",
      cards: [{ userCardId: "card-a", name: "Old card", catalogName: "Chase Freedom", lastFourDigits: "1111" }],
    };
    if (request.type === "DOORDASH_TEST_SAVE") return saveReply;
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "DOORDASH_TEST_SAVE", userCardId: "card-a" }));
  document.getElementById("householdMemberSelect")?.dispatchEvent(new Event("change"));
  resolveSave?.({ ok: true, saved: 1, snapshot: eligibleSnapshot() });
  await saveReply;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(document.body.textContent).not.toContain("Old card");
  expect(document.getElementById("doorDashDashboard")).toBeNull();
  expect(chrome.storage.local.set).not.toHaveBeenCalled();
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "DOORDASH_USAGE_OPTIONS" }));
});

it("restores the saved provider summary only for the same Nextcard login and profile", async () => {
  const snapshot = normalizeDoorDashReads(
    [
      {
        source: "validation:1",
        status: "ok",
        data: {
          consumer_subscription_plan_benefit_membership_type: "ChaseFreedom",
        },
      },
    ],
    "2026-10-16T12:00:00Z",
    "account-a",
  );
  localValues[`nextcard_doordash_provider_view_v2::${JSON.stringify(["login-a", null, null, null])}`] = {
    scopeKey: JSON.stringify(["login-a", null, null, null]),
    cardLabel: "My connected card",
    snapshot,
  };
  mountDoorDashProvider();
  await vi.waitFor(() => expect(button().textContent).toBe("Sync again"));
  expect(
    document.querySelector(".doordash-provider-subtitle")?.textContent,
  ).toBe("My connected card");
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(sendMessage).not.toHaveBeenCalled();
});
it("does not restore a different login's saved card", async () => {
  localValues[`nextcard_doordash_provider_view_v2::${JSON.stringify(["login-a", null, null, null])}`] = {
    scopeKey: JSON.stringify(["another-login", null, null, null]),
    cardLabel: "Someone else's card",
    snapshot: normalizeDoorDashReads([], "2026-10-16T12:00:00Z", "account-a"),
  };
  mountDoorDashProvider();
  await vi.waitFor(() =>
    expect(chrome.storage.local.get).toHaveBeenCalledWith(
      `nextcard_doordash_provider_view_v2::${JSON.stringify(["login-a", null, null, null])}`,
    ),
  );
  expect(button().textContent).toBe("Connect");
  expect(document.body.textContent).not.toContain("Someone else's card");
});

it("opens the selected account's DashPass page before reading benefits", async () => {
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() =>
    expect(sendMessage).toHaveBeenCalledWith({
      type: "DOORDASH_TEST_CHECK",
      tabId: 1,
    }),
  );
  expect(chrome.tabs.update).toHaveBeenCalledWith(1, {
    url: "https://www.doordash.com/manage-subscription",
    active: true,
  });
  expect(document.querySelector('label[for="doorDashCard"]')?.textContent).toBe(
    "Linked card in nextcard",
  );
});
it("creates a DashPass tab when DoorDash is not already open", async () => {
  queryTabs.mockResolvedValue([]);
  mountDoorDashProvider();
  const tile = document.querySelector('button[aria-controls="doorDashConnection"]');
  if (!(tile instanceof HTMLButtonElement)) throw new Error("Missing tile");
  tile.click();
  await vi.waitFor(() =>
    expect(sendMessage).toHaveBeenCalledWith({
      type: "DOORDASH_TEST_CHECK",
      tabId: 3,
    }),
  );
  expect(chrome.tabs.create).toHaveBeenCalledWith({
    url: "https://www.doordash.com/manage-subscription",
    active: true,
  });
  expect(document.body.textContent).not.toContain("Open DoorDash");
  expect(document.body.textContent).not.toContain("Connect again");
});

it("waits for the DashPass page to finish loading before checking the account", async () => {
  getTab.mockResolvedValue({ id: 1, status: "loading", url: "https://www.doordash.com/manage-subscription" });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(getTab).toHaveBeenCalledWith(1));
  expect(sendMessage).not.toHaveBeenCalled();
  getTab.mockResolvedValue({ id: 1, status: "complete", url: "https://www.doordash.com/manage-subscription" });
  tabUpdated?.(1, { status: "complete" });
  await vi.waitFor(() =>
    expect(sendMessage).toHaveBeenCalledWith({
      type: "DOORDASH_TEST_CHECK",
      tabId: 1,
    }),
  );
  expect(chrome.tabs.onUpdated.removeListener).toHaveBeenCalled();
});

function eligibleSnapshot() {
  const snapshot = normalizeDoorDashReads(
    [],
    "2026-10-18T12:00:00Z",
    "account-a",
  );
  return {
    ...snapshot,
    membership: ["ChaseFreedom"],
    planId: "plan-freedom",
    subscriptionStatus: "ACTIVE",
    eligibleForBenefits: true,
    billingInterval: "month",
    checkoutContextsChecked: 1,
    contexts: [
      {
        source: "placements:checkout:1",
        nonRestaurant: true,
        validationPassed: true,
      },
    ],
    checks: [
      "subscription",
      "membership",
      "carts",
      "placements:wallet",
      "placements:checkout:1",
      "validation:1",
      "account-verification",
    ].map((source) => ({ source, status: "ok" })),
  };
}

it("shows automatically saved inferred usage after the sync acknowledgement", async () => {
  let recordedUses = 0;
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") {
      const reply = expectedReply("likely_used");
      return { ...reply, benefits: reply.benefits.map((row) => ({ ...row, cardCreditId: "credit-a", recordedUses })) };
    }
    if (message.type === "DOORDASH_TEST_CARDS")
      return {
        ok: true,
        cards: [
          {
            userCardId: "card-a",
            name: "Chase Freedom",
            catalogName: "Chase Freedom",
            lastFourDigits: "1234",
          },
        ],
      };
    if (message.type === "DOORDASH_USAGE_OPTIONS")
      return {
        ok: true,
        options: [
          {
            cardCreditId: "credit-a",
            label: "DoorDash grocery",
            periodStart: "2026-10-01",
            periodEnd: "2026-12-31",
            maxUses: 1,
            amountPerUse: 10,
            recordedUses, recordedAmount: recordedUses * 10, availability: "likely_used",
          },
        ],
      };
    if (message.type === "DOORDASH_TEST_SAVE") {
      recordedUses = 1;
      return { ok: true, saved: 1, snapshot: eligibleSnapshot() };
    }
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Likely used"),
  );
  const cards = document.querySelector("#doorDashCard");
  if (!(cards instanceof HTMLSelectElement))
    throw new Error("Missing card picker");
  await vi.waitFor(() => expect(cards.options.length).toBe(2));
  cards.value = "card-a";
  cards.dispatchEvent(new Event("change"));
  expect(document.querySelector(".doordash-credit-row button")).toBeNull();
  const save = document.getElementById("doorDashSave");
  if (!(save instanceof HTMLButtonElement)) throw new Error("Missing save button");
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  save.click();
  await vi.waitFor(() =>
    expect(document.querySelectorAll('.doordash-credit-use[data-source="recorded"]').length).toBe(1),
  );
  expect(sendMessage).toHaveBeenCalledWith({ type: "DOORDASH_TEST_SAVE", userCardId: "card-a" });
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "DOORDASH_USAGE_CONFIRM" }));
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it("requires a use count for an unknown two-use credit and keeps failed saves retryable", async () => {
  let failSave = true;
  let recordedUses = 0;
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") return expectedReply("unknown", 2);
    if (message.type === "DOORDASH_TEST_CARDS")
      return {
        ok: true,
        cards: [
          {
            userCardId: "card-a",
            name: "My card",
            catalogName: "Chase Sapphire Reserve for Business",
            lastFourDigits: null,
          },
        ],
      };
    if (message.type === "DOORDASH_USAGE_OPTIONS")
      return {
        ok: true,
        options: [
          {
            cardCreditId: "credit-a",
            label: "DoorDash grocery",
            periodStart: "2026-10-01",
            periodEnd: "2026-10-31",
            maxUses: 2,
            amountPerUse: 10,
            recordedUses, recordedAmount: recordedUses * 10, availability: "unknown",
          },
        ],
      };
    if (message.type === "DOORDASH_USAGE_CONFIRM") {
      if (failSave) return { ok: false, error: "Save failed" };
      recordedUses = 2;
      return { ok: true, amountUsed: 20 };
    }
    return { ok: true, snapshot: { ...eligibleSnapshot(), membership: ["ChaseSapphireReserveBiz"] } };
  });
  mountDoorDashProvider();
  button().click();
  const cards = document.querySelector("#doorDashCard");
  if (!(cards instanceof HTMLSelectElement)) throw new Error("Missing cards");
  await vi.waitFor(() => expect(cards.options.length).toBe(2));
  cards.value = "card-a";
  cards.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(document.querySelector(".doordash-credit-row button")).not.toBeNull());
  Array.from(document.querySelectorAll("button"))
    .find((item) => item.textContent === "Mark as used")
    ?.click();
  const count = document.querySelector("#doorDashUsageCount");
  if (!(count instanceof HTMLSelectElement)) throw new Error("Missing count");
  await vi.waitFor(() => expect(count.options.length).toBe(3));
  expect(
    sendMessage.mock.calls.some(
      ([message]) => message.type === "DOORDASH_USAGE_CONFIRM",
    ),
  ).toBe(false);
  count.value = "2";
  count.dispatchEvent(new Event("change"));
  const confirm = Array.from(document.querySelectorAll("button")).find(
    (item) => item.textContent === "Mark as used" && !item.closest("[hidden]"),
  );
  confirm?.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Save failed"),
  );
  expect(document.querySelectorAll('.doordash-credit-use[data-used="true"]').length).toBe(0);
  failSave = false;
  confirm?.click();
  await vi.waitFor(() =>
    expect(document.querySelectorAll('.doordash-credit-use[data-used="true"]').length).toBe(2),
  );
  expect(sendMessage).toHaveBeenCalledWith({
    type: "DOORDASH_USAGE_CONFIRM",
    userCardId: "card-a",
    confirmation: {
      cardCreditId: "credit-a",
      periodStart: "2026-10-01",
      periodEnd: "2026-10-31",
      uses: 2,
    },
  });
});

it("does not infer usage from failed checks or an unvalidated checkout", async () => {
  const snapshot = eligibleSnapshot();
  sendMessage.mockResolvedValueOnce({
    ok: true,
    snapshot: {
      ...snapshot,
      checks: [
        ...snapshot.checks,
        { source: "placements:checkout:2", status: "error", error: "HTTP 403" },
      ],
    },
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Usage unknown"),
  );
  expect(document.body.textContent).not.toContain("appear to have been used");
});

it("blocks a mismatched linked card instead of automatically saving the Freedom account to Reserve", async () => {
  sendMessage.mockImplementation(async (message: { type: string }) =>
    message.type === "DOORDASH_TEST_CARDS"
      ? {
          ok: true,
          cards: [
            {
              userCardId: "card-a",
              name: "Travel card",
              catalogName: "Chase Sapphire Reserve",
              lastFourDigits: "1609",
            },
            {
              userCardId: "card-b",
              name: "Everyday card",
              catalogName: "Chase Freedom",
              lastFourDigits: "1234",
            },
          ],
          connectedUserCardId: "card-a",
        }
      : { ok: true, snapshot: eligibleSnapshot() },
  );
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() =>
    expect(document.querySelectorAll("#doorDashCard option").length).toBe(3),
  );
  expect(
    sendMessage.mock.calls.some(
      ([message]) => message.type === "DOORDASH_TEST_SAVE",
    ),
  ).toBe(false);
  const save = document.querySelector("#doorDashSave");
  const cards = document.querySelector("#doorDashCard");
  if (
    !(save instanceof HTMLButtonElement) ||
    !(cards instanceof HTMLSelectElement)
  )
    throw new Error("Missing card controls");
  expect(Array.from(cards.querySelectorAll("optgroup")).map((group) => group.label)).toEqual(["Matching cards", "Other cards"]);
  expect(cards.options[1]?.value).toBe("card-b");
  expect(cards.options[1]?.textContent).toBe("Chase Freedom (Everyday card) · 1234");
  expect(cards.options[2]?.textContent).toBe("Chase Sapphire Reserve (Travel card) · 1609");
  expect(save.disabled).toBe(true);
  expect(
    Array.from(cards.options).some((option) => option.value === "card-a"),
  ).toBe(true);
  cards.value = "card-a";
  cards.dispatchEvent(new Event("change"));
  expect(save.disabled).toBe(true);
  expect(document.getElementById("doorDashCardMismatch")?.textContent).toContain("Update it in nextcard");
  cards.value = "card-b";
  cards.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  expect(document.getElementById("doorDashCardMismatch")?.hidden).toBe(true);
});

it("offers profile or card management without rechecking DoorDash or changing accounts on a mismatch", async () => {
  const picker = document.getElementById("householdMemberSelect");
  if (!(picker instanceof HTMLSelectElement)) throw new Error("Missing household picker");
  const menu = document.createElement("details");
  menu.className = "user-menu";
  picker.before(menu);
  menu.append(picker);
  picker.add(new Option("Alex", "a"));
  picker.add(new Option("Jordan", "b"));
  const showPicker = vi.fn();
  Object.defineProperty(picker, "showPicker", { value: showPicker });
  sendMessage.mockImplementation(async (message: { type: string }) =>
    message.type === "DOORDASH_BENEFITS" ? { ok: true, benefits: [] }
    : message.type === "DOORDASH_TEST_CARDS"
      ? {
          ok: true,
          cards: [
            {
              userCardId: "marriott",
              name: "Chase Freedom",
              catalogName: "Marriott Bonvoy Boundless",
              lastFourDigits: "3412",
            },
            {
              userCardId: "reserve",
              name: "Chase Freedom",
              catalogName: "Chase Sapphire Reserve",
              lastFourDigits: "1609",
            },
          ],
        }
      : { ok: true, snapshot: eligibleSnapshot() },
  );
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("No matching card in this profile."),
  );
  expect(document.getElementById("doorDashCard")?.hidden).toBe(true);
  expect(document.getElementById("doorDashSave")?.hidden).toBe(true);
  expect(document.querySelector<HTMLElement>(".doordash-benefits")?.hidden).toBe(true);
  const tile = document.querySelector<HTMLButtonElement>('button[aria-controls="doorDashConnection"]');
  tile?.click();
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  tile?.click();
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(false);
  expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
  const switchProfile = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Switch profile");
  expect(switchProfile?.hidden).toBe(false);
  switchProfile?.click();
  expect(menu.open).toBe(true);
  expect(document.activeElement).toBe(picker);
  expect(showPicker).toHaveBeenCalledOnce();
  expect(picker.value).toBe("a");
  const cards = document.querySelector("#doorDashCard");
  const save = document.querySelector("#doorDashSave");
  if (
    !(cards instanceof HTMLSelectElement) ||
    !(save instanceof HTMLButtonElement)
  )
    throw new Error("Missing controls");
  expect(cards.options.length).toBe(3);
  expect(cards.options[1]?.textContent).toContain("Marriott Bonvoy Boundless");
  cards.value = "reserve";
  cards.dispatchEvent(new Event("change"));
  expect(document.getElementById("doorDashCardMismatch")?.textContent).toContain("Update it in nextcard");
  const manage = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Manage cards");
  manage?.click();
  await vi.waitFor(() => expect(chrome.tabs.create).toHaveBeenCalledOnce());
  expect(chrome.tabs.create).toHaveBeenCalledWith({ url: "https://nextcard.com/dashboard/cards", active: true });
  expect(save.disabled).toBe(true);
  picker.value = "b";
  picker.dispatchEvent(new Event("change"));
  expect(switchProfile?.hidden).toBe(true);
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(
    sendMessage.mock.calls.some(
      ([message]) => message.type === "DOORDASH_TEST_SAVE",
    ),
  ).toBe(false);
});

it("does not trust display names when the backend has not supplied catalog identity", async () => {
  sendMessage.mockImplementation(async (message: { type: string }) =>
    message.type === "DOORDASH_TEST_CARDS"
      ? {
          ok: true,
          cards: [
            {
              userCardId: "card-a",
              name: "Chase Freedom",
              lastFourDigits: "1609",
            },
          ],
        }
      : { ok: true, snapshot: eligibleSnapshot() },
  );
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain(
      "No matching card in this profile.",
    ),
  );
  const save = document.querySelector("#doorDashSave");
  expect(save instanceof HTMLButtonElement && save.disabled).toBe(true);
  expect(Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Switch profile")?.hidden).toBe(true);
  expect(document.querySelector<HTMLElement>(".doordash-benefits")?.hidden).toBe(false);
});


function expectedReply(availability: "available" | "likely_used" | "unknown" = "unknown", maxUses = 1) {
  return { ok: true, benefits: [{ key: "non-restaurant", label: "DoorDash grocery", frequency: maxUses === 2 ? "monthly" : "quarterly", periodStart: "2026-10-01", periodEnd: maxUses === 2 ? "2026-10-31" : "2026-12-31", maxUses, amountPerUse: 10, availability }] };
}

it.each([
  { availability: "available", maxUses: 1, manualAction: false },
  { availability: "available", maxUses: 2, manualAction: false },
  { availability: "unknown", maxUses: 1, manualAction: true },
  { availability: "unknown", maxUses: 2, manualAction: true },
] satisfies { availability: "available" | "unknown"; maxUses: number; manualAction: boolean }[])("shows manual entry=$manualAction for $maxUses uses when availability=$availability", async ({ availability, maxUses, manualAction }) => {
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") {
      const reply = expectedReply(availability, maxUses);
      return { ...reply, benefits: reply.benefits.map((benefit) => ({ ...benefit, cardCreditId: "credit-a", recordedUses: 0 })) };
    }
    if (message.type === "DOORDASH_TEST_CARDS") return { ok: true, cards: [] };
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider(); button().click();
  await vi.waitFor(() => expect(document.getElementById("doorDashCreditRows")?.textContent).toContain(availability === "available" ? "Available" : maxUses === 1 ? "Usage unknown" : "Availability could not be confirmed."));
  const actions = document.getElementById("doorDashCreditRows")?.querySelectorAll("button");
  expect(actions?.length).toBe(manualAction ? 1 : 0);
  if (manualAction) expect(actions?.[0]?.textContent).toBe("Mark as used");
});

it("checks a missing single-use credit before wallet linkage and identifies it as inferred", async () => {
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") return expectedReply("likely_used");
    if (message.type === "DOORDASH_TEST_CARDS") return { ok: true, cards: [] };
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider(); button().click();
  await vi.waitFor(() => expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("$10"));
  expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("Q4 2026");
  expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("Likely used");
  expect(document.querySelectorAll('.doordash-credit-use[data-used="true"]').length).toBe(0);
  expect(document.querySelector('.doordash-credit-use')?.getAttribute("data-source")).toBe("inferred");
  expect(document.querySelector('.doordash-credit-use')?.getAttribute("title")).toContain("not a recorded redemption");
  expect(document.body.textContent).not.toContain("No grocery or retail promo available");
});

it("explains an unavailable credit-details backend while keeping card matching usable", async () => {
  sendMessage.mockImplementation(async (message: { type: string }) => {
    if (message.type === "DOORDASH_BENEFITS") return { ok: false, error: "Credit details need the backend update. Your credits have not changed." };
    if (message.type === "DOORDASH_TEST_CARDS") return { ok: true, cards: [{ userCardId: "card-a", name: "Chase Freedom", catalogName: "Chase Freedom", lastFourDigits: "1234" }] };
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Choose your linked card."));
  expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("Credit details need the backend update");
  expect(document.body.textContent).not.toContain("Sync again.");
  expect(document.getElementById("doorDashCard")?.textContent).toContain("Chase Freedom");
});


it("starts connecting from one click on the compact benefit tile", async () => {
  mountDoorDashProvider();
  const tile = document.querySelector('button[aria-controls="doorDashConnection"]');
  if (!(tile instanceof HTMLButtonElement)) throw new Error("Missing DoorDash tile");
  expect(tile.textContent).toContain("Chase credits");
  expect(tile.querySelector("button")).toBeNull();
  tile.click();
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "DOORDASH_TEST_CHECK", tabId: 1 }));
  await vi.waitFor(() => expect(document.getElementById("doorDashConnection")?.hidden).toBe(false));
});

function setupHousehold() {
  const members = [
    { id: "member-a", displayName: "A", isPrimary: true, lifecycleVersion: 1 },
    { id: "member-b", displayName: "B", isPrimary: false, lifecycleVersion: 1 },
  ];
  localValues.nextcard_household_context_v2 = {
    protocolVersion: 2, minimumExtensionVersion: "0.8.9", recommendedExtensionVersion: "0.8.9",
    accountScopeId: "household", contextRevision: "revision", primaryMemberId: "member-a", householdActivated: true,
    capabilities: { householdReads: true, householdWrites: true }, members,
  };
  localValues.nextcard_household_selected_member_v2 = "member-a";
  const picker = document.querySelector("#householdMemberSelect");
  if (!(picker instanceof HTMLSelectElement)) throw new Error("Missing household picker");
  for (const member of members) picker.add(new Option(member.displayName, member.id));
  return { members, picker };
}

it("offers the previous profile before card selection even when both have the same card type", async () => {
  const { picker } = setupHousehold();
  const change = vi.fn();
  picker.addEventListener("change", change);
  const scopeKey = JSON.stringify(["login-a", "household", "member-b", 1]);
  localValues[`nextcard_doordash_provider_view_v2::${scopeKey}`] = {
    scopeKey, cardLabel: "Other private card", snapshot: eligibleSnapshot(),
  };
  mountDoorDashProvider();
  button().click();
  const choice = document.querySelector(".doordash-profile-choice");
  await vi.waitFor(() => expect(choice?.textContent).toContain("Switch to B"));
  expect(change).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Other private card");
  expect(document.querySelector("#doorDashCard")?.closest("[hidden]")).not.toBeNull();
  expect(document.querySelector("#doorDashCreditRows")?.closest("[hidden]")).not.toBeNull();
  choice?.querySelector<HTMLButtonElement>(".tool-link-btn")?.click();
  expect(change).not.toHaveBeenCalled();
  expect(picker.value).toBe("member-a");
  button().click();
  await vi.waitFor(() => expect(choice?.textContent).toContain("Switch to B"));
  choice?.querySelector<HTMLButtonElement>(".sync-btn")?.click();
  expect(change).toHaveBeenCalledOnce();
  expect(picker.value).toBe("member-b");
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "DOORDASH_TEST_SAVE" }));
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "DOORDASH_USAGE_CONFIRM" }));
});

it.each([
  ["login-b", "household", 1, "account-a"],
  ["login-a", "other-household", 1, "account-a"],
  ["login-a", "household", 2, "account-a"],
  ["login-a", "household", 1, "account-b"],
])("ignores previous syncs outside the same login, household, member lifecycle or subscription (%s, %s, %s, %s)", async (login, household, lifecycle, accountKey) => {
  setupHousehold();
  const scopeKey = JSON.stringify([login, household, "member-b", lifecycle]);
  localValues[`nextcard_doordash_provider_view_v2::${scopeKey}`] = {
    scopeKey, cardLabel: "Other private card", snapshot: { ...eligibleSnapshot(), accountKey },
  };
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(document.querySelectorAll("#doorDashCard option")).toHaveLength(2));
  expect(document.querySelector(".doordash-profile-choice")?.textContent).toBe("");
  expect(document.querySelector(".doordash-card-actions")?.textContent).toContain("Switch profile");
});

it("shows safe recovery when the server rejects a connection without a local profile hint", async () => {
  const { picker } = setupHousehold();
  mountDoorDashProvider();
  button().click();
  const cards = document.querySelector("#doorDashCard");
  const save = document.querySelector("#doorDashSave");
  if (!(cards instanceof HTMLSelectElement) || !(save instanceof HTMLButtonElement)) throw new Error("Missing controls");
  await vi.waitFor(() => expect(cards.options.length).toBe(2));
  cards.value = "card-a";
  cards.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  sendMessage.mockResolvedValueOnce({
    ok: false, code: "account_already_connected", error: "This login is linked to a different card.",
  });
  save.click();
  await vi.waitFor(() => expect(document.getElementById("doorDashStatus")?.textContent).toContain("different card"));
  expect(save.hidden).toBe(true);
  expect(document.querySelector("#doorDashCreditRows")?.closest("[hidden]")).not.toBeNull();
  expect(picker.value).toBe("member-a");
  expect(chrome.storage.local.set).not.toHaveBeenCalled();
  expect(document.getElementById("doorDashDashboard")).toBeNull();
});

it("restores each household member's own DoorDash connection when switching profiles", async () => {
  const { members } = setupHousehold();
  for (const member of members) {
    const scopeKey = JSON.stringify(["login-a", "household", member.id, 1]);
    localValues[`nextcard_doordash_provider_view_v2::${scopeKey}`] = {
      scopeKey, cardLabel: `${member.displayName}'s card`,
      snapshot: { ...eligibleSnapshot(), accountKey: `doordash-${member.id}` },
    };
  }
  mountDoorDashProvider();
  await vi.waitFor(() => expect(document.querySelector(".doordash-provider-subtitle")?.textContent).toBe("A's card"));
  const changed = vi.mocked(chrome.storage.onChanged.addListener).mock.calls[0]?.[0];
  if (!changed) throw new Error("Missing profile change listener");
  localValues.nextcard_household_selected_member_v2 = "member-b";
  changed({ nextcard_household_selected_member_v2: { newValue: "member-b" } }, "local");
  expect(document.querySelector(".doordash-provider-subtitle")?.textContent).toBe("Chase credits");
  await vi.waitFor(() => expect(document.querySelector(".doordash-provider-subtitle")?.textContent).toBe("B's card"));
  localValues.nextcard_household_selected_member_v2 = "member-a";
  changed({ nextcard_household_selected_member_v2: { newValue: "member-a" } }, "local");
  await vi.waitFor(() => expect(document.querySelector(".doordash-provider-subtitle")?.textContent).toBe("A's card"));
  expect(sendMessage).not.toHaveBeenCalled();
});


it("waits through DoorDash sign-in and resumes without a second Connect click", async () => {
  let signedIn = false;
  getTab.mockImplementation(async (id: number) => ({ id, status: "complete", url: signedIn ? "https://www.doordash.com/manage-subscription" : "https://identity.doordash.com/auth" }));
  mountDoorDashProvider();
  const tile = document.querySelector('button[aria-controls="doorDashConnection"]');
  if (!(tile instanceof HTMLButtonElement)) throw new Error("Missing tile");
  tile.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Sync will continue automatically"));
  expect(sendMessage).not.toHaveBeenCalled();
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(document.querySelector(".provider-last-sync")?.textContent).toBe("Waiting for sign-in…");
  expect(document.querySelector(".provider-last-sync")?.closest("#doorDashConnection")).toBeNull();
  expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, { type: "DOORDASH_PAGE_OVERLAY", state: "waiting" });
  signedIn = true;
  tabUpdated?.(1, { status: "complete" });
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "DOORDASH_TEST_CHECK", tabId: 1 }));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Choose your linked card."));
  expect(chrome.tabs.onRemoved.removeListener).toHaveBeenCalled();
  expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, { type: "DOORDASH_PAGE_OVERLAY", state: "clear" });
});


it.each([
  { availability: "available", recordedUses: 0, message: "1 to 2 credits remaining", used: 0 },
  { availability: "available", recordedUses: 1, message: "1 credit remaining", used: 1 },
  { availability: "available", recordedUses: 2, message: "All 2 credits marked as used.", used: 2 },
  { availability: "likely_used", recordedUses: 0, message: "Check your orders to confirm usage.", used: 0 },
  { availability: "likely_used", recordedUses: 1, message: "Check your orders to confirm usage.", used: 1 },
  { availability: "unknown", recordedUses: 0, message: "Availability could not be confirmed.", used: 0 },
] satisfies { availability: "available" | "likely_used" | "unknown"; recordedUses: number; message: string; used: number }[])("groups the two credits with $recordedUses recorded and availability=$availability", async ({ availability, recordedUses, message, used }) => {
  sendMessage.mockImplementation(async (request: { type: string }) => {
    if (request.type === "DOORDASH_BENEFITS") {
      const reply = expectedReply(availability, 2);
      return { ...reply, benefits: reply.benefits.map((benefit) => ({ ...benefit, cardCreditId: "credit-a", recordedUses })) };
    }
    if (request.type === "DOORDASH_TEST_CARDS") return { ok: true, cards: [] };
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider(); button().click();
  await vi.waitFor(() => expect(document.getElementById("doorDashCreditRows")?.textContent).toContain(message));
  const rows = document.getElementById("doorDashCreditRows");
  expect(rows?.textContent).toContain("2 × $10 credits");
  expect(rows?.textContent).not.toContain("Usage unknown");
  expect(rows?.querySelectorAll('.doordash-credit-use[data-used="true"]').length).toBe(used);
  expect(rows?.querySelectorAll(".doordash-credit-use")).toHaveLength(2);
  expect(rows?.querySelectorAll('[data-source="available"]')).toHaveLength(availability === "available" && recordedUses < 2 ? 1 : 0);
  expect(rows?.querySelectorAll('[data-source="inferred"]')).toHaveLength(availability === "likely_used" ? 2 - recordedUses : 0);
  expect(rows?.textContent).not.toContain("At least 1");
  expect(rows?.querySelectorAll("button").length).toBe(recordedUses < 2 && availability === "unknown" ? 1 : 0);
});


it("anchors results after user-initiated checks and saves", async () => {
  const scrollIntoView = vi.fn();
  mountDoorDashProvider();
  const panel = document.getElementById("doorDashProvider");
  if (!panel) throw new Error("Missing DoorDash provider");
  panel.scrollIntoView = scrollIntoView;
  expect(scrollIntoView).not.toHaveBeenCalled();
  button().click();
  await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" }));
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(false);
  const cards = document.getElementById("doorDashCard");
  if (!(cards instanceof HTMLSelectElement)) throw new Error("Missing card picker");
  cards.value = "card-a";
  cards.dispatchEvent(new Event("change"));
  const save = document.getElementById("doorDashSave");
  if (!(save instanceof HTMLButtonElement)) throw new Error("Missing save button");
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  scrollIntoView.mockClear();
  sendMessage.mockResolvedValueOnce({ ok: true, saved: 1, snapshot: eligibleSnapshot() });
  save.click();
  await vi.waitFor(() => expect(document.querySelector(".provider-last-sync")?.textContent).toBe("Synced just now"));
  await vi.waitFor(() => expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("DoorDash grocery"));
  expect(scrollIntoView).toHaveBeenCalled();
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(button().textContent).toBe("Sync again");
  expect(button().closest("[hidden]")).toBeNull();
  const dashboard = document.getElementById("doorDashDashboard");
  expect(dashboard?.textContent).toContain("View in nextcard");
  expect(dashboard?.closest("[hidden]")).toBeNull();
  const before = sendMessage.mock.calls.length;
  document.querySelector<HTMLButtonElement>(".doordash-provider-header")?.click();
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(false);
  expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("DoorDash grocery");
  expect(sendMessage).toHaveBeenCalledTimes(before);
});

it("shows each linked order's recorded savings without offering a count-based write", async () => {
  sendMessage.mockImplementation(async (request: { type: string }) => {
    if (request.type === "DOORDASH_BENEFITS") return { ok: true, benefits: [] };
    if (request.type === "DOORDASH_TEST_CARDS") return {
      ok: true, connectedUserCardId: "card-a",
      cards: [{ userCardId: "card-a", name: "Card", catalogName: "Chase Freedom", lastFourDigits: "1234" }],
    };
    if (request.type === "DOORDASH_TEST_SAVE") return { ok: true, saved: 1, snapshot: eligibleSnapshot() };
    if (request.type === "DOORDASH_USAGE_OPTIONS") return {
      ok: true, options: [], itemizedCredits: [{
        ...expectedReply("available", 2).benefits[0],
        individualUseSavings: [7.5, null], recordedAmount: 7.5,
      }],
    };
    return { ok: true, snapshot: eligibleSnapshot() };
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(document.querySelector(".doordash-credit-use strong")?.textContent).toBe("$7.50 saved"));
  expect(document.querySelector(".doordash-membership")?.textContent).toBe("");
  expect(document.querySelector(".doordash-provider-subtitle")?.textContent).toContain("1234");
  const rows = document.getElementById("doorDashCreditRows");
  expect(rows?.querySelector(".doordash-credit-use span")?.textContent).toBe("Credit 1 · up to $10");
  expect(rows?.querySelector(".doordash-credit-use + .doordash-credit-use span")?.textContent).toBe("Credit 2 · up to $10");
  expect(rows?.querySelector(".doordash-credit-use + .doordash-credit-use strong")?.textContent).toBe("No use recorded");
  expect(rows?.querySelectorAll("button")).toHaveLength(0);
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "DOORDASH_USAGE_CONFIRM" }));
});

it("keeps observed promos distinct from recorded credit usage when the server omits per-order savings", async () => {
  const snapshot = { ...eligibleSnapshot(), campaigns: [{
    campaignId: "promo", title: "$10 off groceries", descriptions: ["Use at checkout"],
    frequency: "quarterly", allowance: 2, remainingUses: null, availability: "offered", sources: ["placements:wallet"],
  }] };
  sendMessage.mockImplementation(async (request: { type: string }) => {
    if (request.type === "DOORDASH_BENEFITS") return { ok: true, benefits: [] };
    if (request.type === "DOORDASH_TEST_CARDS") return {
      ok: true, connectedUserCardId: "card-a",
      cards: [{ userCardId: "card-a", name: "Card", catalogName: "Chase Freedom", lastFourDigits: "5678" }],
    };
    if (request.type === "DOORDASH_USAGE_OPTIONS") return { ok: true, options: [
      { cardCreditId: "credit", label: "Promo", periodStart: "2026-10-01", periodEnd: "2026-12-31",
        amountPerUse: 15, maxUses: 1, recordedUses: 1, availability: "likely_used" },
    ] };
    return { ok: true, saved: 1, snapshot };
  });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(document.querySelector(".doordash-promos")?.textContent).toContain("$10 off groceries"));
  expect(document.querySelector(".doordash-promos")?.textContent).not.toContain("Used");
  expect(document.querySelector(".doordash-credit-row")?.textContent).toContain("$15");
  expect(document.querySelectorAll('[data-source="recorded"]')).toHaveLength(1);
  expect(document.querySelector(".doordash-promos button")).toBeNull();
  expect(document.getElementById("doorDashCreditRows")?.textContent).toContain("Per-order savings aren’t available");
  vi.mocked(getDisplayedRewardsMemberId).mockReturnValue("member-2");
  document.getElementById("doorDashDashboard")?.click();
  await vi.waitFor(() => expect(chrome.tabs.create).toHaveBeenCalledOnce());
  expect(chrome.tabs.create).toHaveBeenCalledWith({
    url: "https://nextcard.com/dashboard/credits?member=member-2&q=DoorDash", active: true,
  });
});

it("discards a credit lookup that returns after changing household profiles", async () => {
  let resolveCredits: ((response: unknown) => void) | undefined;
  const credits = new Promise((resolve) => { resolveCredits = resolve; });
  sendMessage.mockImplementation(async (request: { type: string }) =>
    request.type === "DOORDASH_BENEFITS" ? credits : { ok: true, snapshot: eligibleSnapshot() });
  mountDoorDashProvider();
  button().click();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "DOORDASH_BENEFITS" }));
  document.getElementById("householdMemberSelect")?.dispatchEvent(new Event("change"));
  resolveCredits?.(expectedReply("available", 2));
  await credits;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.getElementById("doorDashConnection")?.hidden).toBe(true);
  expect(document.querySelector(".doordash-membership")?.textContent).toBe("");
  expect(document.querySelector(".doordash-credit-row")).toBeNull();
  expect(button().disabled).toBe(false);
  expect(sendMessage).not.toHaveBeenCalledWith({ type: "DOORDASH_TEST_CARDS" });
});
