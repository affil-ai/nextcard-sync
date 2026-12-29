import type { OfferIssuer, OfferOperationCard } from "../lib/offer-operation";
import { reviewableOfferCount, type OfferReview } from "./offer-review";

// Keep one review per check. Status polls may deliver late terms or counts,
// but must not choose a card, close the list, or reset its scroll position.
const pickers = new WeakMap<HTMLElement, { runId: string; fingerprint: string }>();

function isAdditional(issuer: OfferIssuer | "example", card: OfferOperationCard) {
  return issuer === "amex" && /^additional (?:business )?expense card\b/i.test(card.name);
}

export function renderOfferCardLabel(element: HTMLElement, card: OfferOperationCard) {
  element.textContent = card.name;
  if (!card.lastDigits) return;
  const suffix = document.createElement("span");
  suffix.className = "card-suffix";
  suffix.textContent = `•••• ${card.lastDigits}`;
  element.append(" ", suffix);
}

export function renderOfferPicker(
  issuer: OfferIssuer | "example",
  select: HTMLSelectElement,
  cards: OfferOperationCard[],
  runId: string,
  review?: OfferReview,
) {
  const wrap = select.parentElement;
  if (!wrap) return;
  const id = `${issuer}OfferCardChoices`;
  const previous = document.getElementById(id);
  const old = previous && pickers.get(previous);
  const fingerprint = JSON.stringify(cards.map(({ key, name, lastDigits, availableCount, offers }) =>
    [key, name, lastDigits, availableCount, offers?.length]));
  if (old?.runId === runId && old.fingerprint === fingerprint) return;

  const primary = cards.filter((card) => !isAdditional(issuer, card));
  const additional = cards.filter((card) => isAdditional(issuer, card));
  const current = old?.runId === runId ? cards.find((card) => card.key === select.value) : null;
  // Keep the original select as the source for the confirmation dialog. An
  // empty value means the member is looking at counts, not reviewing offers.
  select.replaceChildren(...cards.map((card) => new Option(
    card.lastDigits ? `${card.name} •••• ${card.lastDigits}` : card.name, card.key,
  )));
  wrap.style.display = "none";

  const picker = document.createElement("div");
  picker.className = "offer-picker";
  picker.id = id;
  pickers.set(picker, { runId, fingerprint });
  const list = document.createElement("div");
  list.className = "offer-card-choices";
  const heading = document.createElement("h3");
  heading.textContent = cards.length ? "Choose a card" : "No eligible cards found";
  const selected = document.createElement("div");
  selected.className = "offer-selected-card";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "tool-link-btn";
  back.textContent = "All cards";
  const label = document.createElement("strong");
  selected.append(back, label);

  const choices = new Map<string, { button: HTMLButtonElement; count: HTMLElement }>();
  function display(card: OfferOperationCard | null) {
    select.value = card?.key ?? "";
    const inReview = Boolean(card) && issuer !== "example";
    list.hidden = heading.hidden = inReview;
    selected.hidden = !inReview;
    if (card) renderOfferCardLabel(label, card);
    for (const item of cards) {
      const choice = choices.get(item.key);
      if (!choice) continue;
      choice.button.setAttribute("aria-pressed", String(card?.key === item.key));
      if (inReview) continue;
      const available = reviewableOfferCount(item);
      const chosen = review?.selected(runId, item).length;
      choice.count.textContent = available == null ? "Unavailable"
        : chosen != null && chosen < available ? `${chosen} of ${available} selected`
        : item.availableCount != null && available < item.availableCount ? `${available} of ${item.availableCount} loaded`
        : `${available} ${available === 1 ? "offer" : "offers"}`;
    }
  }
  function choice(card: OfferOperationCard) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "offer-card-choice";
    const name = document.createElement("span");
    renderOfferCardLabel(name, card);
    const count = document.createElement("strong");
    button.append(name, count);
    choices.set(card.key, { button, count });
    button.onclick = () => {
      display(card);
      select.dispatchEvent(new Event("change", { bubbles: true }));
      if (!selected.hidden) back.focus({ preventScroll: true });
    };
    return button;
  }
  list.append(...primary.map(choice));
  if (additional.length) {
    const group = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `Additional expense cards (${additional.length})`;
    group.open = !primary.length || Boolean(current && isAdditional(issuer, current));
    group.append(summary, ...additional.map(choice));
    list.append(group);
  }
  back.onclick = () => {
    const choice = choices.get(select.value);
    display(null);
    select.dispatchEvent(new Event("change", { bubbles: true }));
    choice?.button.focus();
  };
  picker.append(heading, list, selected);
  display(current ?? (issuer === "example" ? primary[0] : null));
  if (previous) previous.replaceWith(picker);
  else wrap.before(picker);
}
