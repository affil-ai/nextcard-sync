// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://card.discover.com/web/rewards/5percent/"}
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../lib/overlay", () => ({
  showOverlay: vi.fn(), stopOverlayPoll: vi.fn(), updateOverlayProgress: vi.fn(), hideOverlay: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

async function check() {
  vi.useFakeTimers();
  const register = vi.fn();
  vi.stubGlobal("chrome", { runtime: { onMessage: { addListener: register } } });
  await import("./discover-bonus");
  const reply = vi.fn();
  register.mock.calls[0][0]({ type: "DISCOVER_BONUS_ACTIVATE" }, {}, reply);
  await vi.runAllTimersAsync();
  return reply.mock.calls[0][0];
}

it.each(["We are currently experiencing technical difficulties.", "Loading…", "Your bonus is not activated.", "If you have activated your bonus, check your statement."])(
  "never treats a missing button as confirmation on %s", async (text) => {
    document.body.textContent = text;
    expect(await check()).toMatchObject({ success: false, error: expect.any(String) });
  },
);

it("accepts an explicit, already-active bonus", async () => {
  document.body.textContent = "Your quarterly bonus is already activated.";
  expect(await check()).toMatchObject({ success: true, alreadyActive: true });
});

it.each([true, false])("requires confirmation after a single submission, confirmed %s", async (confirmed) => {
  document.body.innerHTML = "<button>Activate Now</button>";
  const click = vi.fn(() => { document.body.textContent = confirmed ? "Activation confirmed" : "Checking…"; });
  document.querySelector("button")?.addEventListener("click", click);
  expect(await check()).toMatchObject({ success: confirmed });
  expect(click).toHaveBeenCalledOnce();
});
