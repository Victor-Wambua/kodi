# Threat model

STRIDE-lite for Kodi. Written before the code and revised after it. "Demo" means the static build on GitHub
Pages, where the server code runs in the visitor's browser. "Deployment" means the same server code behind
a real HTTP server (Node) with a real database. Kodi ships only the demo; the deployment column says what
would have to be true. Nothing here is a claim of production readiness.

## Assets

| Asset                                                        | Why it matters                                                          |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| The ledger: charges, payments, allocations, waivers, journal | If it is wrong, someone pays rent twice or is chased for rent they paid |
| Tenant identity: name, masked phone, keyed phone hash        | Personal data under the Data Protection Act, 2019                       |
| Sessions and PIN hashes                                      | Whoever holds a session can act as that role                            |
| The gateway publishable key                                  | Public by design; it can create capped payments, nothing else           |
| The audit log                                                | The only record of who did what                                         |

## Actors

Owner, agent, caretaker, tenant (all authenticated); an anonymous visitor; a malicious tenant (tries to see
others' data or pay "for free"); a malicious or careless staff member (insider); a network attacker between
the page and the gateways; a malicious statement file; the gateway itself when it misbehaves (sends a wrong
amount, a late success, a duplicate).

## Trust boundaries

1. Browser page <-> in-page server: the page and the server code share a process, so the boundary is
   enforced by the server code itself (role checks, CSRF, validation), not by the network. The tests drive
   the app through `app.request`, exactly as the page does.
2. Page <-> M-Pesa gateways (the only network calls): HTTPS to two named hosts, allow-listed by the CSP.
3. Server <-> database: parameterised SQL only, plus triggers that refuse UPDATE and DELETE on money tables.

## Abuse cases and mitigations

| #   | Abuse case                                                                 | Mitigation                                                                                                                                                                                                                                                              | Proof                                                                                                                     | Residual risk                                                                                                                                                                                                                                           |
| --- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | **Replayed callback**: the same success arrives twice                      | Recording is idempotent by `source_ref` (`gw:<provider>:<gateway payment id>`) and by the M-Pesa receipt, both `UNIQUE`; the second delivery returns the first payment and writes nothing                                                                               | `tests/payRequests.test.ts` "polling after success ... exactly one payment"; `tests/ledger.test.ts`                       | None known inside Kodi. The gateway's own dedupe is out of scope.                                                                                                                                                                                       |
| A2  | **Double submit** of a create (double tap, retry, reload)                  | Every create needs an `Idempotency-Key`; same key and body replays the first answer; the key is persisted before the gateway call; buttons disable while saving; one key per distinct body in the UI                                                                    | `tests/http.test.ts` "idempotent creates over HTTP"; `tests/payRequests.test.ts` "double submit" and "dropped connection" | An edited body gets a new key, so a person who edits and resubmits a created-but-unanswered form could create twice. The cash form keys on the body, so the same edit gives a new payment: that is the person's decision, and the audit log shows both. |
| A3  | **Race on the same resource**: two staff record the same money             | One SQLite transaction per action, no `await` inside a transaction; two actors with one key record one payment; allocations cannot exceed a payment or a charge (trigger)                                                                                               | `tests/http.test.ts` "two staff double-tapping"; `tests/ledger.test.ts` constraints                                       | On a multi-process database the transaction isolation of that engine decides; the triggers still hold.                                                                                                                                                  |
| A4  | **Tampered amount**: a success for a different amount or reference         | A gateway success is applied only if its amount equals what was requested and its reference equals the request id; otherwise it becomes `needs_review` and is never applied                                                                                             | `tests/payRequests.test.ts` "a success with the wrong amount"                                                             | A fully matching forged gateway answer would need the gateway compromised.                                                                                                                                                                              |
| A5  | **"Paid" without proof**: the page claims paid before the gateway verifies | "Confirming" is shown while pending; money is recorded only when `payment.status` is `succeeded`; `late_success`, `callback_query_mismatch` and `needs_review` go to a person and are never auto-applied                                                                | `tests/payRequests.test.ts` (late success, mismatch); `e2e/flows.spec.ts` "tenant pays"                                   | A person can apply a review item wrongly; the exceptions queue states what to check first and the action is audited.                                                                                                                                    |
| A6  | **Enumeration**: guess unit codes, ids, usernames or receipts              | Ids are only reachable through a role that may see them; a tenant gets 404 for any lease not theirs; a wrong username and a wrong PIN give the same message and take the same time (dummy hash); receipt and statement routes check the lease scope                     | `tests/http.test.ts` "role checks", "a caretaker sees only their assigned properties", "sign-in"                          | Sequential integer ids are guessable, but every route checks scope, so a guess returns 404. A deployment may add random public ids.                                                                                                                     |
| A7  | **Rate-limit evasion**: brute-force a PIN, or flood prompts                | Five wrong PINs lock the account for 30 s, doubling to 15 min, reset on success; one prompt in flight per lease; the gateway rate-limits creates and its `Retry-After` is honoured                                                                                      | `tests/http.test.ts` "locks an account after five wrong tries"                                                            | Lockout is per username, so an attacker can lock out a known user (denial of service). A deployment adds per-IP limits.                                                                                                                                 |
| A8  | **Insider misuse**: staff waives, refunds or edits to hide theft           | Role matrix enforced on every route (waive and deposit refund are owner-only); money rows are append-only (triggers), so a correction is a new row; every state change writes an audit row with the actor; the books check recomputes control accounts from sub-ledgers | `tests/http.test.ts` role matrix; `tests/ledger.test.ts` append-only; `tests/validate.test.ts` books bypass               | An owner can do anything. A database administrator can drop the triggers: the books check then flags the drift.                                                                                                                                         |
| A9  | **Malicious statement file**: huge, quoted, injection, script              | 1 MB and 5,000-row limits, a strict reader, per-row validation, parameterised SQL, output encoding by construction (the page builds the DOM from text nodes, never HTML)                                                                                                | `tests/statement.test.ts` (CSV property test: only `CsvError`)                                                            | A very wide row inside the limits is slow but bounded.                                                                                                                                                                                                  |
| A10 | **CSRF** against the cookie session                                        | Origin check on every state change, `SameSite=Strict`, per-session CSRF token header                                                                                                                                                                                    | `tests/http.test.ts` "CSRF, origin and body limits"                                                                       | Demo: see D2 below.                                                                                                                                                                                                                                     |
| A11 | **XSS**                                                                    | No `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write` (an ESLint rule fails the build if one appears; the DOM builder only creates text nodes and attributes); strict CSP, scripts from self only, no inline script or style                            | `web/src/lib/dom.ts`; the meta CSP in the build; axe and Playwright runs with no console errors                           | A contributor could disable the lint rule on a line; review would have to catch it.                                                                                                                                                                     |
| A12 | **Tenant reads another tenant's statement**                                | Server-side scope check on every lease route (`assertLease`); tenants have a separate permission set                                                                                                                                                                    | `tests/http.test.ts`, `tests/demoApi.test.ts`                                                                             | None known.                                                                                                                                                                                                                                             |
| A13 | **Statement line applied to the wrong tenant** (typo, shared phone)        | Only an exact normalised unit code is applied; anything else is a suggestion that a person must accept; payment after the lease ended is held                                                                                                                           | `tests/statement.test.ts`, `tests/domain.test.ts`                                                                         | A tenant who pays the wrong unit's exact code is credited to that unit; the exception route and a waiver/credit correct it.                                                                                                                             |
| A14 | **Wrong clock**: a device clock that is hours or days off                  | Time is injected; due dates and periods are Nairobi calendar dates; a payment's `received_at` is the gateway's time or the statement's time, not the device's; month close refuses an unfinished month                                                                  | `shared/time.ts` tests; `tests/domain.test.ts`                                                                            | In the demo the device clock is the server clock, so a wrong device date skews today's ageing. A deployment uses the server's clock.                                                                                                                    |

## Failure modes

The README has the full table (network drop, slow gateway, callback never arrives, arrives twice, arrives
late, reload mid-payment, two staff at once, storage full or blocked, wrong clock). Each row has a test or is
marked as not verified there.

## Authentication parameters

- PINs: 6 to 12 digits, hashed with PBKDF2-HMAC-SHA256, 600,000 iterations (the figure OWASP gives for this
  construction), random 16-byte salt, parameters stored with each hash so the cost can rise. Measured on this
  build: about 50 ms in Node and 44 to 49 ms in headless Chromium (87 ms at worst with the CPU throttled 4x;
  derivation is native so throttling barely touches it). Not measured on a Cloudflare Worker: its free plan
  allows 10 ms of CPU, which this would exceed, so a Worker deployment would need a lower cost or a paid plan.
- Lockout as above; sessions are random 32-byte tokens whose SHA-256 is stored, 12 hours at most, 15 minutes
  idle on a real deployment (20 in the demo, so a reviewer is not logged out mid-review), destroyed on
  logout, PIN reset or deactivation.
- A 6-digit PIN has about 20 bits of entropy. It is only acceptable because of rate limiting and lockout, and
  because the context is a shared phone where a password manager is unrealistic. This is a trade-off, listed
  as a residual risk.

## Privacy

- **Minimum data.** A tenant has a name and, optionally, a phone number. No ID number, no date of birth, no
  address. The number is normalised, then stored only as HMAC-SHA256 (keyed with `phoneHashKey`, a host
  secret in a deployment) and a masked copy (`2547****678`). The full number is never persisted: the prompt
  form asks for it each time and passes it to the gateway; the gateway returns it masked.
- **Retention.** Money rows are kept (append-only) for as long as the landlord's accountant requires. Personal
  fields (name, masked phone, hash) can be erased once a tenancy has ended and the balance is zero, leaving
  the ledger referring to "former tenant". The demo's data lives only in the visitor's browser, and Reset
  deletes it. Erasure is not built as a button in v0.1; the schema supports it (the personal fields are on
  one `tenants` row and nothing else repeats them). Roadmap.
- **Export.** A tenant can print or share their statement. A full per-tenant export is on the roadmap.
- **Logs.** Server errors are logged as JSON with a request id and a truncated message. Audit rows hold ids
  and amounts, never phone numbers (`tests/http.test.ts` "audits every state change" asserts none appears).
  The test data uses invented names and the `0700 000 xxx` block.
- **Screenshots** show only invented data.

## Demo-specific deviations (listed, not hidden)

- **D1: the PIN is printed on the sign-in page.** The accounts and data are invented; a visitor must be able to
  try every role. This is the one place the "never publish a credential" rule is deliberately relaxed.
- **D2: the session cookie lives in `sessionStorage`.** A response that never crossed the network cannot set a
  browser cookie, so the page holds the session token itself (cleared when the tab closes) and a script on the
  page could read it. A deployment uses a real `HttpOnly; Secure; SameSite=Strict` cookie, which the server
  code already sets and the tests assert.
- **D3: the content policy is a `<meta>` tag**, because GitHub Pages cannot send headers. `frame-ancestors`
  and the other header-only protections are therefore not enforced on the demo (the server code sets them
  and `tests/http.test.ts` asserts them).
- **D4: the gateway key is in the page source.** It is the gateway's publishable demo key, capped and
  rate-limited by design.
- **D5: the data can be edited by anyone with devtools**, since it is the visitor's own browser. The demo is
  per-visitor, so this harms nobody else.

## OWASP ASVS 4 Level 1: items that apply, and the proof

| ASVS    | Requirement (short)                                                | Status                           | Proof                                                                                 |
| ------- | ------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------- |
| 2.1.1   | Passwords at least 12 characters                                   | Deviation                        | PINs are 6 to 12 digits by design (shared phones); compensated by lockout, see above. |
| 2.1.7   | Check against common passwords                                     | Not met                          | Not built. A PIN deny-list is on the roadmap.                                         |
| 2.2.1   | Anti-automation: lockout, back-off                                 | Met                              | `tests/http.test.ts` "locks an account after five wrong tries"                        |
| 2.4.1   | Passwords stored with a salted, slow hash                          | Met                              | `server/lib/crypto.ts`, `tests/seed.test.ts` (hash format)                            |
| 2.5.4   | No default or shared accounts in production                        | Deviation                        | Demo accounts share one public PIN (D1).                                              |
| 3.2.1   | New session token on login                                         | Met                              | `server/auth.ts` (`login` always issues a fresh random token)                         |
| 3.2.3   | Tokens not in URLs                                                 | Met                              | Header and cookie only                                                                |
| 3.3.1   | Logout invalidates the session                                     | Met                              | `tests/http.test.ts` "logout destroys the session"                                    |
| 3.3.2   | Re-authentication / idle timeout                                   | Met                              | `tests/http.test.ts` idle and maximum life tests                                      |
| 3.4.1-3 | Cookie flags `Secure`, `HttpOnly`, `SameSite`                      | Met (server)                     | `tests/http.test.ts` "sets an HttpOnly session cookie"; demo: see D2                  |
| 4.1.1   | Access control enforced on a trusted service layer                 | Met                              | `requirePerm` on every route; the role matrix test                                    |
| 4.1.3   | Least privilege; deny by default                                   | Met                              | Every `/api` route calls `ctxOf`; `tests/http.test.ts` "unauthenticated by default"   |
| 4.2.1   | No direct object reference without ownership check                 | Met                              | `assertLease`, `assertProperty`; tests for tenants and caretakers                     |
| 4.2.2   | CSRF protection on authenticated functions                         | Met                              | Origin check + CSRF token; `tests/http.test.ts`                                       |
| 5.1.3   | Input validated against an allow-list                              | Met                              | `server/lib/validate.ts`, `tests/validate.test.ts`; unknown fields rejected           |
| 5.1.4   | Structured data strongly typed and validated                       | Met                              | Whole-shilling integers, dates, periods, enumerations                                 |
| 5.2.x   | No unsafe HTML or eval; sanitise output                            | Met                              | DOM built from text nodes only; strict CSP; no `eval`                                 |
| 5.3.4   | Parameterised queries                                              | Met                              | Every statement uses `?` parameters (`server/db/core.ts` helpers)                     |
| 5.3.6   | Resist injection of control characters / large input               | Met                              | 1 MB limit, control-character refusal, CSV limits                                     |
| 7.1.x   | No sensitive data in logs                                          | Met                              | Audit and error logs hold ids, not numbers; asserted in tests                         |
| 7.4.1   | Generic error message when unexpected                              | Met                              | `app.onError`; `tests/http.test.ts` "hides internals"                                 |
| 8.1.x   | Sensitive data not cached                                          | Met                              | `Cache-Control: no-store` on every API response                                       |
| 8.3.4   | Sensitive data identified and minimised                            | Met                              | Phone numbers hashed and masked; no ID numbers                                        |
| 9.1.1   | TLS for all external requests                                      | Met                              | Only `https` gateway hosts, allow-listed in the CSP                                   |
| 10.x    | No malicious code, no back doors                                   | Met                              | Small dependency set, audited, secret scan in CI                                      |
| 12.1.1  | File size limits for uploads                                       | Met                              | 1 MB statement limit client and server                                                |
| 13.1.1  | All components use the same encoding / parsing                     | Met                              | JSON only; one validator                                                              |
| 13.2.x  | REST: method allow-list, content-type, anti-CSRF                   | Met                              | Hono route table; JSON bodies; CSRF as above                                          |
| 14.2.1  | Components up to date, no known-vulnerable dependencies            | Met                              | `npm audit` 0 vulnerabilities (docs/ACCEPTANCE.md E6); Dependabot weekly              |
| 14.4.x  | Security headers: CSP, `X-Content-Type-Options`, `Referrer-Policy` | Met (server), partly on the demo | `tests/http.test.ts` header test; demo: D3                                            |

Items not on the list are not applicable to a project with no file uploads to disk, no SOAP/GraphQL, no
email, no OAuth and no server-side URL fetching.

## Residual risk, in one paragraph

The money rules are enforced twice (domain code and database triggers) and re-checked by the books check, so
the likeliest failures are not arithmetic but people: an owner who waives too much, a caretaker who records
cash that never arrived, a landlord who relies on a phone-only suggestion. Kodi makes each of those visible
(audit log, append-only rows, a reason on every waiver and dismissal) but cannot prevent them. The second
risk is the 6-digit PIN. The third is the demo's browser-held session (D2).
