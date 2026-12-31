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
  private sharedChanges = new Map<string, Map<string, boolean>>();
  private choices = new Map<string, Set<string>>();
  private rendered = new WeakMap<HTMLElement, { key: string; fingerprint: string; onChange: () => void; onToggle?: (id: string, checked: boolean) => void }>();

  selected(runId: string, card: OfferOperationCard): string[] {
    const choices = this.choices.get(`${runId}:${card.key}`);
    const updates = this.sharedChanges.get(runId);
    return (card.offers ?? []).filter(({ id }) => updates?.get(id) ?? (!choices || choices.has(id))).map(({ id }) => id);
  }

  // An explicit skip of an Amex offer follows that exact ID across cards.
  setSharedSelection(runId: string, id: string, checked: boolean) {
    const changes = this.sharedChanges.get(runId) ?? new Map<string, boolean>();
    changes.set(id, checked);
    this.sharedChanges.set(runId, changes);
  }

  clear() {
    this.choices.clear();
    this.sharedChanges.clear();
    this.rendered = new WeakMap();
  }

  render(host: HTMLElement, runId: string, card: OfferOperationCard, onChange: () => void, onToggle?: (id: string, checked: boolean) => void) {
    const key = `${runId}:${card.key}`;
    const fingerprint = JSON.stringify([card.offers, this.selected(runId, card)]);
    const last = this.rendered.get(host);
    const sameCard = last?.key === key;
    if (sameCard && last.fingerprint === fingerprint && host.childElementCount) {
      // The callback closes over the newest quota and operation snapshot.
      last.onChange = onChange;
      last.onToggle = onToggle;
      return;
    }
    const state = { key, fingerprint, onChange, onToggle };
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

    const chosen = new Set(this.selected(runId, card));
    this.choices.set(key, chosen);
    const selectionChanged = () => {
      state.fingerprint = JSON.stringify([card.offers, this.selected(runId, card)]);
      updateCount();
      state.onChange();
    };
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
    const headings = new Map<boolean, HTMLElement>();
    const featured = offers.some(offer => offer.evidence?.isNextcardPick);
    const ordered = featured ? [...offers].sort((a, b) =>
      Number(Boolean(b.evidence?.isNextcardPick)) - Number(Boolean(a.evidence?.isNextcardPick))) : offers;
    const items = ordered.map((offer) => {
      const pick = Boolean(offer.evidence?.isNextcardPick);
      if (featured && !headings.has(pick)) {
        const heading = document.createElement("h3");
        heading.className = pick ? "offer-group featured" : "offer-group";
        headings.set(pick, heading);
        list.append(heading);
      }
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
      return { input, row, pick, summary, searchText: [offer.name, offer.value].join(" ").toLowerCase() };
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
      for (const [pick, heading] of headings) {
        const size = visible.filter(item => item.pick === pick).length;
        heading.hidden = !size;
        heading.textContent = pick ? "nextcard picks" : "More offers";
        const count = document.createElement("span");
        count.textContent = String(size);
        heading.append(" ", count);
      }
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
        state.onToggle?.(input.value, input.checked);
        selectionChanged();
      };
    }
    selectAll.onclick = () => {
      const visible = items.filter(({ row }) => !row.hidden);
      const check = visible.some(({ input }) => !input.checked);
      for (const { input } of visible) {
        input.checked = check;
        if (check) chosen.add(input.value);
        else chosen.delete(input.value);
        state.onToggle?.(input.value, check);
      }
      selectionChanged();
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
