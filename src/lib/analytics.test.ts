import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureError, captureEvent } from "./analytics";

let stored: Record<string, unknown>;
let manifestName: string;
const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));

interface SentBatch {
  api_key: string;
  batch: Array<{ event: string; distinct_id: string; properties: Record<string, unknown> }>;
}

function sentBatches(): SentBatch[] {
  return fetchMock.mock.calls.map(([, init]) => {
    if (typeof init.body !== "string") throw new Error("Expected a JSON body");
    return JSON.parse(init.body);
  });
}

beforeEach(() => {
  stored = {};
  manifestName = "nextcard sync";
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("chrome", {
    runtime: { getManifest: () => ({ name: manifestName, version: "1.2.3" }) },
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
        set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(stored, values); }),
      },
    },
  });
});

describe("extension analytics", () => {
  it("uses one anonymous ID before sign-in, then identifies the Clerk user once and merges the anonymous history", async () => {
    await captureEvent("extension_installed");
    await captureEvent("offer_check_started", { issuer: "chase" });
    const [first, second] = sentBatches();
    expect(first.api_key).toMatch(/^phc_/);
    expect(first.batch[0].distinct_id).toBe(second.batch[0].distinct_id);
    expect(second.batch[0].properties).toMatchObject({ issuer: "chase", extension_version: "1.2.3", $process_person_profile: false });

    const anonymousId = first.batch[0].distinct_id;
    stored.nextcard_extension_profile = { accountLevel: "pro", analyticsDistinctId: "user_clerk_1" };
    await captureEvent("offer_check_started", { issuer: "amex" });
    await captureEvent("offer_check_started", { issuer: "citi" });
    const [, , identified, later] = sentBatches();
    expect(identified.batch.map((event) => event.event)).toEqual(["$identify", "offer_check_started"]);
    expect(identified.batch[0]).toMatchObject({ distinct_id: "user_clerk_1", properties: { $anon_distinct_id: anonymousId } });
    expect(identified.batch[1]).toMatchObject({ distinct_id: "user_clerk_1", properties: { $process_person_profile: true } });
    expect(later.batch.map((event) => event.event)).toEqual(["offer_check_started"]);
  });

  it("reports errors to error tracking without emails or long numbers", async () => {
    await captureError(new Error("Sync for jane@example.com card 41111111 failed"), {
      source: "provider_sync", provider: "chase", fingerprint: "provider_sync_failed:chase",
    });
    const [{ batch: [event] }] = sentBatches();
    expect(event.event).toBe("$exception");
    expect(event.properties).toMatchObject({
      provider: "chase",
      $exception_fingerprint: "provider_sync_failed:chase",
      $exception_list: [{ type: "Error", value: "Sync for [email] card [number] failed", mechanism: { handled: true } }],
    });
    expect(JSON.stringify(event)).not.toContain("jane@example.com");
  });

  it("sends nothing from development builds", async () => {
    manifestName = "[DEV] nextcard sync";
    await captureEvent("extension_installed");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
