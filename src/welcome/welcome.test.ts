// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOfferOperation,
  OFFER_OPERATION_STORAGE_KEY,
} from "../lib/offer-operation";

let auth: { token: string; signedInAt?: string; email?: string } | null;
let pinned: boolean;
let stored: Record<string, unknown>;
let storageChanged: (() => void) | undefined;
let open: ReturnType<typeof vi.fn>;
let sendMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  auth = null;
  pinned = false;
  stored = {};
  storageChanged = undefined;
  open = vi.fn().mockResolvedValue(undefined);
  sendMessage = vi.fn(async (message: { type: string }) =>
    message.type === "GET_AUTH_STATE" ? auth : { ok: true },
  );
  document.body.innerHTML = new DOMParser().parseFromString(
    readFileSync("src/welcome/index.html", "utf8"),
    "text/html",
  ).body.innerHTML;
  vi.stubGlobal("chrome", {
    tabs: { query: vi.fn(async () => []), update: vi.fn(), create: vi.fn() },
    windows: { getCurrent: vi.fn().mockResolvedValue({ id: 42 }) },
    sidePanel: { open },
    runtime: {
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      id: "test",
      getURL: (path: string) => path,
      getManifest: () => ({ name: "nextcard sync", version: "1.0.0" }),
      sendMessage,
    },
    action: { getUserSettings: vi.fn(async () => ({ isOnToolbar: pinned })) },
    storage: {
      local: { get: vi.fn(async () => stored) },
      onChanged: {
        addListener: (listener: () => void) => {
          storageChanged = listener;
        },
        removeListener: vi.fn(),
      },
    },
  });
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function primaryButton() {
  const button = document.getElementById("open-extension");
  if (!(button instanceof HTMLButtonElement))
    throw new Error("Missing open button");
  return button;
}
function expectStep(name: string) {
  expect(document.querySelector(".setup")?.getAttribute("data-step")).toBe(
    name,
  );
}
async function load() {
  await import("./welcome");
  await vi.waitFor(() => expect(chrome.storage.local.get).toHaveBeenCalled());
}
async function openAndReachPin() {
  await load();
  expectStep("open");
  primaryButton().click();
  await vi.waitFor(() => expectStep("pin"));
}

