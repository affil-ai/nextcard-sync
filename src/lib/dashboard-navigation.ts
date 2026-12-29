// Only reuse the requested dashboard page in this window and profile.
// Keep issuer tabs, other wallets and unsaved work elsewhere untouched.
const pending = new Map<string, Promise<void>>();

export function openDashboard(url: string) {
  const existing = pending.get(url);
  if (existing) return existing;
  const request = navigate(new URL(url)).finally(() => pending.delete(url));
  pending.set(url, request);
  return request;
}

async function navigate(destination: URL) {
  const app = new URL(__NEXTCARD_URL__);
  if (destination.origin !== app.origin || !destination.pathname.startsWith("/dashboard/")) return;
  const origins = [app.origin, "https://www.nextcard.com"];
  const path = destination.pathname;
  const href = destination.href;
  const member = destination.searchParams.get("member");
  const candidates = await chrome.tabs.query({
    currentWindow: true,
    url: origins.map((origin) => origin + path + "*"),
  }).catch(() => []);
  destination.searchParams.sort();
  let best: { id: number; active: boolean; exact: boolean } | undefined;
  for (const tab of candidates) {
    const address = tab.pendingUrl || tab.url;
    if (tab.id == null || !address) continue;
    let page: URL;
    try {
      page = new URL(address);
    } catch {
      continue;
    }
    if (!origins.includes(page.origin) || page.pathname.replace(/\/$/, "") !== path ||
        page.searchParams.get("member") !== member) continue;
    page.searchParams.sort();
    const exact = page.search === destination.search;
    if (!best || (exact && !best.exact) || (exact === best.exact && tab.active)) {
      best = { id: tab.id, active: tab.active, exact };
    }
  }
  if (best) {
    if (best.active && best.exact) return;
    try {
      await chrome.tabs.update(best.id, best.exact ? { active: true } : { active: true, url: href });
      return;
    } catch {
      // A tab can close between the lookup and the click being handled.
      if (await chrome.tabs.get(best.id).catch(() => null)) return;
    }
  }
  await chrome.tabs.create({ url: href, active: true });
}
