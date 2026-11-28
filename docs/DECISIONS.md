# Decisions

Short architecture decision records. Each has the context, the options, the decision and what follows from
it. The last section says what I would change with more time.

## 1. A static demo whose server code runs in the browser (Pattern A)

**Context.** A rent tool is a back-office app: its worth is the rules (allocation, matching, ageing), and a
portfolio visitor should see them work without installing anything or sharing a database with strangers.
**Options.** (a) A Cloudflare Worker with D1, shared state; (b) a mock API in the front end; (c) the real
server code (Hono routes, services, SQL) compiled for the browser with SQLite as WebAssembly.
**Decision.** (c). `fetch('/api/*')` is answered by the Hono app inside the page; the database is sql.js,
saved to IndexedDB after every write. The same `server/` code runs on Node's `node:sqlite` in the tests.
**Consequences.** No hosting, no shared state, Reset is a real reset. The cost is a 337 KB (gzip) WebAssembly
file (ADR 16) and the demo-only deviations in `docs/THREATS.md` (D1 to D5). There is no multi-device state;
that would be Pattern B.

## 2. Vanilla TypeScript, no UI framework

**Context.** About fifteen screens of forms and tables, a 150 KB script budget, and a reviewer who will read
the source. **Options.** React, Preact, Lit, or plain DOM. **Decision.** Plain TypeScript with a 40-line DOM
builder (`h()`), hash routing and small helpers (`buildForm`, `dataTable`, `openDialog`). Everything is text
nodes and attributes, so there is no HTML-string path for injection. **Consequences.** The shell JavaScript is
92 KB gzip including Hono and sql.js's loader. The price is that I wrote form and table helpers myself, and
state is "fetch again on navigation", which is fine for this app and would not be for a live dashboard.

## 3. Hono, and a `Db` interface over two SQLite builds

**Decision.** Hono (`hono/tiny`, ~14 KB) for routing and `Db` (exec, prepare, transaction flag) as the only
storage dependency. `node:sqlite` and sql.js both satisfy it; the whole suite runs on both (`npm test`,
`npm run test:sqljs`). **Consequences.** A SQL feature that differs between builds is caught by CI. Transactions
are synchronous and never contain an `await` (ADR 8 relies on this).

## 4. Money is a whole number of shillings

**Decision.** Amounts are JavaScript integers, `0 <= n <= 10,000,000`, checked at every boundary (`isKes`).
Input must be whole shillings (`parseKes` refuses cents). Division goes through one `roundDiv` (half up). There
is no float in any money path, and no currency field because the system is KES-only (the gateway says so too).
**Consequences.** Pro-rata and percent fees round deterministically and are property-tested. Anyone who needs
cents, another currency, or amounts above KES 10 million has to change the schema and the helpers.

## 5. A double-entry journal, two-step credit

**Context.** The brief asks for "append-only journal" and "deposit liability balances". **Decision.** Thirteen
accounts. Charges debit Receivable and credit the income account for their kind. A payment debits Cash (or
Deposits for a deposit offset) and credits **Tenant credits**; applying it to a charge is a separate entry that
debits Tenant credits and credits Receivable. Waivers debit a contra-income account. Deposits are a liability
(credit Deposits held) until deducted; a deduction for damage credits other income, and a deduction for arrears
becomes a payment that is allocated like any other. **Why two steps.** A payment and its allocation are
different facts, the unapplied part of a payment is exactly the credit balance, and the same allocation entry
serves every source of money. **Consequences.** `verifyBooks` recomputes each control account from the
sub-ledgers and compares: receivable = charges - allocations - waivers; credits = payments - allocations;
deposits = receipts - deductions - refunds; cash from payments, deposit receipts, refunds, expenses and
remittances. Commission is derived at statement time and posted only when a month is closed.

## 6. Allocation: oldest due date first, ties by creation order

**Decision.** `settle()` in `shared/allocation.ts` is a pure function over open charges and available payments
(oldest payment first). It runs after every payment and every new charge, so credit left by an overpayment
is applied by the next invoice, and "credit and debt never coexist on a lease" is an invariant tested under
random sequences. **Options rejected.** Fees first (surprising to tenants); newest first (hides arrears);
manual choice (a source of disputes). **Consequences.** A tenant cannot direct a payment at a particular
month. If a landlord and tenant agree otherwise, the correction is a waiver plus a new charge, with reasons.

