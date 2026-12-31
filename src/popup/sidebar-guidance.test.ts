// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { listenForGuidance } from "./sidebar-guidance";
import { WELCOME_PAGE_PATH } from "../lib/welcome";

afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); });

async function setup() {
  const cue = document.createElement("aside");
  cue.id = "setupPinCue";
  cue.hidden = true;
  const skip = document.createElement("button");
  skip.id = "skipSidebarPin";
  cue.append(skip);
  document.body.append(cue);
  const onMessage = vi.fn();
  const activated = vi.fn();
  const removed = vi.fn();
  vi.stubGlobal("chrome", {
    runtime: { sendMessage: vi.fn().mockResolvedValue(undefined), id: "extension", getURL: (path: string) => path, onMessage: { addListener: onMessage } },
    windows: { getCurrent: async () => ({ id: 4 }) },
    tabs: { onActivated: { addListener: activated }, onRemoved: { addListener: removed } },
  });
  listenForGuidance((operation) => operation.operationId === "this-run");
  await Promise.resolve();
  const reply = vi.fn();
  const listener = onMessage.mock.calls[0][0];
  return { cue, reply, listener, activated, removed };
}

it("acknowledges only the same window, worker, and on-screen operation", async () => {
  const { listener, reply } = await setup();
  const message = { type: "IS_SIDEBAR_GUIDING", windowId: 4, kind: "offers", provider: "chase", operationId: "this-run" };
  const sender = { id: "extension" };
  listener({ ...message, windowId: 5 }, sender, reply);
  listener({ ...message, operationId: "other" }, sender, reply);
  listener(message, { ...sender, tab: { windowId: 4 } }, reply);
  expect(reply).not.toHaveBeenCalled();
  listener(message, sender, reply);
  expect(reply).toHaveBeenCalledWith(true);
});

it("shows the pointer only for the visible setup tab and removes it on switch or close", async () => {
  const { cue, listener, reply, activated, removed } = await setup();
  const sender = { id: "extension", url: WELCOME_PAGE_PATH, tab: { active: true, windowId: 4, id: 15 } };
  const message = { type: "SETUP_PIN_CUE", show: true };
  listener(message, { ...sender, tab: { ...sender.tab, windowId: 9 } }, reply);
  listener(message, { ...sender, url: "https://example.com" }, reply);
  listener(message, { ...sender, tab: { ...sender.tab, active: false } }, reply);
  expect(cue.hidden).toBe(true);
  listener(message, sender, reply);
  expect(cue.hidden).toBe(false);
  expect(reply).toHaveBeenCalledWith(true);
  activated.mock.calls[0][0]({ windowId: 4, tabId: 16 });
  expect(cue.hidden).toBe(true);
  listener(message, sender, reply);
  removed.mock.calls[0][0](15);
  expect(cue.hidden).toBe(true);
});

it("reports panel presence only to the install guide in its own window", async () => {
  const { listener, reply } = await setup();
  const sender = { id: "extension", url: WELCOME_PAGE_PATH, tab: { active: true, windowId: 4, id: 15 } };
  const message = { type: "IS_SETUP_PANEL_OPEN" };
  listener(message, { ...sender, tab: { ...sender.tab, windowId: 9 } }, reply);
  listener(message, { ...sender, url: "https://example.com" }, reply);
  listener(message, { ...sender, id: "other" }, reply);
  expect(reply).not.toHaveBeenCalled();
  listener(message, sender, reply);
  expect(reply).toHaveBeenCalledWith(true);
});

it("forwards skip to the welcome page in the current window only while guiding", async () => {
  const { cue, listener, reply } = await setup();
  const skip = document.getElementById("skipSidebarPin")!;
  skip.click();
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  listener({ type: "SETUP_PIN_CUE", show: true }, {
    id: "extension", url: WELCOME_PAGE_PATH, tab: { active: true, windowId: 4, id: 15 },
  }, reply);
  skip.click();
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: "SKIP_SETUP_PIN", windowId: 4 });
  expect(cue.hidden).toBe(true);
});
