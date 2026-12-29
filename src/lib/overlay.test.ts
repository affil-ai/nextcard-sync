// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function setup() {
  vi.useFakeTimers();
  const attach = Element.prototype.attachShadow;
  const roots: ShadowRoot[] = [];
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, options) {
    const root = attach.call(this, options);
    roots.push(root);
    return root;
  });
  let response: unknown = { status: "idle" };
  const sendMessage = vi.fn(async (message: Record<string, unknown>) =>
    message.type === "GET_PAGE_OVERLAY_STATUS" ? response : { ok: true });
  vi.stubGlobal("chrome", { runtime: { getURL: (path: string) => path, sendMessage } });
  await import("../content-scripts/provider-overlay");
  await vi.advanceTimersByTimeAsync(20);
  return {
    roots, sendMessage,
    async poll(next: unknown) {
      response = next;
      await vi.advanceTimersByTimeAsync(1000);
    },
  };
}

it("shows no page UI while the sidebar guides the user, restores a stable fallback and releases it", async () => {
  const { roots, poll, sendMessage } = await setup();
  const run = { provider: "chase", kind: "offers", operationId: "offer-run" };
  expect(roots).toHaveLength(0);
  await poll({ ...run, status: "waiting_for_login" });
  const root = roots[0];
  expect(root.textContent).toContain("waiting for you to sign in");
  root.querySelector<HTMLButtonElement>(".nc-minimize-button")?.click();
  await poll({ ...run, status: "waiting_for_login" });
  expect(root.host.classList.contains("nc-minimized")).toBe(true);
  await poll({ ...run, status: "extracting", progressMessage: "Reading cards" });
  expect(root.host.classList.contains("nc-minimized")).toBe(false);
  expect(root.textContent).toContain("Reading cards");
  const button = root.querySelector<HTMLButtonElement>(".nc-cancel-button");
  await poll({ ...run, status: "extracting" });
  expect(root.querySelector(".nc-cancel-button")).toBe(button);
  expect(roots).toHaveLength(1);
  expect(sendMessage).toHaveBeenCalledTimes(5);
  await poll({ status: "idle" });
  expect(root.host.isConnected).toBe(false);
  await poll({ ...run, status: "extracting" });
  const cancel = roots[1]?.querySelector<HTMLButtonElement>(".nc-cancel-button");
  expect(cancel).toBeTruthy();
  cancel?.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(sendMessage).toHaveBeenLastCalledWith({ type: "CANCEL_PAGE_OVERLAY_OPERATION", ...run });
  expect(roots[1].textContent).toContain("Sync cancelled");
  await poll({ status: "idle" });
  expect(document.getElementById("nextcard-sync-overlay")).toBeNull();
});

it("keeps account confirmation and cancellation bound to the current attempt", async () => {
  const { roots, poll, sendMessage } = await setup();
  const run = { provider: "aa", kind: "rewards", operationId: "first", status: "account_check" };
  await poll(run);
  expect(roots[0].textContent).toContain("Continue sync in the sidebar");
  expect(roots[0].textContent).not.toContain("read your data automatically");
  const firstCancel = roots[0].querySelector<HTMLButtonElement>(".nc-cancel-button");
  await poll({ ...run, operationId: "second", status: "mfa_challenge" });
  expect(roots[0].host.isConnected).toBe(false);
  expect(roots[1].textContent).toContain("Complete the security verification");
  firstCancel?.click();
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "CANCEL_PAGE_OVERLAY_OPERATION" }));
  await poll({ status: "idle" });
  expect(roots[1].host.isConnected).toBe(false);
});
