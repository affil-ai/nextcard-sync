import { z } from "zod";
import { getAuth } from "../lib/auth";
import { openDashboard } from "../lib/dashboard-navigation";
import { getDisplayedRewardsMemberId } from "./state";
import { formatRelativeTime } from "./renderers/shared";
import {
  getStoredHouseholdContext,
  getSelectedHouseholdMember,
  HOUSEHOLD_CONTEXT_STORAGE_KEY,
  HOUSEHOLD_SELECTED_MEMBER_STORAGE_KEY,
  type HouseholdExtensionMember,
} from "../lib/household-context";
import {
  assessDoorDashUsage,
  doorDashMembershipFamily,
  doorDashSnapshotSchema,
  doorDashReplySchema,
  doorDashCardsReplySchema,
  doorDashSaveReplySchema,
  doorDashUsageOptionsReplySchema,
  doorDashExpectedCreditsReplySchema,
  type DoorDashCreditRow,
  doorDashUsageConfirmReplySchema,
  type DoorDashUsageOption,
  type DoorDashSnapshot,
} from "../providers/doordash";

function openDoorDashDashboard(destination: "cards" | "credits") {
  const url = new URL("/dashboard/" + destination, __NEXTCARD_URL__);
  const memberId = getDisplayedRewardsMemberId();
  if (memberId) url.searchParams.set("member", memberId);
  if (destination === "credits") url.searchParams.set("q", "DoorDash");
  void openDashboard(url.toString());
}

const dashPassUrl = "https://www.doordash.com/manage-subscription";

const viewStoragePrefix = "nextcard_doordash_provider_view_v2::";
const savedViewSchema = z.object({
  scopeKey: z.string(),
  cardLabel: z.string(),
  snapshot: doorDashSnapshotSchema,
});

function viewScopeKey(signedInAt: string, accountScopeId?: string, member?: HouseholdExtensionMember | null) {
  return JSON.stringify([signedInAt, accountScopeId ?? null, member?.id ?? null, member?.lifecycleVersion ?? null]);
}

// A saved view is evidence of a previous sync in this login, never permission
// to move a connection. Only the selected profile's live reply can link a card.
async function previouslySyncedMember(accountKey: string | null, selectedId: string) {
  if (!accountKey) return null;
  const auth = await getAuth();
  const context = await getStoredHouseholdContext();
  if (!auth?.signedInAt || !context?.householdActivated || !context.capabilities.householdReads) return null;
  const selected = await getSelectedHouseholdMember(context);
  if (selected?.id !== selectedId) return null;
  const candidates = context.members.map(member => ({
    member,
    key: viewScopeKey(auth.signedInAt, context.accountScopeId, member),
  }));
  const views = await chrome.storage.local.get(candidates.map(({ key }) => viewStoragePrefix + key));
  const matches = candidates.filter(({ key }) => {
    const view = savedViewSchema.safeParse(views[viewStoragePrefix + key]);
    return view.success && view.data.scopeKey === key && view.data.snapshot.accountKey === accountKey;
  });
  const previous = matches.length === 1 ? matches[0]?.member : null;
  return previous && previous.id !== selectedId ? previous.id : null;
}

async function openDashPassPage(tabId: number | undefined, onSignIn: (tabId: number) => void) {
  const tab =
    tabId === undefined
      ? await chrome.tabs.create({ url: dashPassUrl, active: true })
      : await chrome.tabs.update(tabId, { url: dashPassUrl, active: true });
  const openedId = tab.id;
  if (openedId === undefined)
    throw new Error("Could not open DashPass. Try again.");
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let waitingForLogin = false;
    const timer = setTimeout(() => finish(new Error("Sign in to DoorDash, then try connecting again.")), 180_000);
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (error) reject(error);
      else resolve();
    }
    async function inspect(checkedId: number) {
      try {
        const current = await chrome.tabs.get(checkedId);
        if (settled || !current.url) return;
        const url = new URL(current.url);
        const signInPage = url.origin === "https://identity.doordash.com" ||
          (url.origin === "https://www.doordash.com" && /^\/(?:consumer\/login|login|post-login)(?:\/|$)/.test(url.pathname));
        if (signInPage) {
          if (!waitingForLogin) onSignIn(checkedId);
          waitingForLogin = true;
          return;
        }
        if (url.origin !== "https://www.doordash.com") {
          finish(new Error("The tab left DoorDash. Try connecting again."));
          return;
        }
        if (current.status === "complete") finish();
      } catch {
        finish(new Error("The DoorDash tab was closed. Try connecting again."));
      }
    }
    function onUpdated(id: number, change: chrome.tabs.TabChangeInfo) {
      if (id === openedId && (change.status === "complete" || change.url)) void inspect(id);
    }
    function onRemoved(id: number) {
      if (id === openedId) finish(new Error("The DoorDash tab was closed. Try connecting again."));
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    void inspect(openedId);
  });
  return openedId;
}

