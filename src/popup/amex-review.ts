import { isOfferResultFresh, type OfferOperationCard, type OfferOperationState } from "../lib/offer-operation";
import { assignSmartOffers, describeEarn, groupSmartOffers, selectionByCard, type Assignment } from "../lib/smart-offers";
import type { OfferReview } from "./offer-review";

export interface ConfirmedOffers {
  issuer: "chase" | "amex" | "citi";
  runId: string;
  keys: string[];
  ids: Record<string, string[]>;
  total: number;
  smartReviewId?: string;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, style = "", text = "") {
  const node = document.createElement(tag);
  node.className = style;
  node.textContent = text;
  return node;
}

function button(style: string, text: string, click: () => void) {
  const action = element("button", style, text);
  action.type = "button";
  action.onclick = click;
  return action;
}

function offerCount(n: number) {
  return n + (n === 1 ? " offer" : " offers");
}

function cardLabel(card: OfferOperationCard) {
  return card.name + (card.lastDigits ? " ••" + card.lastDigits : "");
}

interface View {
  state: OfferOperationState;
  fresh: boolean;
  remaining: number | null | undefined;
  update: () => void;
  submit: (request: ConfirmedOffers) => void;
}

export class AmexReview {
  private key = "";
  private smart = false;
  private choices = new Map<string, string | null>();
  private confirmedCredits = new Set<string>();
  private detail?: string;
  private guided = false;
  private scroll = 0;
  private fingerprint = "";
  private confirm?: HTMLDialogElement;

  constructor(private readonly oneCard: OfferReview) {}

  clear() {
    this.key = "";
    this.smart = false;
    this.detail = undefined;
    this.guided = false;
    this.scroll = 0;
    this.fingerprint = "";
    this.choices.clear();
    this.confirmedCredits.clear();
    const method = document.getElementById("amexMethodDialog");
    if (method instanceof HTMLDialogElement && method.open) method.close();
    if (this.confirm?.open) this.confirm.close();
    document.getElementById("amexOffersReady")?.classList.remove("smart-active", "smart-detail");
    document.getElementById("amexMethodButton")?.setAttribute("hidden", "");
    document.getElementById("amexSmartReview")?.replaceChildren();
  }

  toggle(key: string, id: string, checked: boolean) {
    if (key !== this.key) return;
    this.oneCard.setSharedSelection(key, id, checked);
    if (!checked) this.choices.set(id, null);
    else if (this.choices.get(id) === null) this.choices.delete(id);
  }

