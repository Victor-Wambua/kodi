# Case study: Kodi

## The problem

A small landlord or agent collects rent through WhatsApp messages, a notebook and M-Pesa statements. The
trouble is never the sum. It is the question "which month was that KES 8,000 for?", asked three months after
the money arrived, when the tenant remembers it one way and the landlord another. Partial payments, deposits,
water and service charges and a payment sent from a relative's phone with no account number all make it worse.
The loser is whoever has the weaker memory, which is often the person with less power.

I wanted to build the thing that makes that argument unnecessary: a ledger that applies every shilling to a
specific charge by a rule both sides can read, and a statement either side can print.

## Constraints

- **Money safety first.** Integer shillings, an append-only journal, idempotent recording, and "never mark paid
  until the gateway says succeeded".
- **Kenyan context.** M-Pesa prompts and paybill statements, shared phones, patchy data, power cuts, Kiswahili
  and English, a Nairobi calendar. No UI that needs a fast connection after the first visit.
- **A portfolio, so no hosting and no shared state**: a visitor opens a link and everything works, in their own
  browser, with a Reset button.
- **No real money, no real tenants, no real SMS.** Everything is invented; the gateway is the owner's mock.
- **Minimal dependencies**, a 150 KB script budget, and a written bar for accessibility, security and honesty.

## Key decisions and trade-offs

**Run the real server code in the browser.** The routes, services and SQL are the code a Node or Worker
deployment would run; in the demo they sit on SQLite compiled to WebAssembly and answer `fetch('/api/*')` from
inside the page. That kept the money rules honest (the tests drive the same app through the same requests) and
needed no hosting. It cost a 337 KB WebAssembly file and a handful of demo-only deviations I list in the threat
model instead of hiding. (ADR 1, ADR 16)

**Make allocation a pure function and write its tests first.** "Oldest charge first" is a few lines in
`shared/allocation.ts`. The property tests check that money allocated is exactly the smaller of money and debt,
that nothing is ever over-allocated, that credit and debt never coexist, and that the answer does not depend on
the order rows arrive in. A second property test runs random sequences of charges, payments and waivers
through the real database and asserts the books balance after every run. (ADR 6)

**Let the database refuse to rewrite history.** Triggers abort UPDATE and DELETE on every money table, and
others stop an allocation exceeding its payment or charge. The application code never tries to edit, but if a
bug or a person ever does, the database says no, and a books check recomputes every control account from the
sub-ledgers and compares. (ADR 7)

**Match only what is exact.** A statement line is applied automatically only when its account text, ignoring
case and spacing, equals a unit code. A typo, a phone number, a payment after the lease ended: all go to a
queue with suggestions a person must accept. The queue can be long on a messy statement, and that is the honest
price of never crediting the wrong tenant. (ADR 10)

**Treat the gateway as an unreliable narrator.** The request row and its idempotency key are committed before
the call, so a lost answer retries the same payment. "Confirming" is shown, never "Paid", until the gateway
says `succeeded` with the amount and reference we asked for. A late success, a callback the follow-up check
does not confirm, or a wrong amount is held for a person. A deterministic simulator reproduces all of that
offline, so the failure paths are tested rather than described. (ADR 8, ADR 9)

**Make hard things explicit steps.** Invoicing a month and charging late fees are previews that the landlord
confirms; the server refuses a confirmation that no longer matches what was previewed. Closing a month freezes
it. A tenant on a payment plan is left out of late fees. Nothing is silent. (ADR 11, ADR 12)

## What went wrong, and how it was found

The domain code was the easy part: 190 tests were green before the first screen existed. The defects were in
the places a green test suite does not look.

- **The service worker never ran.** It registered on a `load` event that had already fired, so the app was
  "installable" on paper and not offline in practice. Found by an offline test I wrote because the failure-mode
  table needed evidence. Fixing that exposed a second bug: cached files did not match because of a `Vary`
  header.
- **On a phone, the page was twice as wide as the screen.** An implicit grid column grew to fit a wide table.
  Axe cannot see it and the desktop-size tests did not. A mobile-emulation run saw the bottom navigation covered
  by content, and I wrote a layout test for nine widths so it stays fixed.
- **A statement's "Details" text carried the sender's full phone number**, and I stored it, three days after
  writing "numbers are stored only as a hash and a mask" in the product definition. A test now scans every table
  for anything shaped like a number.
- **Performance looked bad for a good reason**: the first screen waited for the database. Painting the sign-in
  page first and starting SQLite behind it took the lab LCP from 3.3 s to 1.5 s (Lighthouse) and 0.9 s on my own
  throttled run, and surfaced a use-before-declaration crash I had introduced while doing it, caught by
  Lighthouse's console-errors audit.
- **Accessibility details a scanner passes**: the first Tab did not reach the skip link, one button used a
  `javascript:` URL the content policy blocks, 200 % text size made the header and the bottom navigation overflow,
  and two ageing-bar colours were below 3:1 on the light theme. Each is now a test or a computed check.

I also got arithmetic wrong in my own tests more than once (a journal total I added up by hand, an ageing
expectation that ignored two billed months). The code was right and the test was wrong, which is the reason to
write both.

## Results (measured, lab)

| Measure                             | Result                                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| Tests                               | 193 unit and integration (also on the browser's SQLite build); browser tests on three engines |
| Coverage of `shared/` and `server/` | 98.8 % lines, 92.9 % branches, 97.9 % functions                                               |
| axe                                 | 0 violations in 120 scans (30 views, 320 and 1440 px, light and dark)                         |
| Lighthouse mobile (sign-in page)    | 100 / 100 / 100 / 100 in three runs; LCP 1.5 s                                                |
| Throttled run (CPU 4x, Slow 4G)     | Sign-in painted at 1.0 s, database ready at 3.3 s, LCP 0.9 s, CLS 0.01, INP 48 ms             |
| Shell JavaScript                    | 92 KB gzip (budget 150 KB)                                                                    |
| First-load transfer                 | 437 KB gzip, **over the 300 KB budget**: 337 KB of it is the SQLite WebAssembly engine        |
| Offline reload with a session       | 0.1 s, from the service worker                                                                |

Nothing here was measured on a real phone or with a real user.

## What I would do next

Ship the Node/Worker server entry with real cookie sessions so two people share state, then use the case study's
own question on real data: take a month of a real (consenting, masked) landlord's statements and count how many
lines match exactly. That number decides whether the exceptions queue is a feature or a chore. After that:
erasure and export buttons, a void-with-reason for mistyped entries, a one-screen move-out settlement, and
Kiswahili copy reviewed by someone who speaks it.