export function mountDoorDashProvider() {
  const root = document.getElementById("doorDashProvider");
  if (!root) return;
  const panel = root;
  const header = document.createElement("button");
  header.type = "button";
  header.className = "provider-card doordash-provider-header";
  const icon = document.createElement("span");
  icon.className = "provider-icon doordash-provider-icon";
  const iconImage = document.createElement("img");
  iconImage.src = new URL("../icons/doordash.svg", import.meta.url).href;
  iconImage.alt = "";
  icon.append(iconImage);
  icon.setAttribute("aria-hidden", "true");
  const info = document.createElement("div");
  info.className = "provider-info";
  const title = document.createElement("div");
  title.className = "provider-name";
  title.textContent = "DoorDash";
  const subtitle = document.createElement("div");
  subtitle.className = "doordash-provider-subtitle";
  subtitle.textContent = "Chase credits";
  const synced = document.createElement("div");
  synced.className = "provider-last-sync";
  synced.setAttribute("role", "status");
  info.append(title, subtitle, synced);
  const body = document.createElement("div");
  body.id = "doorDashConnection";
  body.className = "doordash-connection";
  body.hidden = true;
  const arrow = document.createElement("span");
  arrow.className = "provider-arrow";
  arrow.textContent = "›";
  arrow.setAttribute("aria-hidden", "true");
  header.setAttribute("aria-label", "Connect DoorDash");
  header.setAttribute("aria-controls", body.id);
  function expand(expanded: boolean) {
    body.hidden = !expanded;
    header.setAttribute("aria-expanded", String(expanded));
  }
  function revealResults() {
    expand(!panel.classList.contains("is-connected"));
    (panel.closest(".benefit-connections") ?? panel).scrollIntoView?.({
      block: "start",
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }
  header.setAttribute("aria-expanded", "false");
  header.addEventListener("click", () => {
    if (panel.getAttribute("aria-busy") === "true") return;
    if (!body.hidden) expand(false);
    else if (snapshot) expand(true);
    else check.click();
  });
  const tabLabel = document.createElement("label");
  tabLabel.htmlFor = "doorDashTab";
  tabLabel.textContent = "Choose your DoorDash account tab";
  tabLabel.hidden = true;
  const select = document.createElement("select");
  select.id = "doorDashTab";
  select.name = "doorDashTab";
  select.setAttribute("aria-label", "DoorDash account tab to check");
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.textContent = "Refresh tabs";
  const check = document.createElement("button");
  check.type = "button";
  check.id = "doorDashCheck";
  check.className = "tool-link-btn doordash-refresh-button";
  check.textContent = "Connect";
  const status = document.createElement("p");
  status.id = "doorDashStatus";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const membership = document.createElement("div");
  membership.className = "doordash-membership";
  const benefits = document.createElement("section");
  benefits.className = "doordash-benefits";
  const creditRows = document.createElement("div");
  creditRows.id = "doorDashCreditRows";
  const saveBox = document.createElement("div");
  saveBox.className = "doordash-card-picker";
  saveBox.hidden = true;
  const cardLabel = document.createElement("label");
  cardLabel.htmlFor = "doorDashCard";
  cardLabel.textContent = "Linked card in nextcard";
  const cardSelect = document.createElement("select");
  cardSelect.id = "doorDashCard";
  cardSelect.name = "doorDashCard";
  const save = document.createElement("button");
  save.type = "button";
  save.id = "doorDashSave";
  save.className = "sync-btn";
  save.textContent = "Save connection";
  const mismatch = document.createElement("p");
  mismatch.id = "doorDashCardMismatch";
  mismatch.setAttribute("role", "alert");
  mismatch.hidden = true;
  const manageCards = document.createElement("button");
  manageCards.type = "button";
  manageCards.className = "tool-link-btn";
  manageCards.textContent = "Manage cards";
  manageCards.addEventListener("click", () => {
    openDoorDashDashboard("cards");
  });
  const profileSelect = document.getElementById("householdMemberSelect");
  function availableProfilePicker() {
    if (!(profileSelect instanceof HTMLSelectElement) || profileSelect.disabled || profileSelect.closest("[hidden]"))
      return null;
    return Array.from(profileSelect.options).filter((option) => !option.disabled).length > 1
      ? profileSelect : null;
  }
  const switchProfile = document.createElement("button");
  switchProfile.type = "button";
  switchProfile.className = "tool-link-btn";
  switchProfile.textContent = "Switch profile";
  switchProfile.hidden = true;
  switchProfile.addEventListener("click", (event) => {
    const picker = availableProfilePicker();
    if (!picker) return;
    // The primary profile's picker lives in the account menu, which closes on outside clicks.
    event.stopPropagation();
    const menu = picker.closest("details.user-menu");
    if (menu instanceof HTMLDetailsElement) menu.open = true;
    picker.focus();
    try {
      picker.showPicker?.();
    } catch {
      // The focused select remains usable when the browser blocks opening a native picker.
    }
  });
  const cardActions = document.createElement("div");
  cardActions.className = "doordash-card-actions";
  cardActions.append(save, switchProfile, manageCards);
  saveBox.append(cardLabel, cardSelect, mismatch, cardActions);
  const actions = document.createElement("div");
  actions.className = "doordash-actions";
  actions.append(refresh);
  header.append(icon, info, arrow);
  const profileChoice = document.createElement("div");
  profileChoice.className = "doordash-profile-choice";
  profileChoice.hidden = true;
  function offerPreviousProfile(memberId: string) {
    const picker = availableProfilePicker();
    const previous = picker && Array.from(picker.options).find(option => option.value === memberId && !option.disabled);
    if (!picker || !previous || picker.value === memberId) return false;
    const selectedId = picker.value;
    const prompt = document.createElement("strong");
    prompt.textContent = "Check your profile";
    const help = document.createElement("p");
    help.textContent = `This DoorDash login last synced to ${previous.label}. Switch back, or sign in to a different DoorDash account and check again.`;
    const usePrevious = document.createElement("button");
    usePrevious.type = "button";
    usePrevious.className = "sync-btn";
    usePrevious.textContent = `Switch to ${previous.label}`;
    usePrevious.addEventListener("click", () => {
      if (availableProfilePicker() !== picker || picker.value !== selectedId ||
          !picker.contains(previous) || previous.disabled || previous.value !== memberId) return;
      picker.value = memberId;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "tool-link-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      resetConnection();
      header.focus();
    });
    profileChoice.replaceChildren(prompt, help, usePrevious, cancel);
    profileChoice.hidden = false;
    membership.replaceChildren();
    benefits.hidden = true;
    status.textContent = "";
    return true;
  }
  const links = document.createElement("div");
  links.className = "doordash-links";
  links.append(check);
  body.append(tabLabel, select, actions, profileChoice, membership, status, saveBox, benefits);
  const usageBox = document.createElement("div");
  usageBox.hidden = true;
  const usageLabel = document.createElement("label");
  usageLabel.htmlFor = "doorDashUsageCredit";
  usageLabel.textContent = "Credit";
  const usageCredit = document.createElement("select");
  usageCredit.id = "doorDashUsageCredit";
  usageCredit.name = "doorDashUsageCredit";
  const countLabel = document.createElement("label");
  countLabel.htmlFor = "doorDashUsageCount";
  countLabel.textContent = "Total uses this period";
  const usageCount = document.createElement("select");
  usageCount.id = "doorDashUsageCount";
  usageCount.name = "doorDashUsageCount";
  const confirmUsageButton = document.createElement("button");
  confirmUsageButton.type = "button";
  confirmUsageButton.className = "sync-btn";
  confirmUsageButton.textContent = "Mark as used";
  const cancelUsage = document.createElement("button");
  cancelUsage.type = "button";
  cancelUsage.className = "tool-link-btn";
  cancelUsage.textContent = "Cancel";
  usageBox.append(
    usageLabel,
    usageCredit,
    countLabel,
    usageCount,
    confirmUsageButton,
    cancelUsage,
  );
  body.append(usageBox, links);
  panel.append(header, body);
  let snapshot: DoorDashSnapshot | null = null;
  const matchedCardIds = new Set<string>();
  let usageOptions: DoorDashUsageOption[] = [];
  let busy = false;
  let revision = 0;
  let overlayTabId: number | null = null;
  async function showSignInOverlay(tabId: number) {
    try { await chrome.tabs.sendMessage(tabId, { type: "DOORDASH_PAGE_OVERLAY", state: "waiting" }); }
    catch { /* The page script announces when navigation finishes loading it. */ }
  }
  function clearSignInOverlay() {
    const tabId = overlayTabId;
    overlayTabId = null;
    if (tabId !== null) void chrome.tabs.sendMessage(tabId, { type: "DOORDASH_PAGE_OVERLAY", state: "clear" }).catch(() => {});
  }
  chrome.runtime.onMessage.addListener((message: unknown, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab?.id !== overlayTabId || typeof message !== "object" || message === null || !("type" in message) || message.type !== "DOORDASH_OVERLAY_READY") return false;
    if (sender.url && ["https://www.doordash.com", "https://identity.doordash.com"].includes(new URL(sender.url).origin) && overlayTabId !== null) void showSignInOverlay(overlayTabId);
    return false;
  });

  async function currentScopeKey() {
    const auth = await getAuth();
    if (!auth) return null;
    const context = await getStoredHouseholdContext();
    const member = context ? await getSelectedHouseholdMember(context) : null;
    if (context?.householdActivated && !member) return null;
    return viewScopeKey(auth.signedInAt, context?.accountScopeId, member);
  }
  async function restoreConnection() {
    const expectedRevision = revision;
    try {
      const scopeKey = await currentScopeKey();
      if (!scopeKey) return;
      const storageKey = `${viewStoragePrefix}${scopeKey}`;
      const stored = await chrome.storage.local.get(storageKey);
      const cached = savedViewSchema.safeParse(stored[storageKey]);
      if (
        expectedRevision !== revision ||
        !cached.success ||
        cached.data.scopeKey !== scopeKey
      )
        return;
      snapshot = cached.data.snapshot;
      render(snapshot);
      showConnected(cached.data.cardLabel, `Synced ${formatRelativeTime(snapshot.checkedAt)}`);
    } catch {
      // A missing local summary never prevents an explicit backend sync.
    }
  }
  function showConnected(card: string, message: string) {
    membership.replaceChildren();
    saveBox.hidden = true;
    status.textContent = "";
    // Keep the last four digits with the preceding card name or nickname.
    subtitle.textContent = card.replace(/ · (\d{4})$/, "\u00a0·\u00a0$1");
    synced.textContent = message;
    info.append(synced, subtitle);
    header.setAttribute("aria-label", "DoorDash credit details");
    panel.classList.add("is-connected");
    check.textContent = "Sync again";
    check.className = "rewards-summary-primary rewards-summary-sync";
    links.className = "rewards-summary-actions";
    panel.append(links);
    if (links.querySelector("#doorDashDashboard")) return;
    const dashboard = document.createElement("button");
    dashboard.type = "button";
    dashboard.id = "doorDashDashboard";
    dashboard.className = "rewards-summary-secondary rewards-summary-details";
    dashboard.textContent = "View in nextcard ↗";
    dashboard.setAttribute("aria-label", "View DoorDash credits in nextcard");
    dashboard.addEventListener("click", () => openDoorDashDashboard("credits"));
    links.append(dashboard);
  }
  function clearResult() {
    snapshot = null;
    header.setAttribute("aria-label", "Connect DoorDash");
    check.textContent = "Connect";
    panel.classList.remove("is-connected");
    profileChoice.hidden = true;
    profileChoice.replaceChildren();
    info.append(subtitle, synced);
    membership.replaceChildren();
    links.querySelector("#doorDashDashboard")?.remove();
    links.className = "doordash-links";
    check.className = "tool-link-btn doordash-refresh-button";
    body.append(links);
    subtitle.textContent = "Chase credits";
    synced.textContent = "";
    delete status.dataset.state;
    usageBox.hidden = true;
    usageOptions = [];
    benefits.replaceChildren();
    creditRows.replaceChildren();
    saveBox.hidden = true;
    save.hidden = false;
    switchProfile.hidden = true;
    matchedCardIds.clear();
    cardSelect.replaceChildren();
    mismatch.hidden = true;
    mismatch.textContent = "";
  }
  async function refreshTabs() {
    const selected = select.value;
    const currentRevision = revision;
    const tabs = await chrome.tabs.query({ url: "https://www.doordash.com/*" });
    if (currentRevision !== revision) return;
    select.replaceChildren();
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      const option = document.createElement("option");
      option.value = String(tab.id);
      option.textContent = tab.title ?? "DoorDash";
      select.append(option);
    }
    if (tabs.some((tab) => String(tab.id) === selected))
      select.value = selected;
    else {
      const active = tabs.find((tab) => tab.active);
      if (active?.id !== undefined) select.value = String(active.id);
    }
    select.hidden = select.options.length < 2;
    tabLabel.hidden = select.hidden;
    refresh.hidden = select.options.length < 2;
    actions.hidden = refresh.hidden;
    check.disabled = busy;
  }
  function renderCreditRows(rows: DoorDashCreditRow[]) {
    creditRows.replaceChildren();
    if (!rows.length) {
      creditRows.textContent = "We couldn’t confirm the credits for this account.";
      return;
    }
    const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
    const cents = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
    const money = (amount: number) => (Number.isInteger(amount) ? dollars : cents).format(amount);
    for (const row of rows) {
      const item = document.createElement("article");
      item.className = "doordash-credit-row";
      const title = document.createElement("strong");
      const label = document.createElement("span");
      label.textContent = row.label;
      const amount = document.createElement("span");
      amount.textContent = row.maxUses > 1 ? `${row.maxUses} × ${money(row.amountPerUse)} credits` : money(row.amountPerUse);
      title.append(label, amount);
      const period = document.createElement("p");
      const end = new Date(`${row.periodEnd}T12:00:00Z`);
      period.textContent = row.frequency === "quarterly"
        ? `Quarterly · Q${Math.floor(end.getUTCMonth() / 3) + 1} ${end.getUTCFullYear()}`
        : `Monthly · ${end.toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" })}`;
      item.append(title, period);
      if (row.individualUseSavings !== undefined) {
        const savings = row.individualUseSavings;
        for (let index = 0; index < row.maxUses; index++) {
          const amount = savings?.[index];
          const slot = document.createElement("div");
          slot.className = "doordash-credit-use";
          slot.dataset.used = String(amount != null);
          slot.dataset.source = amount != null ? "recorded" : "unknown";
          const usage = amount != null ? `${money(amount)} saved` : savings ? "No use recorded" : "Breakdown unavailable";
          const allowance = document.createElement("span");
          allowance.textContent = `Credit ${index + 1} · up to ${money(row.amountPerUse)}`;
          const result = document.createElement("strong");
          result.textContent = usage;
          slot.append(allowance, result);
          item.append(slot);
        }
        const note = document.createElement("p");
        note.textContent = !savings
          ? (row.recordedAmount == null ? "" : money(row.recordedAmount) + " recorded. ") + "Check your orders for individual savings."
          : row.availability === "available" ? "DoorDash shows an available promo."
          : row.availability === "likely_used" ? "DoorDash no longer shows this promo. Check your orders for exact savings."
          : "Check your orders for exact savings.";
        item.append(note);
        creditRows.append(item);
        continue;
      }
      const exhausted = row.availability === "likely_used";
      for (let index = 0; index < row.maxUses; index++) {
        const recorded = index < (row.recordedUses ?? 0);
        const inferred = !recorded && exhausted;
        // An available campaign confirms at least one use, never every slot.
        const available = row.availability === "available" && index === (row.recordedUses ?? 0);
        const state = recorded ? "Used" : inferred ? "Likely used" : available ? "Available"
          : row.maxUses > 1 ? "Unconfirmed" : "Usage unknown";
        const slot = document.createElement("div");
        slot.className = "doordash-credit-use";
        slot.dataset.used = String(recorded);
        slot.dataset.source = recorded ? "recorded" : inferred ? "inferred" : available ? "available" : "unknown";
        if (inferred) slot.title = "Inferred from DoorDash promo availability, not a recorded redemption.";
        slot.setAttribute("aria-label", `${row.label}, use ${index + 1} of ${row.maxUses}: ${state}`);
        if (row.maxUses > 1) {
          const credit = document.createElement("span");
          credit.textContent = `Credit ${index + 1} · ${money(row.amountPerUse)}`;
          slot.append(credit);
        }
        const badge = document.createElement("strong");
        badge.textContent = state;
        slot.append(badge);
        item.append(slot);
      }
      if (row.maxUses > 1) {
        const remaining = row.maxUses - (row.recordedUses ?? 0);
        const note = document.createElement("p");
        note.className = "doordash-credit-availability";
        note.textContent = (row.recordedUses ?? 0) >= row.maxUses
          ? `All ${row.maxUses} credits marked as used.`
          : row.availability === "available"
            ? remaining === 1 ? "1 credit remaining" : `1 to ${remaining} credits remaining`
            : row.availability === "likely_used"
              ? `DoorDash no longer shows this promo. Check your orders to confirm usage.`
              : "Availability could not be confirmed.";
        item.append(note);
      }
      if (row.recordedUses === null && row.recordedAmount) {
        const note = document.createElement("p");
        note.textContent = `${money(row.recordedAmount)} recorded. Exact uses unknown.`;
        item.append(note);
      }
      const confirmedAvailable = row.availability === "available";
      if (row.cardCreditId && row.recordedUses !== row.maxUses && !confirmedAvailable && !exhausted) {
        const mark = document.createElement("button");
        mark.type = "button";
        mark.className = "tool-link-btn";
        mark.textContent = row.maxUses === 1 && row.availability === "likely_used" ? "Save usage" : "Mark as used";
        mark.addEventListener("click", () => { void loadUsageOptions(row.cardCreditId); });
        item.append(mark);
      }
      creditRows.append(item);
    }
  }
  async function refreshBenefitRows() {
    if (busy || !snapshot || !matchedCardIds.has(cardSelect.value)) return;
    const currentRevision = revision;
    const selectedCard = cardSelect.value;
    usageBusy(true);
    creditRows.textContent = "Loading credits…";
    try {
      const response = doorDashUsageOptionsReplySchema.parse(await chrome.runtime.sendMessage({ type: "DOORDASH_USAGE_OPTIONS", userCardId: selectedCard }));
      if (currentRevision !== revision || selectedCard !== cardSelect.value) return;
      if (!response.ok) throw new Error(response.error);
      const frequency = assessDoorDashUsage(snapshot).frequency;
      if (!frequency) throw new Error("Promo frequency unknown");
      const options = response.options.map((option): DoorDashCreditRow => ({
        ...option, key: option.cardCreditId, frequency, availability: option.availability ?? "unknown",
      }));
      renderCreditRows([...(response.itemizedCredits ?? []), ...options]);
      if (response.itemizedCredits === undefined) {
        // Older servers omit savings tracked per order. Show only promotions
        // actually reported by this DoorDash account, never inferred limits.
        const checkedSources = new Set(snapshot.checks.filter((check) => check.status === "ok").map((check) => check.source));
        const promos = snapshot.campaigns.filter((campaign) =>
          campaign.availability === "offered" && campaign.sources.some((source) => checkedSources.has(source)));
        if (promos.length) {
          const heading = document.createElement("h4");
          heading.textContent = "Promos shown by DoorDash";
          const list = document.createElement("ul");
          list.className = "doordash-promos";
          for (const promo of promos) {
            const entry = document.createElement("li");
            const name = document.createElement("strong");
            name.textContent = promo.title;
            entry.append(name);
            const detail = promo.descriptions.find((text) => text !== promo.title);
            if (detail) entry.append(document.createTextNode(" · " + detail));
            list.append(entry);
          }
          creditRows.append(heading, list);
        }
        const note = document.createElement("p");
        note.className = "doordash-credit-availability";
        note.textContent = "Per-order savings aren’t available here. Check your credits in nextcard for the full breakdown.";
        creditRows.append(note);
      }
    } catch {
      if (currentRevision === revision && selectedCard === cardSelect.value)
        creditRows.textContent = "Could not load credit usage. Sync again.";
    } finally {
      if (currentRevision === revision) usageBusy(false);
    }
  }
  function render(data: DoorDashSnapshot) {
    header.setAttribute("aria-label", "Sync DoorDash");
    benefits.replaceChildren();
    benefits.hidden = false;
    const assessment = assessDoorDashUsage(data);
    const membershipLabel = document.createElement("span");
    membershipLabel.textContent = "DashPass membership";
    const plan = document.createElement("strong");
    const membershipName =
      data.membership.find((label) => label.includes(" ")) ??
      data.membership[0]?.replace(/([a-z])([A-Z])/g, "$1 $2");
    plan.textContent = membershipName ? membershipName.replace(/\s+subscription\b/i, "") : "Couldn’t identify this plan";
    membership.replaceChildren(membershipLabel, plan);
    if (assessment.frequency) {
      const cadence = document.createElement("span");
      cadence.textContent = assessment.frequency === "monthly" ? "Monthly credits" : "Quarterly credits";
      membership.append(cadence);
    }
    const heading = document.createElement("h3");
    heading.textContent = "DoorDash credits";
    creditRows.textContent = "Select Sync again to see current credits.";
    benefits.append(heading, creditRows);
  }
  select.addEventListener("change", () => {
    revision++;
    clearResult();
    status.textContent = "Check this tab to read its current DoorDash account.";
  });
  refresh.addEventListener("click", () => {
    revision++;
    clearResult();
    status.textContent = "Choose the DoorDash account you want to sync.";
    void refreshTabs().catch(() => {
      status.textContent = "Could not list DoorDash tabs. Try again.";
    });
  });
  check.addEventListener("click", async () => {
    if (busy) return;
    expand(false);
    const currentRevision = ++revision;
    let linkedCardToSync: string | null = null;
    clearResult();
    busy = true;
    check.disabled = true;
    select.disabled = true;
    refresh.disabled = true;
    panel.setAttribute("aria-busy", "true");
    status.textContent = "Checking DoorDash benefits…";
    synced.textContent = "Opening DoorDash…";
    check.textContent = "Refreshing…";
    try {
      await refreshTabs();
      if (currentRevision !== revision) return;
      status.textContent = "Opening DashPass…";
      synced.textContent = "Opening DoorDash…";
      const tabId = await openDashPassPage(
        select.value ? Number(select.value) : undefined,
        (tabId) => {
          if (currentRevision !== revision) return;
          status.textContent = "Sign in to DoorDash. Sync will continue automatically.";
          synced.textContent = "Waiting for sign-in…";
          overlayTabId = tabId;
          void showSignInOverlay(tabId);
        },
      );
      if (currentRevision !== revision) return;
      clearSignInOverlay();
      status.textContent = "Checking DoorDash benefits…";
      subtitle.textContent = "Chase credits";
      synced.textContent = "Checking credits…";
      const raw: unknown = await chrome.runtime.sendMessage({
        type: "DOORDASH_TEST_CHECK",
        tabId,
      });
      if (currentRevision !== revision) return;
      const response = doorDashReplySchema.parse(raw);
      if (!response.ok) throw new Error(response.error);
      snapshot = response.snapshot;
      render(snapshot);
      let noBenefitsFound = false;
      try {
        const expected = doorDashExpectedCreditsReplySchema.parse(await chrome.runtime.sendMessage({ type: "DOORDASH_BENEFITS" }));
        if (currentRevision !== revision) return;
        if (!expected.ok) throw new Error(expected.error);
        noBenefitsFound = expected.benefits.length === 0;
        renderCreditRows(expected.benefits);
      } catch (error) {
        if (currentRevision === revision) creditRows.textContent = error instanceof Error && !(error instanceof z.ZodError) ? error.message : "Could not load your credits. Try syncing again.";
      }
      if (currentRevision !== revision) return;
      synced.textContent = "Loading cards…";
      status.textContent = `Checked ${new Date(snapshot.checkedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}. Loading your nextcard cards…`;
      try {
        const cards = doorDashCardsReplySchema.parse(
          await chrome.runtime.sendMessage({ type: "DOORDASH_TEST_CARDS" }),
        );
        if (currentRevision !== revision) return;
        if (!cards.ok) throw new Error(cards.error);
        const picker = availableProfilePicker();
        if (!cards.connectedUserCardId && picker) {
          const previous = await previouslySyncedMember(snapshot.accountKey, picker.value);
          if (currentRevision !== revision) return;
          if (previous && offerPreviousProfile(previous)) return;
        }
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Choose your card";
        cardSelect.append(placeholder);
        const membershipFamily = assessDoorDashUsage(snapshot).family;
        const matchingCards = cards.cards.filter((card) =>
          Boolean(
            membershipFamily &&
            card.catalogName &&
            doorDashMembershipFamily(card.catalogName) === membershipFamily,
          ),
        );
        for (const card of matchingCards) matchedCardIds.add(card.userCardId);
        const otherCards = cards.cards.filter((card) => !matchedCardIds.has(card.userCardId));
        for (const [label, groupCards] of [
          ["Matching cards", matchingCards],
          ["Other cards", otherCards],
        ] satisfies [string, typeof cards.cards][]) {
          if (!groupCards.length) continue;
          const group = document.createElement("optgroup");
          group.label = label;
          for (const card of groupCards) {
            const option = document.createElement("option");
            option.value = card.userCardId;
            const nickname = card.catalogName && card.name.trim() !== card.catalogName.trim()
              ? ` (${card.name.trim()})` : "";
            option.textContent = `${card.catalogName ?? card.name}${nickname}${card.lastFourDigits ? ` · ${card.lastFourDigits}` : ""}`;
            group.append(option);
          }
          cardSelect.append(group);
        }
        save.disabled = true;
        if (
          cards.connectedUserCardId &&
          matchedCardIds.has(cards.connectedUserCardId)
        ) {
          cardSelect.value = cards.connectedUserCardId;
          linkedCardToSync = cards.connectedUserCardId;
          save.disabled = false;
        }
        saveBox.hidden = false;
        cardSelect.hidden = matchingCards.length === 0;
        cardLabel.hidden = cardSelect.hidden;
        save.hidden = matchingCards.length === 0;
        manageCards.textContent = cards.cards.length ? "Manage cards" : "Add a card";
        switchProfile.hidden = !picker || !!linkedCardToSync;
        if (!matchingCards.length) {
          benefits.hidden = noBenefitsFound;
          status.dataset.state = "unmatched";
          status.textContent = cards.cards.length
            ? "No matching card in this profile. Check the account open in DoorDash, then try again."
            : "Add a card to this profile to connect DoorDash.";
        } else {
          status.textContent = picker && !linkedCardToSync
            ? `Choose the card linked to DoorDash for ${picker.selectedOptions[0]?.label ?? "this profile"}.`
            : "Choose your linked card.";
        }
      } catch (error) {
        if (currentRevision !== revision) return;
        status.textContent = `DoorDash was checked, but saving is unavailable. ${error instanceof Error ? error.message : "Retry the check."}`;
      }
    } catch (error) {
      if (currentRevision === revision)
        status.textContent =
          error instanceof Error
            ? error.message
            : "DoorDash check failed. Retry.";
    } finally {
      if (currentRevision === revision) {
        clearSignInOverlay();
        if (!snapshot) subtitle.textContent = "Chase credits";
        busy = false;
        check.disabled = false;
        check.textContent = snapshot ? "Check again" : "Connect";
        select.disabled = false;
        refresh.disabled = false;
        panel.removeAttribute("aria-busy");
        synced.textContent = linkedCardToSync ? "Saving to nextcard…" : snapshot ? "Checked just now" : "Sync failed. Try again.";
        if (!linkedCardToSync) revealResults();
      }
    }
    if (currentRevision !== revision) return;
    updateCardMatch();
    if (linkedCardToSync && !save.disabled)
      save.click();
  });
  function updateCardMatch() {
    const differs = Boolean(
      cardSelect.value && !matchedCardIds.has(cardSelect.value),
    );
    mismatch.hidden = !differs;
    mismatch.textContent = differs
      ? "This card doesn’t match your DashPass plan. Update it in nextcard or choose the matching card."
      : "";
    save.disabled =
      busy || !cardSelect.value || !matchedCardIds.has(cardSelect.value);
  }
  cardSelect.addEventListener("change", () => {
    usageBox.hidden = true;
    usageOptions = [];
    updateCardMatch();
    if (matchedCardIds.has(cardSelect.value)) {
      status.textContent = "Save this connection to track credits in nextcard.";
      void refreshBenefitRows();
    } else if (snapshot) {
      // A changed choice must not leave a different card’s usage or actions visible.
      render(snapshot);
      creditRows.textContent = "Choose a matching card to load its credits.";
      if (matchedCardIds.size) status.textContent = "Choose your linked card.";
    }
  });
  function usageBusy(value: boolean) {
    busy = value;
    check.disabled = value;
    save.disabled = value;
    select.disabled = value;
    cardSelect.disabled = value;
    refresh.disabled = value;
    usageCredit.disabled = value;
    usageCount.disabled = value;
    confirmUsageButton.disabled = value;
    cancelUsage.disabled = value;
    if (!value) updateCardMatch();
  }
  function renderUsageCount() {
    const option = usageOptions.find(
      (item) => item.cardCreditId === usageCredit.value,
    );
    usageCount.replaceChildren();
    usageCount.add(new Option("Choose uses", ""));
    if (option) {
      for (let uses = 1; uses <= option.maxUses; uses++)
        usageCount.add(new Option(`${uses} used`, String(uses)));
      if (option.maxUses === 1) usageCount.value = "1";
    }
    countLabel.hidden = option?.maxUses === 1;
    usageCount.hidden = countLabel.hidden;
    confirmUsageButton.disabled = !option || !usageCount.value;
  }
  async function confirmUsage(option: DoorDashUsageOption, uses: number) {
    if (busy || !snapshot || !cardSelect.value) return;
    const currentRevision = revision;
    usageBusy(true);
    status.textContent = "Saving usage…";
    let savedUsage = false;
    try {
      const response = doorDashUsageConfirmReplySchema.parse(
        await chrome.runtime.sendMessage({
          type: "DOORDASH_USAGE_CONFIRM",
          userCardId: cardSelect.value,
          confirmation: {
            cardCreditId: option.cardCreditId,
            periodStart: option.periodStart,
            periodEnd: option.periodEnd,
            uses,
          },
        }),
      );
      if (currentRevision !== revision) return;
      if (!response.ok) throw new Error(response.error);
      usageBox.hidden = true;
      savedUsage = true;
      showConnected(cardSelect.selectedOptions[0]?.textContent ?? "Connected card", "Usage saved");
    } catch (error) {
      if (currentRevision === revision)
        status.textContent =
          error instanceof Error
            ? error.message
            : "Could not save usage. Try again.";
    } finally {
      if (currentRevision === revision) usageBusy(false);
    }
    if (savedUsage && currentRevision === revision) await refreshBenefitRows();
  }
  async function loadUsageOptions(cardCreditId?: string) {
    updateCardMatch();
    if (busy || !snapshot || !cardSelect.value || save.disabled) return;
    const currentRevision = revision;
    usageBusy(true);
    status.textContent = "Loading credit…";
    let single: DoorDashUsageOption | undefined;
    try {
      const parsed = doorDashUsageOptionsReplySchema.safeParse(
        await chrome.runtime.sendMessage({
          type: "DOORDASH_USAGE_OPTIONS",
          userCardId: cardSelect.value,
        }),
      );
      if (!parsed.success)
        throw new Error(
          "Usage confirmation needs the backend update. Usage unchanged.",
        );
      const response = parsed.data;
      if (currentRevision !== revision) return;
      if (!response.ok) throw new Error(response.error);
      usageOptions = cardCreditId ? response.options.filter((option) => option.cardCreditId === cardCreditId) : response.options;
      if (!usageOptions.length)
        throw new Error(
          "No matching credit found. Check your card and sync again.",
        );
      usageCredit.replaceChildren();
      usageCredit.add(new Option("Choose credit", ""));
      for (const option of usageOptions)
        usageCredit.add(
          new Option(
            `${option.label} · ${option.periodStart} to ${option.periodEnd}`,
            option.cardCreditId,
          ),
        );
      if (usageOptions.length === 1) {
        usageCredit.value = usageOptions[0]?.cardCreditId ?? "";
        single = usageOptions[0]?.maxUses === 1 ? usageOptions[0] : undefined;
      }
      usageLabel.hidden = usageOptions.length === 1;
      usageCredit.hidden = usageLabel.hidden;
      usageBox.hidden = false;
      for (const button of creditRows.querySelectorAll("button")) button.hidden = true;
      save.hidden = true;
      status.textContent = "Confirm total uses for this period.";
    } catch (error) {
      if (currentRevision === revision)
        status.textContent =
          error instanceof Error
            ? error.message
            : "Could not load credit. Try again.";
    } finally {
      if (currentRevision === revision) {
        usageBusy(false);
        renderUsageCount();
      }
    }
    if (single && currentRevision === revision) await confirmUsage(single, 1);
  }
  usageCredit.addEventListener("change", renderUsageCount);
  usageCount.addEventListener("change", () => {
    confirmUsageButton.disabled = !usageCredit.value || !usageCount.value;
  });
  confirmUsageButton.addEventListener("click", () => {
    const option = usageOptions.find(
      (item) => item.cardCreditId === usageCredit.value,
    );
    if (option && usageCount.value)
      void confirmUsage(option, Number(usageCount.value));
  });
  cancelUsage.addEventListener("click", () => {
    usageBox.hidden = true;
    save.hidden = false;
    for (const button of creditRows.querySelectorAll("button")) button.hidden = false;
    status.textContent = "Usage unchanged.";
  });
  save.addEventListener("click", async () => {
    updateCardMatch();
    if (busy || !snapshot || !cardSelect.value || save.disabled) return;
    busy = true;
    const currentRevision = ++revision;
    save.disabled = true;
    check.disabled = true;
    refresh.disabled = true;
    select.disabled = true;
    cardSelect.disabled = true;
    status.textContent =
      "Rechecking the DoorDash account and saving availability…";
    let savedConnection = false;
    try {
      const response = doorDashSaveReplySchema.parse(
        await chrome.runtime.sendMessage({
          type: "DOORDASH_TEST_SAVE",
          userCardId: cardSelect.value,
        }),
      );
      if (currentRevision !== revision) return;
      if (!response.ok) {
        if (response.code === "account_already_connected") {
          status.dataset.state = "unmatched";
          benefits.hidden = true;
          switchProfile.hidden = !availableProfilePicker();
          cardSelect.value = "";
          matchedCardIds.clear();
          cardLabel.hidden = cardSelect.hidden = save.hidden = true;
          status.textContent = response.error;
          synced.textContent = "Connection unchanged";
          return;
        }
        throw new Error(response.error);
      }
      snapshot = response.snapshot;
      savedConnection = true;
      render(snapshot);
      showConnected(cardSelect.selectedOptions[0]?.textContent ?? "Connected card", "Synced just now");
      revealResults();
      try {
        const scopeKey = await currentScopeKey();
        if (currentRevision !== revision) return;
        if (scopeKey)
          await chrome.storage.local.set({
            [`${viewStoragePrefix}${scopeKey}`]: {
              scopeKey,
              cardLabel: subtitle.textContent,
              snapshot,
            },
          });
      } catch {
        // A saved connection does not depend on the local summary.
      }
    } catch (error) {
      if (currentRevision !== revision) return;
      synced.textContent = "Couldn’t save";
      status.textContent =
        error instanceof Error
          ? error.message
          : "Could not save. Check again and retry.";
      save.disabled = false;
    } finally {
      if (currentRevision === revision) {
        busy = false;
        check.disabled = false;
        refresh.disabled = false;
        select.disabled = false;
        cardSelect.disabled = false;
        if (!savedConnection) revealResults();
      }
    }
    if (savedConnection && currentRevision === revision) {
      await refreshBenefitRows();
    }
  });
  function resetConnection() {
    clearSignInOverlay();
    revision++;
    clearResult();
    usageBusy(false);
    panel.removeAttribute("aria-busy");
    status.textContent = "";
    expand(false);
  }
  profileSelect?.addEventListener("change", resetConnection);
  document
    .getElementById("userSignOutBtn")
    ?.addEventListener("click", resetConnection);
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (
      areaName === "local" &&
      ("nextcard_auth" in changes ||
        HOUSEHOLD_SELECTED_MEMBER_STORAGE_KEY in changes ||
        HOUSEHOLD_CONTEXT_STORAGE_KEY in changes)
    ) {
      resetConnection();
      void restoreConnection();
    }
  });
  void restoreConnection();
  void refreshTabs().catch(() => {
    status.textContent = "Could not list DoorDash tabs. Try refreshing.";
  });
}
