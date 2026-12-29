// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../lib/overlay", () => ({
  hideOverlay: vi.fn(), showOverlay: vi.fn(), updateOverlay: vi.fn(), updateOverlayProgress: vi.fn(),
}));
vi.mock("../lib/login-state-monitor", () => ({
  createLoginStateMonitor: () => ({ start() {}, getState: () => "logged_in" }),
}));
beforeEach(() => {
  Object.defineProperty(document.body, "innerText", {
    configurable: true, get() { return document.body.textContent ?? ""; },
  });
  vi.stubGlobal("chrome", { runtime: {
    onMessage: { addListener: vi.fn() }, sendMessage: vi.fn(),
  } });
});
afterEach(() => {
  document.body.innerHTML = "";
  Reflect.deleteProperty(document.body, "innerText");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { heading: null, expected: "MileagePlus Member" },
  { heading: "Premier progress", expected: "MileagePlus Member" },
  { heading: "Progress to Premier Gold", expected: "MileagePlus Member" },
  { heading: "Premier Silver", expected: "Premier Silver" },
  { heading: "Your status: Premier Gold", expected: "Premier Gold" },
  { heading: "Premier Platinum", expected: "Premier Platinum" },
  { heading: "Premier 1K", expected: "Premier 1K" },
  { heading: "Global Services", expected: "Global Services" },
  { heading: "MileagePlus Member", expected: "MileagePlus Member" },
])("United reads current status with a Member fallback for $heading", async ({ heading, expected }) => {
  const { scrapeAccountPage } = await import("./united");
  document.body.innerHTML = '<div class="MileageBalance__totalMiles">1,859</div><p>Become a MileagePlus Member</p>';
  if (heading !== null) {
    const el = document.createElement("div");
    el.className = "PremierProgress__headerText";
    el.textContent = heading;
    document.body.append(el);
  }
  expect(scrapeAccountPage()).toMatchObject({ milesBalance: 1859, eliteStatus: expected });
});

it.each([
  { markup: '<p>Member benefits include Elite Gold perks</p>', expected: null },
  { markup: '<div class="loyalty-tile">MY STATUS: Loading</div><p>Member benefits</p>', expected: null },
  { markup: '<p>Member benefits</p><div class="loyalty-tile">MY STATUS:<div class="tile-hero">Elite Silver</div></div>', expected: "Elite Silver" },
  { markup: '<div class="loyalty-tile">MY STATUS: Member</div>', expected: "Member" },
  { markup: '<p>Member since 2020</p><div class="loyalty-tile">Your Status Tier: Elite Gold Current Points Balance: 100 <div class="benefit-container-highlighted">Elite Platinum</div></div>', expected: "Elite Gold" },
  { markup: '<div class="loyalty-tile">Your Status Tier: Loading Current Points Balance: 100 <div class="benefit-container-highlighted">Elite Diamond</div></div>', expected: null },
])("Frontier requires a current account status label: $expected", async ({ markup, expected }) => {
  const { scrapeAccountPage } = await import("./frontier");
  document.body.innerHTML = markup;
  expect(scrapeAccountPage().eliteStatus).toBe(expected);
});

async function startFrontier() {
  vi.useFakeTimers();
  vi.resetModules();
  document.body.innerHTML = '<div class="user-logged-in"><div class="user-name">Hi, Test | 123 mi.</div></div>';
  const sent = vi.fn(async (_message: Record<string, unknown>) => {});
  type Listener = (message: Record<string, unknown>, sender: object, respond: () => void) => void;
  let receive: Listener = () => { throw new Error("Frontier listener missing"); };
  vi.stubGlobal("chrome", { runtime: {
    sendMessage: sent,
    onMessage: { addListener(listener: Listener) { receive = listener; } },
  } });
  await import("./frontier");
  const dispatch = (type: string) =>
    receive({ type, provider: "frontier", attemptId: "active" }, {}, () => {});
  dispatch("START_EXTRACTION");
  await vi.advanceTimersByTimeAsync(0);
  return { dispatch, sent };
}

it("reports a blank signed-in Frontier profile without saving the greeting balance or asking for another login", async () => {
  const { sent } = await startFrontier();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({
    type: "STATUS_UPDATE", status: "error", data: null, error: expect.stringContaining("miles didn’t load"),
    provider: "frontier", attemptId: "active",
  }));
  expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ status: "waiting_for_login" }));
  expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "EXTRACTION_DONE" }));
});

it("waits through placeholder tiles for the actual Frontier profile", async () => {
  const { sent } = await startFrontier();
  document.body.insertAdjacentHTML("beforeend", '<div class="loyalty-tile">Loading</div>');
  await vi.advanceTimersByTimeAsync(8200);
  expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "STATUS_UPDATE" }));
  document.body.insertAdjacentHTML("beforeend", '<div class="loyalty-tile">TRAVEL MILES: <b class="tile-hero">4,321</b></div>');
  await vi.advanceTimersByTimeAsync(500);
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({
    type: "EXTRACTION_DONE", data: expect.objectContaining({ milesBalance: 4321, memberName: "Test" }),
  }));
});

it("gives a visible login prompt precedence over old Frontier profile data", async () => {
  const { sent } = await startFrontier();
  document.body.insertAdjacentHTML("beforeend", '<div class="loyalty-tile">TRAVEL MILES: <b class="tile-hero">4,321</b></div>');
  const password = document.createElement("input");
  password.type = "password";
  Object.defineProperty(password, "offsetParent", { value: document.body });
  document.body.append(password);
  await vi.advanceTimersByTimeAsync(500);
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: "STATUS_UPDATE", status: "waiting_for_login" }));
  expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "EXTRACTION_DONE" }));
});

it("stops watching Frontier after the member skips it", async () => {
  const { sent, dispatch } = await startFrontier();
  dispatch("ABORT_SYNC_RUN");
  sent.mockClear();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sent).not.toHaveBeenCalled();
});
