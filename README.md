# Kodi

Rent collected by M-Pesa prompt, matched to the right unit and month, with arrears ageing and plain tenant statements, so a landlord or agent always knows who has paid.

**[Live demo](https://victor-wambua.github.io/kodi/)** | **[Source](https://github.com/Victor-Wambua/kodi)** | **[Case study](docs/CASE-STUDY.md)** | [Decisions](docs/DECISIONS.md) | [Threat model](docs/THREATS.md) | [Acceptance evidence](docs/ACCEPTANCE.md)

<p>
  <img src="docs/screenshots/390-light-overview.png" alt="Kodi overview on a phone, light theme: billed, collected and overdue, then the arrears ageing bar" width="220">
  <img src="docs/screenshots/390-dark-collect.png" alt="Kodi collection list on a phone, dark theme" width="220">
  <img src="docs/screenshots/390-light-tenant-pay.png" alt="A tenant paying KES 8,000 of KES 15,000 by M-Pesa prompt, on a phone" width="220">
</p>
<p>
  <img src="docs/screenshots/1440-light-overview.png" alt="Kodi overview on a desktop with the sidebar navigation" width="700">
</p>

Every name, number and amount in the demo is invented, and no real money moves. This is a portfolio project, not
production software.

## What it is, and who it is for

A landlord or small agent with 5 to 200 units who tracks rent in WhatsApp, a notebook and statements, and cannot
say which month a KES 8,000 payment was for. Kodi bills the month, applies each payment to the oldest charge,
takes payment by M-Pesa prompt, imports a paybill statement, and shows who is how late. The product definition,
users, non-goals and assumptions are in [docs/PRODUCT.md](docs/PRODUCT.md). Roles: **owner**, **agent**,
**caretaker** (their own property), **tenant** (their own account).

Nine flows: set up; monthly run (pro-rata for a part month); tenant pays by prompt; statement import with an
exceptions queue; arrears ageing and reminder drafts; deposits as a liability; late fees as a confirmed step;
owner statement with a month close; lease events. It will not automate evictions, give legal advice, send SMS,
hold real money or store a real tenant's data.

## How it works

The server code (Hono routes, services, SQL) is the code a real deployment would run. In the demo it runs in the
visitor's browser against SQLite compiled to WebAssembly, so the demo needs no hosting and shares nothing between
visitors. The page's own `fetch('/api/...')` is answered by the app in the page; the database file is kept in
IndexedDB. The only network calls are to the M-Pesa gateways, and only if the visitor chooses one when paying.

```
  browser tab
  ┌──────────────────────────────────────────────────────────────────────────┐
  │  web/  (TypeScript, no framework)        server/  (Hono, the same code     │
  │  screens, forms, tables, router    ───►  a Node deployment would run)      │
  │          fetch('/api/*')                    │ roles, CSRF, validation,     │
  │                                             │ idempotency, audit           │
  │                                             ▼                              │
  │   shared/  pure rules: money, time,    domain/  ledger, billing, imports,  │
  │   allocation, ageing, late fees,       late fees, deposits, reports,       │
  │   matching, statement parser           pay requests                        │
  │                                             │                              │
  │                                             ▼                              │
  │                          SQLite (sql.js, WebAssembly) ── IndexedDB         │
  └───────────────────────────────────┬──────────────────────────────────────┘
                                      │ HTTPS, only if the visitor picks one
                                      ▼
                  M-Pesa gateway (mock Daraja) or Safaricom sandbox
```

**The main flow, paying by prompt.** The tenant picks an amount and a number. The server writes a request row
with its idempotency key, then calls the gateway. The page polls the server, which asks the gateway. While the
gateway says `pending` the page says "Confirming", never "Paid". Only when the gateway says `succeeded`, with
the amount and reference we asked for, is a payment recorded (once, by gateway payment id and M-Pesa
receipt), journalled, and allocated to the oldest charge. Anything unclear (`needs_review`, a late success, a
mismatch) waits in an exceptions queue for a person and is never applied automatically.

**What is real and what is simulated.** Real: the server code, the double-entry journal, idempotency, the
allocation rules, the gateway client and its contract tests. Simulated: the Daraja side in the default
simulator and in the mock gateway; the data; the tenants. The Safaricom sandbox option sends a real prompt to
the number the visitor enters (a flat KES 1 test charge, behind a gate that is never remembered). Two KES 1
sandbox payments have been completed with a PIN, a small sample; whether approving a sandbox prompt debits a
real wallet has not been checked. A real shop needs its own till or paybill through Daraja Go Live.

## Run it locally

```bash
git clone https://github.com/Victor-Wambua/kodi.git
cd kodi
npm ci
npm run dev        # http://localhost:5173
npm run build      # production build in dist/
npm run preview    # serve dist/ at http://localhost:4173
```

Node 22.13 or newer. The demo PIN is shown on the sign-in page.

## Tests

```bash
npm run check             # prettier, eslint, tsc, then the unit and integration tests
npm test                  # 196 tests on Node's SQLite (node:test, fast-check property tests)
npm run test:sqljs        # the same 196 on the browser's SQLite build
npm run test:coverage     # line, branch and function coverage of shared/ and server/
npm run test:e2e          # Playwright: flows (3 engines), layout at 9 widths, axe on every view
npm run screenshots       # regenerate docs/screenshots (131 PNGs)
npm run measure           # bundle sizes and throttled load timing
```

What the suites cover: money invariants as property tests (allocations sum to what was paid and never exceed a
charge, credit and debt never coexist, the books balance after random activity); the schema's append-only
triggers; pro-rata, ageing and late-fee rules; statement parsing and exact-only matching; the payment
lifecycle with a simulated gateway (failure, timeout, late success, mismatch, duplicate, dropped connection);
contract tests that pin the gateway's request and response shapes against a fake `fetch`; roles, CSRF, lockout,
idempotent creates and concurrent double-taps over HTTP; the demo seed on four different dates; and the browser
journeys. CI never calls a live gateway.

## What is verified, and what is not

Full table with evidence: [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

| Area                              | Result                                                                                           | Evidence                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Domain tests                      | 196 pass on Node SQLite and on sql.js                                                            | `npm test`, `npm run test:sqljs`                               |
| Coverage of `shared/` + `server/` | 98.8 % lines, 92.9 % branches, 97.9 % functions                                                  | [coverage.txt](docs/evidence/coverage.txt)                     |
| Browser tests                     | Chromium, Firefox and WebKit run the core flows; Chromium also runs layout and axe               | `npm run test:e2e`                                             |
| Accessibility                     | axe: 0 violations in 120 scans (30 views, 320 and 1440 px, light and dark)                       | [axe-results.json](docs/evidence/axe-results.json)             |
| Contrast                          | 33 pairs computed in both themes, all above their thresholds                                     | [contrast.md](docs/evidence/contrast.md)                       |
| Lighthouse (mobile, sign-in page) | 100 / 100 / 100 / 100 in three runs; LCP 1.5 s (lab)                                             | [lighthouse-mobile.json](docs/evidence/lighthouse-mobile.json) |
| Shell JavaScript                  | 92 KB gzip (budget 150 KB)                                                                       | `npm run budget`                                               |
| First-load transfer               | **427 KB gzip, over the 300 KB budget**: 329 KB is the SQLite WebAssembly engine                 | [performance.json](docs/evidence/performance.json)             |
| Physical devices                  | **Not verified.** Owner checklist in ACCEPTANCE.md                                               |                                                                |
| Screen readers                    | **Not verified** (VoiceOver, TalkBack, NVDA). Owner script in ACCEPTANCE.md                      |                                                                |
| Real statement formats            | **Not verified.** The sample is modelled on the general shape of an export; no real one was used |                                                                |
| Samsung Internet, old browsers    | **Not verified**                                                                                 |                                                                |

## Failure modes

What happens when things go wrong, and the proof.

| Situation                                       | What Kodi does                                                                                                                                                                                    | Proof                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The network drops                               | After one visit the app opens from the service worker with no network and everything except the two gateways works; paying through a gateway says it could not be reached and nothing was charged | `e2e` offline state, `docs/screenshots/states-offline.png`                                             |
| The gateway is slow or the answer is lost       | A 12 s timeout. The request row stays `creating`; retrying uses the same key, so the gateway returns the same payment instead of a second one                                                     | `tests/payRequests.test.ts` "a dropped connection ..."; `tests/gatewayClient.test.ts`                  |
| The callback never arrives                      | The prompt stays "waiting", then `timed_out` at the gateway's deadline; nothing is recorded, and the message tells the tenant not to pay twice                                                    | `tests/payRequests.test.ts` "no answer by the deadline"                                                |
| The callback arrives twice                      | One payment: recording is unique by gateway payment id and M-Pesa receipt                                                                                                                         | `tests/payRequests.test.ts` "polling after success ... exactly one"                                    |
| The callback arrives late                       | `timed_out`, then `needs_review` (late success): never applied automatically; it waits in the exceptions queue until a person applies or dismisses it                                             | `tests/payRequests.test.ts` "a late success is never applied"                                          |
| The callback arrives after the month was closed | It is recorded in the month it arrives; the closed owner statement does not change                                                                                                                | `tests/http.test.ts` "a late callback after month close ..."                                           |
| The browser reloads mid-payment                 | The request row survives; the page resumes polling and records the payment once                                                                                                                   | `e2e/flows.spec.ts` "reloading in the middle of a payment ..."                                         |
| Two staff act at once                           | Same key: one payment. Different keys for the same money: both are recorded (they are different payments), and allocations can never exceed a payment or a charge (trigger)                       | `tests/http.test.ts` "two staff double-tapping"; `tests/ledger.test.ts`                                |
| A statement line has the wrong unit code        | Not applied. It goes to the queue with suggestions (a one-letter typo, the tenant's phone) that a person must accept                                                                              | `tests/statement.test.ts`, `tests/domain.test.ts`                                                      |
| Two tenants pay one unit                        | Both payments apply to the unit's lease, oldest charge first, with no double allocation                                                                                                           | `tests/domain.test.ts` "two tenants paying one unit"                                                   |
| A receipt is imported twice                     | The second is skipped and counted as already recorded, even if the first came by prompt                                                                                                           | `tests/domain.test.ts` "importing the same file twice", "already recorded through the gateway"         |
| A payment arrives after the lease ended         | Held in the queue; a person applies it to the ended lease or dismisses it with a reason                                                                                                           | `tests/domain.test.ts` "a person resolves an exception once ..."                                       |
| Storage is full or blocked                      | The demo runs in memory and says changes will be lost when the page closes                                                                                                                        | `e2e/flows.spec.ts` "with browser storage blocked ..."                                                 |
| The device clock is wrong                       | In the demo the device clock is the server clock, so today's ageing is skewed. Business days are Nairobi dates and months cannot be closed early. A deployment would use the server's clock       | `shared/time` tests; `tests/seed.test.ts` (four dates). A wrong clock in a browser is **not verified** |

## Limits and non-goals

- No production server entry point is shipped (the server code runs in the browser demo and in tests on Node).
- The demo's data lives in one browser; two devices do not share state.
- English only; copy is in `web/src/strings.ts` so Kiswahili can be added.
- Whole shillings only, KES only, one owner per property.
- Not legal advice, not tax advice, no evictions or legal notices, no SMS, no real money.
- A 6-digit PIN with lockout is a trade-off for shared phones, not a recommendation (docs/THREATS.md).

## Roadmap

A Node/Worker server entry with real cookie sessions and shared state; erasure and export buttons; voiding a
mistyped entry with a reversing journal entry; one-screen move-out settlement; Kiswahili; pagination; testing
against real statement exports and on real devices. See "What I would change with more time" in
[docs/DECISIONS.md](docs/DECISIONS.md).

## Documents

[Product definition](docs/PRODUCT.md) · [Decisions](docs/DECISIONS.md) · [Threat model](docs/THREATS.md) ·
[UX review](docs/UX-REVIEW.md) · [Case study](docs/CASE-STUDY.md) · [Acceptance](docs/ACCEPTANCE.md) ·
[Statement format](docs/STATEMENT-FORMAT.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) ·
[Changelog](CHANGELOG.md)

## Licence

MIT. See [LICENSE](LICENSE).
