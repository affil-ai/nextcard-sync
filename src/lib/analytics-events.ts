/**
 * Analytics helpers that are safe in any extension context (popup, content scripts,
 * service worker). They build PostHog properties and forward events to the service
 * worker, which alone sends them (see `analytics.ts`).
 */

export const ANALYTICS_CAPTURE_MESSAGE = "NEXTCARD_ANALYTICS_CAPTURE";

export type AnalyticsProperties = Record<string, unknown>;

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
const LONG_NUMBER = /\d{4,}/g;

/** Keeps diagnostic text but drops emails and long digit runs such as card or member numbers. */
export function scrubAnalyticsText(value: string, maxLength = 300): string {
  return value.replace(EMAIL, "[email]").replace(LONG_NUMBER, "[number]").slice(0, maxLength);
}

export interface ErrorContext {
  /** Where the error happened, such as `service_worker`, `popup` or `offer_check`. */
  source: string;
  /** Groups occurrences into one error tracking issue, such as `offer_check_failed:chase:request_failed`. */
  fingerprint?: string;
  handled?: boolean;
  [property: string]: unknown;
}

/** PostHog `$exception` properties for an error, with emails and long numbers removed. */
export function exceptionProperties(error: unknown, context: ErrorContext): AnalyticsProperties {
  const { fingerprint, handled = true, ...properties } = context;
  const type = error instanceof Error ? error.name : "Error";
  const value = scrubAnalyticsText(error instanceof Error ? error.message : String(error));
  return {
    ...properties,
    $exception_list: [{ type, value, mechanism: { handled, synthetic: !(error instanceof Error) } }],
    $exception_level: "error",
    $exception_fingerprint: fingerprint,
    error_stack: error instanceof Error && error.stack ? scrubAnalyticsText(error.stack, 4000) : undefined,
  };
}

/** Forwards an event from the popup or another extension page to the service worker. */
export function forwardAnalyticsEvent(event: string, properties: AnalyticsProperties = {}) {
  chrome.runtime.sendMessage({ type: ANALYTICS_CAPTURE_MESSAGE, event, properties }).catch(() => {});
}

/** Forwards an error from the popup or another extension page to the service worker. */
export function forwardAnalyticsError(error: unknown, context: ErrorContext) {
  forwardAnalyticsEvent("$exception", exceptionProperties(error, context));
}

/** Reports uncaught errors and rejections in the current extension context. */
export function installGlobalErrorReporting(
  scope: Pick<typeof globalThis, "addEventListener">,
  source: string,
  report: (error: unknown, context: ErrorContext) => void,
) {
  scope.addEventListener("error", (event: Event) => {
    const error = "error" in event && event.error ? event.error : "message" in event ? event.message : "Unknown error";
    report(error, { source, handled: false });
  });
  scope.addEventListener("unhandledrejection", (event: Event) => {
    report("reason" in event ? event.reason : "Unhandled rejection", { source, handled: false });
  });
}