  render(view: View) {
    const { state, update } = view;
    const panel = document.getElementById("amexOffersReady");
    const host = document.getElementById("amexSmartReview");
    const method = document.getElementById("amexMethodButton");
    const value = document.getElementById("amexMethodValue");
    const hint = document.getElementById("amexMethodHint");
    const dialog = document.getElementById("amexMethodDialog");
    const one = document.getElementById("amexMethodOne");
    const smart = document.getElementById("amexMethodSmart");
    const note = document.getElementById("amexMethodNote");
    const close = document.getElementById("amexMethodClose");
    if (!panel || !host || !method || !value || !hint || !(dialog instanceof HTMLDialogElement)
      || !(one instanceof HTMLButtonElement) || !(smart instanceof HTMLButtonElement) || !close || !note) return;
    const key = state.reviewId ?? state.runId;
    if (this.key !== key) {
      this.clear();
      this.key = key;
    }
    const groups = groupSmartOffers(state.cards);
    const supported = Boolean(state.reviewId);
    method.hidden = state.cards.length < 2 || groups?.length === 0;
    smart.disabled = !groups?.length;
    if (method.hidden || smart.disabled) this.smart = false;
    panel.classList.toggle("smart-active", this.smart);
    panel.classList.toggle("smart-detail", this.smart && Boolean(this.detail));
    host.hidden = !this.smart;
    const label = this.smart ? "Smart" : "One card";
    if (value.firstChild?.textContent !== label) {
      value.textContent = label;
    }
    hint.hidden = this.smart;
    one.setAttribute("aria-pressed", String(!this.smart));
    smart.setAttribute("aria-pressed", String(this.smart));
    note.textContent = smart.disabled ? "Refresh to load all cards before using Smart."
      : supported ? "Nothing activates until you confirm." : "Smart is available for planning. Use One card to activate.";
    method.onclick = () => {
      dialog.showModal();
      (this.smart ? smart : one).focus();
    };
    const choose = (useSmart: boolean) => {
      dialog.close();
      this.smart = useSmart;
      this.detail = undefined;
      this.fingerprint = "";
      update();
      method.focus({ preventScroll: true });
    };
    close.onclick = () => dialog.close();
    one.onclick = () => choose(false);
    smart.onclick = () => choose(true);
    dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
    if (!this.smart || !groups) return;

    for (const group of groups) {
      group.eligible = group.eligible.map(entry => {
        const { card, offer } = entry;
        const credit = offer.evidence?.credit;
        if (!credit || !this.confirmedCredits.has(JSON.stringify([group.id, card.key, credit]))) return entry;
        return { card, offer: { ...offer, evidence: { ...offer.evidence, credit: {
          ...credit, stackable: true, enrollmentSatisfied: true,
        } } } };
      });
    }
    const rows = assignSmartOffers(groups, this.choices, Date.now());
    const fingerprint = JSON.stringify([this.detail, this.guided, view.fresh, view.remaining,
      state.cards.map(card => [card.key, card.name, card.lastDigits, card.offers]),
      rows.map(row => [row.id, row.choice, row.suggested, row.reason])]);
    if (fingerprint === this.fingerprint && host.childElementCount) return;
    this.fingerprint = fingerprint;
    if (this.confirm?.open) this.confirm.close();
    const list = host.querySelector(".smart-rows");
    if (list) this.scroll = list.scrollTop;
    const focused = document.activeElement instanceof HTMLElement && host.contains(document.activeElement)
      ? document.activeElement.dataset.focus : undefined;
    host.replaceChildren();
    const detail = rows.find(row => row.id === this.detail);
    if (detail) this.renderDetails(host, rows, detail, view);
    else this.renderList(host, rows, view, supported);
    if (focused) Array.from(host.querySelectorAll<HTMLElement>("[data-focus]"))
      .find(node => node.dataset.focus === focused)?.focus({ preventScroll: true });
  }