## 7. Money rows are append-only; mistakes are corrected by new rows

**Decision.** `BEFORE UPDATE` and `BEFORE DELETE` triggers abort on charges, payments, allocations, waivers,
deposits, the journal, the audit log, expenses, remittances, late-fee items and imports. Further triggers stop
an allocation exceeding its payment or charge, cross-lease allocations, a deposit going negative and a
journal side exceeding its entry total. Equality of debits and credits is checked in `post()` and again by
`verifyBooks`, because SQLite has no deferred constraint. **Consequences.** There is no "edit amount". A wrong
charge is waived with a reason and a right one added; a wrong expense cannot be voided in v0.1 (roadmap).

## 8. Idempotency everywhere money is created

**Decision.** Every create route requires an `Idempotency-Key`. The same key and body replays the stored
response (`Idempotent-Replayed: true`); a different body is a 409; concurrent repeats wait for the first. Only
2xx answers are stored, so a corrected form can reuse a key. Underneath, payments are unique by `source_ref`
(`gw:`, `st:`, `cash:`, `dep-offset:`) and by M-Pesa receipt, so even a different route (statement after
prompt) cannot record the same money twice. A prompt's request row and key are committed before the gateway
is called, so a lost answer retries the same payment.

## 9. Payment providers: simulator by default, mock gateway, sandbox opt-in

