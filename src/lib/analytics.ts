/**
 * Product analytics and error reporting for the extension, sent to nextcard's PostHog project.
 *
 * Only the service worker talks to PostHog. The popup and content scripts forward events
 * with `forwardAnalyticsEvent` (`analytics-events.ts`), so every event shares one identity.
 *
 * Identity follows nextcard web: the distinct ID is the signed-in person's Clerk user ID
 * (`analyticsDistinctId` from the extension profile). Before sign-in, events use a random
 * install ID with no person profile. Signing out removes the stored ID, so the next person
 * starts with a fresh one. Events never carry names, emails, card numbers or user IDs.
 */

import { exceptionProperties, type AnalyticsProperties, type ErrorContext } from "./analytics-events";
import { getStoredExtensionProfile } from "./extension-profile";

/** Public client token for nextcard's PostHog project, the same one nextcard.com ships. */
const POSTHOG_PROJECT_TOKEN = "phc_CtgnjyU0BdOBWRDFdGzr9Hj3JcGEXGhwh1jYoJVkOfs";
/** nextcard.com's PostHog reverse proxy. The apex redirects, which would turn the POST into a GET. */
const POSTHOG_BATCH_URL = "https://www.nextcard.com/ingest/batch/";

export const ANALYTICS_STORAGE_KEY = "nextcard_analytics_identity_v1";

interface StoredIdentity {
  anonymousId: string;
  identifiedId: string | null;
}

function readStoredIdentity(value: unknown): StoredIdentity | null {
  if (typeof value !== "object" || value === null) return null;
  const anonymousId = "anonymousId" in value ? value.anonymousId : null;
  const identifiedId = "identifiedId" in value ? value.identifiedId : null;
  if (typeof anonymousId !== "string") return null;
  return { anonymousId, identifiedId: typeof identifiedId === "string" ? identifiedId : null };
}

async function readIdentity(): Promise<StoredIdentity> {
  const stored = readStoredIdentity((await chrome.storage.local.get(ANALYTICS_STORAGE_KEY))[ANALYTICS_STORAGE_KEY]);
  if (stored) return stored;
  const identity: StoredIdentity = { anonymousId: crypto.randomUUID(), identifiedId: null };
  await chrome.storage.local.set({ [ANALYTICS_STORAGE_KEY]: identity });
  return identity;
}

function baseProperties(): AnalyticsProperties {
  const manifest = chrome.runtime.getManifest();
  return {
    $lib: "nextcard-sync",
    $lib_version: manifest.version,
    extension_version: manifest.version,
    extension_build: manifest.name.startsWith("[DEV]") ? "development" : "production",
    $raw_user_agent: typeof navigator === "undefined" ? undefined : navigator.userAgent,
  };
}

function isAnalyticsEnabled() {
  return !chrome.runtime.getManifest().name.startsWith("[DEV]") && typeof fetch === "function";
}

async function send(events: Array<{ event: string; distinct_id: string; properties: Record<string, unknown> }>) {
  if (!isAnalyticsEnabled()) return;
  const timestamp = new Date().toISOString();
  await fetch(POSTHOG_BATCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: POSTHOG_PROJECT_TOKEN,
      batch: events.map((event) => ({ ...event, timestamp })),
    }),
    keepalive: true,
  }).catch(() => {});
}

/** Sends one event from the service worker. Never throws. */
export async function captureEvent(event: string, properties: AnalyticsProperties = {}) {
  try {
    const identity = await readIdentity();
    const userId = (await getStoredExtensionProfile())?.analyticsDistinctId ?? null;
    const events: Parameters<typeof send>[0] = [];
    if (userId && identity.identifiedId !== userId) {
      events.push({
        event: "$identify",
        distinct_id: userId,
        properties: { ...baseProperties(), $anon_distinct_id: identity.anonymousId },
      });
      await chrome.storage.local.set({ [ANALYTICS_STORAGE_KEY]: { ...identity, identifiedId: userId } });
    }
    events.push({
      event,
      distinct_id: userId ?? identity.anonymousId,
      properties: { ...baseProperties(), ...properties, $process_person_profile: userId !== null },
    });
    await send(events);
  } catch {
    // Analytics must never break a sync or an offer run.
  }
}

/** Reports an error to PostHog error tracking from the service worker. Never throws. */
export async function captureError(error: unknown, context: ErrorContext) {
  await captureEvent("$exception", exceptionProperties(error, context));
}
