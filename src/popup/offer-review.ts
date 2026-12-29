import type { OfferOperationCard } from "../lib/offer-operation";

// A bank can report a count before it supplies the individual offer IDs.
// Missing rows are neither an empty card nor offers the member deselected.
export function reviewableOfferCount(card: OfferOperationCard) {
  if (card.availableCount === 0) return 0;
  if (card.availableCount == null || !card.offers?.length) return null;
  return card.offers.length;
}

/** Per-card choices survive polling, switching cards and late issuer terms. */
export class OfferReview {
  private choices = new Map<string, Set<string>>();
  private rendered = new WeakMap<HTMLElement, { key: string; fingerprint: string; onChange: () => void }>();

  selected(runId: string, card: OfferOperationCard): string[] {
    const choices = this.choices.get(`${runId}:${card.key}`);
    return (card.offers ?? []).filter(({ id }) => !choices || choices.has(id)).map(({ id }) => id);
  }

  clear() {
    this.choices.clear();
    this.rendered = new WeakMap();
  }

  render(host: HTMLElement, runId: string, card: OfferOperationCard, onChange: () => void) {
    const key = `${runId}:${card.key}`;
    const fingerprint = JSON.stringify(card.offers);
    const last = this.rendered.get(host);
    const sameCard = last?.key === key;
    if (sameCard && last.fingerprint === fingerprint && host.childElementCount) {
      // The callback closes over the newest quota and operation snapshot.
      last.onChange = onChange;
      return;
    }
    const state = { key, fingerprint, onChange };
    this.rendered.set(host, state);
    const oldList = host.querySelector(".offer-review-list");
    const scroll = sameCard ? oldList?.scrollTop ?? 0 : 0;
    const oldSearch = host.querySelector<HTMLInputElement>(".offer-search");
    const query = sameCard && (card.offers?.length ?? 0) > 5 ? oldSearch?.value ?? "" : "";
    const focus = sameCard && host.contains(document.activeElement) ? document.activeElement : null;
    const focusedTerms = focus instanceof HTMLElement && focus.matches("summary")
      ? focus.closest(".offer-review-row")?.querySelector("input")?.value : null;
    const expanded = new Set(sameCard ? Array.from(host.querySelectorAll(".offer-review-row:has(details[open]) input"), input =>
      input instanceof HTMLInputElement ? input.value : "") : []);
    host.replaceChildren();
    const offers = card.offers;
    if (!offers?.length) return;

    let selected = this.choices.get(key);
    if (!selected) {
      selected = new Set(offers.map(({ id }) => id));
      this.choices.set(key, selected);
    }
    const chosen = selected;
    const controls = document.createElement("div");
    controls.className = "offer-review-controls";
    const selectionCount = document.createElement("strong");
    selectionCount.className = "offer-review-selection-count";
    selectionCount.setAttribute("aria-live", "polite");
    const selectAll = document.createElement("button");
    selectAll.type = "button";
    selectAll.className = "tool-link-btn";
    controls.append(selectionCount, selectAll);
    const list = document.createElement("div");
    list.className = "offer-review-list";
    const items = offers.map((offer) => {
      const row = document.createElement("div");
      row.className = "offer-review-row";
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.name = "offer";
      input.value = offer.id;
      input.checked = chosen.has(offer.id);
      const copy = document.createElement("span");
      const merchant = document.createElement("strong");
      merchant.textContent = offer.name;
      copy.append(merchant);
      if (offer.value && offer.value !== offer.name) {
        const value = document.createElement("span");
        value.textContent = offer.value;
        copy.append(value);
      }
      label.append(input, copy);
      const details = document.createElement("details");
      details.open = expanded.has(offer.id);
      const summary = document.createElement("summary");
      summary.textContent = "Terms";
      summary.setAttribute("aria-label", "Terms and details for " + offer.name);
      const text = document.createElement("p");
      text.textContent = [offer.details, offer.terms].filter(Boolean).join("\n\n") ||
        "Review the full terms on your issuer’s offer page before activating.";
      details.append(summary, text);
      row.append(label, details);
      list.append(row);
      return { input, row, summary, searchText: [offer.name, offer.value].join(" ").toLowerCase() };
    });
    const search = document.createElement("input");
    search.type = "search";
    search.className = "offer-search";
    search.name = "offer-search";
    search.placeholder = "Search offers";
    search.setAttribute("aria-label", "Search offers by merchant or reward");
    search.value = query;
    const empty = document.createElement("div");
    empty.className = "offer-search-empty";
    empty.textContent = "No matches. Try a different merchant or reward.";
    empty.setAttribute("role", "status");
    list.append(empty);
    const updateCount = () => {
      const count = items.filter(({ input }) => input.checked).length;
      selectionCount.textContent = count === offers.length && !search.value.trim()
        ? "All selected"
        : `${count} of ${offers.length} selected`;
      const visible = items.filter(({ row }) => !row.hidden);
      const all = visible.every(({ input }) => input.checked);
      selectAll.hidden = !visible.length;
      selectAll.textContent = visible.length === items.length
        ? all ? "Clear selection" : "Select all"
        : all ? "Clear matches" : "Select matches";
      empty.hidden = visible.length > 0;
    };
    function filter() {
      const term = search.value.trim().toLowerCase();
      for (const item of items) item.row.hidden = !item.searchText.includes(term);
      updateCount();
    }
    search.oninput = () => { filter(); list.scrollTop = 0; };
    for (const { input } of items) {
      input.onchange = () => {
        if (input.checked) chosen.add(input.value);
        else chosen.delete(input.value);
        updateCount();
        state.onChange();
      };
    }
    selectAll.onclick = () => {
      const visible = items.filter(({ row }) => !row.hidden);
      const check = visible.some(({ input }) => !input.checked);
      for (const { input } of visible) {
        input.checked = check;
        if (check) chosen.add(input.value);
        else chosen.delete(input.value);
      }
      updateCount();
      state.onChange();
    };
    if (offers.length > 5) host.append(search);
    host.append(controls, list);
    filter();
    if (focus === oldSearch && oldSearch) search.focus({ preventScroll: true });
    else if (focus instanceof HTMLInputElement) items.find(({ input }) => input.value === focus.value)?.input.focus({ preventScroll: true });
    else if (focus instanceof HTMLButtonElement) selectAll.focus({ preventScroll: true });
    else if (focusedTerms) items.find(({ input }) => input.value === focusedTerms)?.summary.focus({ preventScroll: true });
    list.scrollTop = scroll;
  }
}