**Decision.** Three providers behind one `Gateway` interface. The **in-browser simulator** is the default: it
follows the gateway's contract and failure scenarios, works offline and in CI, and has no cap. The **mock
gateway** (the owner's deployed gateway, mock Daraja) is selectable; its public key caps a payment at
KES 1,000, so a larger amount is refused with a message and a pointer to the simulator. The **Safaricom
sandbox** is opt-in behind an acknowledgement that is never remembered, always a flat KES 1, with no phone
prefill, and records exactly KES 1 (the real amount of the test charge), never the amount the person typed.
The UI and `docs` say what is real (the gateway, its ledger, idempotency, verified success) and what is
simulated (the Daraja side in mock mode). CI and the tests never reach a live gateway; the browser tests block
`workers.dev`.

## 10. Statement matching applies only exact unit codes

**Decision.** A statement line is applied without a person only when its account text, after trimming case,
spaces, dashes and similar, equals the code of a unit with a lease covering the payment date. A near miss
(edit distance one), a phone number match, or an exact code whose lease has ended becomes an exception with
ranked suggestions that a person accepts. **Why.** The cost of a wrong automatic match is a tenant credited
for money someone else paid; the cost of a human decision is a click. **Consequences.** The exceptions queue
can be long on a messy statement; it is the honest price. Unit codes must be unique across properties.

## 11. Late fees are a confirmed step, not a background job

**Decision.** `previewLateFees` lists what the property's rule would charge today; the landlord unticks anyone
and confirms; the server re-computes and refuses a stale or different list. One fee per overdue charge, ever
(unique on the source charge), fees never earn fees, a lease on an agreed payment plan is skipped, and the cap
and grace days apply. Nothing is silent.

## 12. A closed month is frozen

**Decision.** Closing a month for a property stores collected, commission, expenses and net, posts the
remittance, and makes that month read-only (expenses dated into it are refused). Money that arrives later,
such as a late callback, counts in the month it arrives. **Consequences.** An owner statement for a closed
month is the stored row, so it can never change under a print-out. Net below zero cannot be closed.

## 13. Time: UTC instants, Nairobi calendar dates, an injected clock

**Decision.** Instants are UTC milliseconds; due dates, lease dates and billing periods are Nairobi calendar
dates and `YYYY-MM` strings; day boundaries are Nairobi midnight (UTC+3, no daylight saving); `Date.now` is
read in exactly two places (the app's default clock and the browser runtime). Tests set a clock; the seed is
dated relative to today so that every ageing bucket is full on any day (tested on four dates).

## 14. Sign-in: PIN, PBKDF2 via Web Crypto, lockout

**Decision.** Staff and tenants sign in with a username and a 6 to 12 digit PIN. Hashing is PBKDF2-SHA256 at
600,000 iterations through `crypto.subtle`, so there is no dependency and the same code runs in Node and every
browser. Five wrong tries lock the account (30 s, doubling to 15 min). Sessions are random tokens whose hash is
stored. **Trade-off.** A PIN is weak; lockout and idle expiry compensate (`docs/THREATS.md`).

## 15. Phone numbers: a keyed hash and a mask, never the number

**Decision.** Needed for matching a statement line's phone to a tenant and for recognising a payer, not for
sending anything. So only `HMAC-SHA256(key, 2547XXXXXXXX)` and `2547****XXX` are stored. The number is typed
again for each prompt. **Consequences.** No SMS, no calling from the app, no "forgot PIN by SMS"; each is a
product decision to make with a lawful basis, not a default.

## 16. Paint first, start the database behind it

**Context.** The SQLite WebAssembly file is 337 KB gzip and building the demo data takes about 0.4 s on a
laptop. **Decision.** The sign-in page is rendered immediately from the script; the database starts behind it
with a visible "Starting the demo" line, seeds in chunks that yield to the browser, and signing in waits for
readiness. The demo PIN hash is precomputed. **Result (lab, CPU 4x, Slow 4G).** Sign-in painted at 0.99 s and
usable at 3.3 s. **Deviation.** First-load transfer is 437 KB gzip, over the 300 KB budget; the shell
JavaScript is 92 KB, inside its 150 KB budget. The WebAssembly file is the database engine and is cached for
offline use after the first visit. A smaller engine would mean a different storage design (ADR 1).

## 17. Tables become cards by their own width

**Decision.** `dataTable` renders a real table with a caption, header scope and explicit ARIA roles, and a
`ResizeObserver` switches it to stacked cards when its container is under 36 rem (52 rem for tables with many
columns). **Why not a media query.** The same table sits in a full-width page, a two-thirds column and beside
a sidebar; the screen width says nothing about the room it has. A first version used media queries and clipped
the actions column of the exceptions table at 768 px, found in the screenshot review.

## 18. Dependencies

Runtime: `hono` (routing, MIT) and `sql.js` (SQLite as WebAssembly, MIT). That is all that reaches the user.
Build and test: `vite`, `typescript`, `tsx`, `eslint` with `typescript-eslint`, `prettier`, `@playwright/test`,
`@axe-core/playwright` (MPL-2.0, test-only), `fast-check` (property tests, MIT), `@types/*`. `npm audit`: 0
vulnerabilities; licences listed in `docs/ACCEPTANCE.md` (E6). Lighthouse is run with `npx` in the lab and is
not a dependency (it pulls a telemetry library under a non-OSI licence).

## What I would change with more time

1. **Ship the Pattern B server.** A Node or Worker entry with D1/SQLite, real `HttpOnly` cookie sessions
   (the server code already sets them) and server-side time, so two people really share state. The money code
   would not change; the demo-only deviations D1 to D3 would disappear.
2. **Erasure and export as buttons** (the schema allows both) and a real retention job.
3. **Void an entry with a reason** (a reversing journal entry), so a mistyped expense or deposit receipt does
   not need a workaround; today only charges can be waived.
4. **Credit refunds and move-out settlement** in one screen: deposit, arrears, credit and refund as one
   itemised statement the tenant signs.
5. **Kiswahili.** All copy is in `web/src/strings.ts` with one shape, but a few table headings and short labels
   are still inline in the pages. Moving them and getting reviewed translations is a day's work.
6. **Per-IP rate limits and a PIN deny-list**, and random public ids instead of sequential integers.
7. **Pagination** for lists beyond a few hundred rows (payments and the log show the latest 100 and 200).
8. **Real statement formats.** The parser is mapped by column name and tested against a sample modelled on the
   general shape of a paybill export; it has not seen a real one.
9. **Real-device testing**, VoiceOver, TalkBack and NVDA, and Samsung Internet. None was possible here.
