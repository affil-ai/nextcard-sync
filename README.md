<img width="1920" height="926" alt="Screenshot 2026-04-16 at 6 19 57 PM" src="https://github.com/user-attachments/assets/c4104cfe-e222-440e-b93f-ce2b63675a88" />


# nextcard sync

## Release build

Run `pnpm typecheck`, `pnpm test`, `pnpm build`, then `pnpm verify:artifact`.
Package the contents of `dist` as `nextcard-sync-1.0.1.zip`, with `manifest.json` at the ZIP root.
Load `dist` or the extracted release ZIP in Chrome and check that the version is **1.0.1**.
Do not upload the source directory or `dist-dev` to the Chrome Web Store.
A GitHub release does not publish a Chrome Web Store release.

nextcard sync helps you find and add eligible card offers, get reminders while you shop, and connect loyalty accounts to your [nextcard](https://nextcard.com) wallet.

## Card offers

Check supported Chase, American Express, and Citi cards for eligible offers, review the card-specific results, and explicitly choose which offers to add. Capital One shopping offers can be found and saved for tracking. The extension never collects bank credentials or stores issuer passwords or verification codes.

Where supported, you can opt in to automatic offer discovery for a verified issuer login and nextcard profile. After sign-in, the extension runs a read-only check that saves available and already activated offers to nextcard and can show occasional reminders for new nextcard picks. Offers are activated only after you review and confirm them. You can mute reminders independently, or turn automatic checks off in settings to cancel pending automatic saves and reminders while keeping manual checks available. A change to the set of cards requires a new manual check and opt-in.

For American Express offer review, **One card** is the default. **Smart** suggests eligible cards using verified evidence or asks you to choose, and supports reviewing by card, changing cards, skipping, and stepping through offers one by one before confirmation. Smart rechecks each selection before submitting it and stops if Amex cannot confirm the result.

## Supported providers

**Hotels** — Marriott Bonvoy, World of Hyatt, Hilton Honors, IHG One Rewards

**Airlines** — American Airlines AAdvantage, Delta SkyMiles, United MileagePlus, Southwest Rapid Rewards, Alaska Atmos, Frontier Miles

**Credit cards** — Chase, American Express, Capital One, Citi, Discover, Bilt Rewards

## What it syncs

- Points and miles balances
- Elite status and tier progress
- Credit card benefit usage (dining credits, airline credits, etc.)
- Member name and number

## How it works

1. Sign in to nextcard from the extension
2. Tap "Sync" on any provider
3. Log in to your account when the tab opens
4. Your data appears in the extension and syncs to your nextcard wallet

## Privacy & security

- We never collect, see, or store your bank or provider login credentials
- Local one-way identifiers handle offer deduplication and verified login-to-profile binding
- Data is read from the page only after you sign in
- All data is transmitted securely to your nextcard account
- Syncs and manual checks run when you start them, and opt-in sign-in offer discovery runs read-only where supported for a verified login and profile
- Offers are added only after you confirm them, and you can turn discovery off or mute occasional reminders independently in settings

## Tools

The extension also includes offer discovery and offer enrollment tools for supported credit card providers. You can check for available and already activated offers manually or through opt-in read-only sign-in discovery where supported, review results, and add only the offers you confirm.

## Install

Download the latest `.zip` from [Releases](https://github.com/affil-ai/nextcard-sync/releases), unzip it, then load it in Chrome via `chrome://extensions` → enable "Developer mode" → "Load unpacked" → select the unzipped folder.

## Development

```
pnpm install
pnpm dev        # watch mode (builds to dist-dev/)
pnpm build      # production build (builds to dist/)
```

## Development details

Each provider has a content script that runs on the provider's website. When you start a sync, the extension opens the provider's site, waits for you to log in, then reads your account data from the page. No credentials are ever accessed or stored — the extension only reads data that's already visible after you sign in.

Scraped data is validated against Zod schemas and pushed to the nextcard API.

## License

MIT