  private renderList(host: HTMLElement, rows: Assignment[], view: View, supported: boolean) {
    const heading = element("header", "smart-heading");
    heading.append(element("h2", "", offerCount(rows.length) + " across " + view.state.cards.length + " cards"),
      element("p", "", supported ? "Each offer appears once. Change cards or skip any offer."
        : "Plan one card per offer. Use One card to activate."));
    const list = element("div", "smart-rows");
    const open = (id: string, guided = false) => {
      this.guided = guided;
      this.detail = id;
      view.update();
      host.querySelector<HTMLElement>("h2")?.focus();
    };
    for (const pick of [true, false]) {
      const section = rows.filter(row => row.pick === pick);
      if (!section.length) continue;
      const group = element("h3", pick ? "offer-group featured" : "offer-group", pick ? "nextcard picks" : "More offers");
      group.append(" ", element("span", "", String(section.length)));
      list.append(group);
      for (const row of section) {
        const selected = row.eligible.find(entry => entry.card.key === row.choice);
        const offer = (selected ?? row.eligible[0]).offer;
        const item = element("div", "smart-row");
        const copy = element("div", "smart-offer");
        copy.append(element("strong", "", offer.name));
        if (offer.value) copy.append(element("span", "", offer.value));
        const label = selected ? cardLabel(selected.card) : row.choice === null ? "Skipped" : "Choose";
        const action = button("smart-card", label, () => open(row.id));
        action.dataset.focus = row.id;
        action.setAttribute("aria-label", offer.name + ", " + label + ". Review card or skip");
        action.classList.toggle("needed", row.choice === undefined);
        item.append(copy, action);
        if (row.eligible.length > 1 && row.choice !== null) {
          const checkCredit = row.eligible.some(({ offer }) => {
            const credit = offer.evidence?.credit;
            return credit && !credit.stackable && !credit.enrollmentSatisfied && credit.validUntil > Date.now();
          });
          const reason = selected && row.choice !== row.suggested ? "Your choice" : row.reason;
          item.append(element("p", "smart-reason", checkCredit ? "Check a possible statement credit" : reason));
        }
        list.append(item);
      }
    }
    const footer = element("div", "offer-enrollment-actions smart-actions");
    const summary = element("div", "smart-summary");
    summary.setAttribute("aria-live", "polite");
    const pending = rows.filter(row => row.choice === undefined);
    const total = rows.filter(row => row.choice).length;
    summary.append(element("strong", "", total + " of " + rows.length + " selected"));
    if (pending.length) summary.append(button("tool-link-btn", pending.length + " to choose", () => open(pending[0].id)));
    else summary.append(element("span", "", total === rows.length ? "All assigned" : (rows.length - total) + " skipped"));
    const exceeds = view.remaining != null && total > view.remaining;
    const review = button("sync-btn", "Review " + offerCount(total), () => this.review(rows, view, supported));
    review.dataset.focus = "review";
    review.disabled = !view.fresh || total === 0 || (supported && (view.remaining === undefined || exceeds));
    footer.append(summary);
    if (!view.fresh) footer.append(element("p", "", "Refresh to review current offers."));
    else if (supported && exceeds) footer.append(element("p", "", "You have " + view.remaining + " activations left this month. Skip some offers to continue."));
    footer.append(review, button("tool-link-btn", "Review one by one", () => open(rows[0].id, true)));
    host.append(heading, list, footer);
    list.scrollTop = this.scroll;
  }

