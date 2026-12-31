import { discoverySettings, type DiscoveryIssuer, type DiscoverySettings } from "../lib/offer-discovery";

const names = { amex: "Amex", chase: "Chase" };
let sequence = 0;
let current: DiscoverySettings | undefined;

function preference(label: string, checked: boolean, change: (enabled: boolean) => void) {
  const row = document.createElement("label");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  input.onchange = () => change(input.checked);
  row.append(input, label);
  return row;
}

export function resetDiscoverySettings() {
  sequence++;
  current = undefined;
  const host = document.getElementById("signInOfferSettings");
  if (host) {
    host.hidden = true;
    host.replaceChildren();
  }
  document.querySelectorAll(".discovered-count").forEach(n => n.remove());
}

export async function renderDiscoverySettings(
  enable: (issuer: DiscoveryIssuer) => void,
  update?: { issuer: DiscoveryIssuer } | { muted: boolean },
) {
  const host = document.getElementById("signInOfferSettings");
  if (!host) return;
  const attempt = ++sequence;
  const result = await chrome.runtime.sendMessage(update
    ? { type: "SET_OFFER_DISCOVERY", profile: current?.profile, ...update }
    : { type: "GET_OFFER_DISCOVERY" }).catch(() => null);
  if (attempt !== sequence) return;
  const settings = discoverySettings.safeParse(result).data;
  if (!settings) return resetDiscoverySettings();
  if (JSON.stringify(settings) === JSON.stringify(current) && !update) return;
  current = settings;
  document.querySelectorAll(".discovered-count").forEach(n => n.remove());
  const banks = settings.banks.filter(b => b.supported);
  host.hidden = !banks.length;
  const heading = document.createElement("strong");
  heading.textContent = "Check offers at sign-in";
  host.replaceChildren(heading);
  for (const bank of banks) {
    const issuer = bank.issuer;
    const option = preference(names[issuer], bank.enabled, checked => {
      if (checked) {
        const input = option.querySelector("input");
        if (input) input.checked = false;
        const menu = host.closest("details");
        if (menu) menu.open = false;
        enable(issuer);
      } else void renderDiscoverySettings(enable, { issuer });
    });
    host.append(option);
    if (bank.enabled && bank.available && bank.checkedAt) {
      const line = document.createElement("div");
      line.className = "discovered-count";
      const date = new Date(bank.checkedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
      line.textContent = bank.available + " available on " + date;
      document.querySelector("#" + issuer + "OffersCard .provider-info")?.append(line);
    }
  }
  host.append(preference("Remind me about new nextcard picks", !settings.muted, checked => {
    void renderDiscoverySettings(enable, { muted: !checked });
  }));
}

export function discoveryInvitation(issuer: string, fromSettings: boolean) {
  const bank = current?.banks.find(entry => entry.issuer === issuer);
  if (!current || !bank?.supported || bank.enabled || bank.asked && !fromSettings) return;
  return { profile: current.profile, name: names[bank.issuer] };
}