describe("guided install setup", () => {
  it("accepts a skip only from the setup sidebar in this window", async () => {
    await openAndReachPin();
    const listener = vi.mocked(chrome.runtime.onMessage.addListener).mock.calls[0][0];
    const sender = { id: "test", url: "src/popup/popup.html" };
    listener({ type: "SKIP_SETUP_PIN", windowId: 41 }, sender, vi.fn());
    expectStep("pin");
    listener({ type: "SKIP_SETUP_PIN", windowId: 42 }, sender, vi.fn());
    expectStep("sign-in");
  });

  it("opens the sidebar from the first gesture and never asks for it again while it stays open", async () => {
    await load();
    expectStep("open");
    expect(primaryButton().textContent).toBe("Open sidebar");
    expect(document.getElementById("skip-pin")?.hidden).toBe(true);
    expect(open).not.toHaveBeenCalled();
    primaryButton().click();
    expect(open).toHaveBeenCalledWith({ windowId: 42 });
    expect(sendMessage).not.toHaveBeenCalledWith({ type: "SIGN_IN_NEXTCARD" });
    await vi.waitFor(() => expectStep("pin"));
    expect(document.querySelectorAll(".progress li")).toHaveLength(4);
    expect(document.querySelector(".pin-directions")?.textContent).toContain("nextcard sync");
    expect(primaryButton().hidden).toBe(true);
    expect(document.getElementById("skip-pin")?.hidden).toBe(false);
    expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    pinned = true;
    storageChanged?.();
    await vi.waitFor(() => expectStep("sign-in"));
    primaryButton().click();
    expect(sendMessage).toHaveBeenCalledWith({ type: "SIGN_IN_NEXTCARD" });
    auth = { token: "synthetic" };
    storageChanged?.();
    await vi.waitFor(() => expectStep("activate"));
    expect(primaryButton().hidden).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    document.getElementById("previous-step")?.click();
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(document.getElementById("skip-pin")?.textContent).toBe("Continue"));
    expectStep("pin");
  });

  it("moves the pointer only after the panel confirms and clears it on skip", async () => {
    sendMessage.mockImplementation(async (message: { type: string }) => message.type === "SETUP_PIN_CUE" ? true : auth);
    await openAndReachPin();
    await vi.waitFor(() => expect(document.querySelector(".panel-has-pointer")).not.toBeNull());
    expect(sendMessage).toHaveBeenCalledWith({ type: "SETUP_PIN_CUE", show: true });
    document.getElementById("skip-pin")?.click();
    expect(sendMessage).toHaveBeenCalledWith({ type: "SETUP_PIN_CUE", show: false });
    expect(document.querySelector(".panel-has-pointer")).toBeNull();
  });

  it("allows a failed first open to be retried before moving past pinning", async () => {
    open.mockRejectedValueOnce(new Error("Panel unavailable"));
    pinned = true;
    await load();
    primaryButton().click();
    await vi.waitFor(() => expect(document.getElementById("panel-status")?.textContent).toContain("Extensions menu"));
    expectStep("open");
    expect(primaryButton().disabled).toBe(false);
    primaryButton().click();
    await vi.waitFor(() => expectStep("sign-in"));
    primaryButton().click();
    expect(sendMessage).toHaveBeenCalledWith({ type: "SIGN_IN_NEXTCARD" });
    auth = { token: "synthetic" };
    storageChanged?.();
    await vi.waitFor(() => expectStep("activate"));
    expect(primaryButton().hidden).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("can continue after a manual open when the welcome page cannot find its window", async () => {
    vi.mocked(chrome.windows.getCurrent).mockRejectedValueOnce(new Error("Window unavailable"));
    const getContexts = vi.fn();
    Object.assign(chrome.runtime, { getContexts });
    await load();
    expectStep("open");
    expect(document.getElementById("panel-status")?.textContent).toContain("Extensions menu");
    sendMessage.mockImplementation(async (message: { type: string }) => message.type === "IS_SETUP_PANEL_OPEN");
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expectStep("pin"));
    expect(getContexts).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["missing", "empty", "error"])("trusts a live panel with %s browser context reporting", async (mode) => {
    pinned = true;
    let present = true;
    sendMessage.mockImplementation(async (message: { type: string }) => {
      if (message.type === "IS_SETUP_PANEL_OPEN") return present;
      return message.type === "GET_AUTH_STATE" ? auth : { ok: true };
    });
    if (mode !== "missing") Object.assign(chrome.runtime, { getContexts: async () => {
      if (mode === "error") throw new Error("Unsupported");
      return [];
    } });
    await load();
    await vi.waitFor(() => expectStep("sign-in"));
    primaryButton().click();
    expect(open).not.toHaveBeenCalled();
    auth = { token: "synthetic" };
    storageChanged?.();
    await vi.waitFor(() => expectStep("activate"));
    expect(primaryButton().hidden).toBe(true);
    present = false;
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(primaryButton().hidden).toBe(false));
    primaryButton().click();
    await vi.waitFor(() => expect(primaryButton().hidden).toBe(true));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("does not mark an unpinned extension complete and allows skipping", async () => {
    await openAndReachPin();
    expect(primaryButton().hidden).toBe(true);
    expectStep("pin");
    document.getElementById("skip-pin")?.click();
    await vi.waitFor(() => expectStep("sign-in"));
    expect(
      document.querySelectorAll(".progress li")[1]?.getAttribute("aria-label"),
    ).toContain("skipped");
    primaryButton().click();
    await vi.waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith({ type: "SIGN_IN_NEXTCARD" }),
    );
    expectStep("sign-in");
    auth = { token: "synthetic-token" };
    storageChanged?.();
    await vi.waitFor(() => expectStep("activate"));
  });

  it("points toward the open sidebar and offers to reopen it after it closes", async () => {
    let sidebarVisible = true;
    const getContexts = vi.fn(async () => sidebarVisible ? [{ contextType: "SIDE_PANEL" }] : []);
    Object.assign(chrome.runtime, { getContexts });
    Object.assign(chrome.sidePanel, { getLayout: async () => ({ side: "left" }) });
    await load();
    await vi.waitFor(() => expectStep("pin"));
    pinned = true;
    storageChanged?.();
    await vi.waitFor(() => expectStep("sign-in"));
    expect(document.getElementById("step-description")?.hidden).toBe(true);
    auth = { token: "synthetic" };
    storageChanged?.();
    await vi.waitFor(() => expectStep("activate"));
    expect(getContexts).toHaveBeenCalledWith({ windowIds: [42] });
    expect(primaryButton().hidden).toBe(true);
    expect(document.querySelector(".setup.sidebar-left.sidebar-open")).not.toBeNull();
    sidebarVisible = false;
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(primaryButton().hidden).toBe(false));
    primaryButton().click();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("observes real pin state and skips sign-in only when already connected", async () => {
    auth = { token: "synthetic-token" };
    await openAndReachPin();
    pinned = true;
    storageChanged?.();
    await vi.waitFor(() => expectStep("activate"));
    expect(document.querySelectorAll(".progress .completed").length).toBe(3);
    expect(
      document.querySelector(".setup")?.classList.contains("is-pinned"),
    ).toBe(true);
  });

  it("acknowledges skipping without claiming a save and ignores another account’s setup", async () => {
    auth = { token: "synthetic-token", email: "owner@example.com", signedInAt: "start" };
    stored = { "offersSetupCompleted:other@example.com": true };
    await openAndReachPin();
    expect(document.getElementById("pin-name")?.textContent).toBe("nextcard sync");
    document.getElementById("skip-pin")?.click();
    await vi.waitFor(() => expectStep("activate"));
    stored["offersSetupCompleted:owner@example.com"] = true;
    storageChanged?.();
    await vi.waitFor(() => expectStep("done"));
    expect(document.getElementById("view-offers")?.hidden).toBe(true);
    expect(document.getElementById("step-description")?.textContent).not.toContain("saved");
  });

  it("shows completion only after new offers are actually activated and saved", async () => {
    auth = { token: "synthetic-token" };
    const operation = createOfferOperation(
      "chase",
      "test-run",
      new Date(Date.now() - 60_000).toISOString(),
    );
    const result = {
      ...operation,
      phase: "cancelled",
      cancelled: true,
      added: 9,
      activationRecordedAt: new Date(1796905800000).toISOString(),
      saveStatus: "saved",
    };
    stored = {
      [OFFER_OPERATION_STORAGE_KEY]: {
        active: null,
        history: { chase: result },
      },
    };
    await openAndReachPin();
    document.getElementById("skip-pin")?.click();
    await vi.waitFor(() => expectStep("activate"));
    result.startedAt = new Date(Date.now() + 1000).toISOString();
    result.saveStatus = "queued_for_retry";
    storageChanged?.();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
    expectStep("activate");
    result.saveStatus = "saved";
    storageChanged?.();
    await vi.waitFor(() => expectStep("done"));
    expect(primaryButton().hidden).toBe(true);
    expect(document.getElementById("view-offers")?.hidden).toBe(false);
    document.getElementById("view-offers")?.click();
    await vi.waitFor(() => expect(chrome.tabs.create).toHaveBeenCalledWith({
      active: true, url: expect.stringContaining("activation=chase.1796905800000"),
    }));
  });
});