  private renderDetails(host: HTMLElement, rows: Assignment[], row: Assignment, view: View) {
    const index = rows.indexOf(row);
    const show = (next?: Assignment) => {
      this.detail = next?.id;
      view.update();
      if (next) host.querySelector<HTMLElement>("h2")?.focus();
      else Array.from(host.querySelectorAll<HTMLElement>(".smart-card"))
        .find(node => node.dataset.focus === row.id)?.focus({ preventScroll: true });
    };
    const select = (choice: string | null) => {
      this.choices.set(row.id, choice);
      this.oneCard.setSharedSelection(this.key, row.id, choice !== null);
      show(this.guided ? rows[index + 1] : undefined);
    };
    const top = element("div", "smart-summary");
    top.append(button("tool-link-btn", "‹ All offers", () => show()),
      element("strong", "", this.guided ? (index + 1) + " of " + rows.length : "Change card"));
    const content = element("div", "smart-detail-body");
    const offer = row.eligible.find(entry => entry.card.key === row.choice)?.offer ?? row.eligible[0].offer;
    if (row.pick) content.append(element("h3", "offer-group featured", "nextcard pick"));
    const heading = element("h2", "", offer.name);
    heading.tabIndex = -1;
    content.append(heading);
    if (offer.value) content.append(element("strong", "smart-deal", offer.value));
    if (offer.details) content.append(element("p", "", offer.details));
    if (offer.terms) {
      const terms = element("details");
      terms.append(element("summary", "", "Offer terms"), element("p", "", offer.terms));
      content.append(terms);
    }
    if (!offer.terms && !offer.details) content.append(element("p", "", "Check the full terms on Amex before activating."));
    content.append(element("h3", "smart-choose", "Choose a card"));
    const entries = [...row.eligible].sort((a, b) => Number(b.card.key === row.suggested) - Number(a.card.key === row.suggested));
    for (const { card, offer: candidate } of entries) {
      const option = button("method-option", "", () => select(card.key));
      option.setAttribute("aria-pressed", String(row.choice === card.key));
      option.dataset.focus = card.key;
      option.append(element("strong", "", cardLabel(card)));
      if (row.suggested === card.key) {
        option.append(element("span", "smart-suggested", "Suggested"), element("span", "", row.reason));
      } else if (candidate.evidence?.earn && candidate.evidence.earn.validUntil > Date.now()) {
        option.append(element("span", "", describeEarn(candidate.evidence.earn)));
      }
      content.append(option);
      const credit = candidate.evidence?.credit;
      if (credit && !credit.stackable && !credit.enrollmentSatisfied && credit.validUntil > Date.now()) {
        const amount = (credit.remainingCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
        const check = element("details", "smart-credit");
        check.append(element("summary", "", credit.name + " · " + amount + " left in your tracker"),
          element("p", "", "Confirm you’re enrolled, the balance is current, and this purchase qualifies for both the credit and the offer."),
          button("tool-link-btn", "Confirm and compare again", () => {
            if (credit.validUntil <= Date.now()) return view.update();
            this.confirmedCredits.add(JSON.stringify([row.id, card.key, credit]));
            this.fingerprint = "";
            view.update();
          }));
        content.append(check);
      }
    }
    if (!row.suggested) content.append(element("p", "", row.reason));
    content.append(button("tool-link-btn smart-skip", "Skip this offer", () => select(null)));
    if (this.guided && index) content.append(button("tool-link-btn", "Previous offer", () => show(rows[index - 1])));
    host.append(top, content);
  }

  private review(rows: Assignment[], view: View, supported: boolean) {
    const dialog = element("dialog", "smart-confirm");
    this.confirm = dialog;
    const selected = rows.filter(row => row.choice);
    const count = offerCount(selected.length);
    const ids = selectionByCard(rows);
    const title = element("h2", "", supported ? "Activate " + count + "?" : "Your plan for " + count);
    title.id = "smartConfirmationTitle";
    dialog.setAttribute("aria-labelledby", title.id);
    const list = element("div", "smart-confirm-list");
    list.tabIndex = 0;
    list.setAttribute("aria-label", "Selected offers by card");
    for (const card of view.state.cards) {
      const offers = selected.filter(row => row.choice === card.key);
      if (!offers.length) continue;
      const label = element("div", "smart-summary");
      label.append(element("strong", "", cardLabel(card)), element("strong", "", offerCount(offers.length)));
      list.append(label, element("p", "", offers.map(row => row.eligible[0].offer.name).join(", ")));
    }
    const remaining = rows.length - selected.length;
    if (remaining) list.append(element("p", "", offerCount(remaining) + " left out of this plan."));
    const note = element("p", "", supported ? "Once activated, an Amex offer can’t be moved to another card."
      : "Smart activation isn’t available for this account yet. Use One card to activate offers.");
    const submit = button("sync-btn", supported ? "Activate " + count : "Go to One card", () => {
      if (!supported) {
        dialog.close();
        this.smart = false;
        view.update();
        document.getElementById("amexMethodButton")?.focus();
        return;
      }
      const { runId, reviewId } = view.state;
      if (!reviewId || this.key !== reviewId || !isOfferResultFresh(view.state)
        || selected.some(row => row.validUntil !== undefined && row.validUntil <= Date.now())) {
        note.textContent = "These recommendations expired. Refresh and review your selections again.";
        submit.disabled = true;
        return;
      }
      submit.disabled = true;
      dialog.close();
      view.submit({ issuer: "amex", runId, keys: Object.keys(ids), ids, total: selected.length, smartReviewId: reviewId });
    });
    dialog.append(title, list, note, submit, button("tool-link-btn", "Edit choices", () => dialog.close()));
    dialog.onclose = () => {
      if (this.confirm === dialog) this.confirm = undefined;
      dialog.remove();
    };
    document.body.append(dialog);
    dialog.showModal();
    if (list.scrollHeight > list.clientHeight) list.focus();
    else { title.tabIndex = -1; title.focus(); }
  }
}
