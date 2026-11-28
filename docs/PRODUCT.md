# Product definition

Kodi is a rent collection and arrears tool for small landlords and agents in Kenya. This page says what
problem it solves, for whom, what it will not do, and what is still an assumption. Every statement about
users is an assumption: nobody has been interviewed for this project.

## Problem

A landlord or agent with 5 to 200 units tracks rent in WhatsApp threads, a notebook and M-Pesa statements.
In the words of the person living with it: "I know someone paid something, but not which month it was for."

The concrete failures today:

- **Partial and mid-month payments.** A tenant sends KES 8,000 against KES 15,000. Which month is it for? The
  notebook says "Wanjiku 8k" and nothing else. Three months later nobody agrees what is still owed.
- **Payments that arrive without a clear owner.** A statement line says "A 101" or "A1O1" or nothing at all, or
  comes from a relative's phone. Somebody guesses, and sometimes guesses wrong.
- **Extra charges.** Water, service charge and a late fee are tracked on separate scraps, so a tenant's real
  balance is nobody's number.
- **Deposits.** The deposit is spent informally. At exit there is an argument, and it rests on memory.
- **Disputes.** Without a plain statement the landlord cannot show what was billed and what was received; the
  tenant cannot show what they paid. The person with the better memory wins, not the person who is right.
- **Agents.** The owner asks "what did you collect, what did you keep, what did you spend?" and the answer is
  assembled by hand at month end.

Who loses what: the landlord loses rent they cannot prove is owed; the tenant is charged for rent they paid;
the caretaker is blamed for both.

## Users and context

| Person                  | Device and connectivity                                                | Language                | What they need                                                                 |
| ----------------------- | ---------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------ |
| Landlord or agent       | Phone and a laptop; mobile data, sometimes patchy; may share a phone   | English, Kiswahili mix  | Who has paid, who owes, how old the debt is, what to remit to the owner        |
| Caretaker               | Phone only, one hand, often outdoors, small screen (360 px), cheap data | Kiswahili first         | Record a cash payment in under a minute; see who owes on their property        |
| Tenant                  | Phone; M-Pesa is the payment method; may not trust an unfamiliar page   | Kiswahili and English   | See what is due, pay by M-Pesa prompt, get a receipt and a statement           |

Situations of use: a caretaker collecting cash on the 5th at a gate; a landlord on a bus checking the
dashboard; an agent at a desk importing the paybill statement on the 1st; a tenant paying from their couch
and wanting proof. Power cuts and data loss are normal, so the app keeps working offline after first load
and never loses an entry silently.

## Jobs to be done

1. When the month starts, I want every tenant billed correctly without typing it all again.
2. When money arrives, I want it applied to the right month, in the order I would apply it by hand.
3. When someone is behind, I want to see how far behind and give them a fair, polite nudge.
4. When a tenant leaves, I want to settle the deposit with a reason I can show them.
5. When the owner asks, I want one page: collected, my commission, expenses, what I remit.

## Core flows

Each flow has a happy path and its main failure paths. The demo's "Try this" panel walks the first six.

1. **Set up.** Properties, units (rent, deposit, recurring service charges), tenants, leases (start, end, due
   day, grace days). Failure: overlapping leases on one unit are refused; a due day of 31 is refused.
2. **Monthly run.** Preview, then confirm: one invoice per active lease with rent plus service charges,
   pro-rata for a mid-month start or end. Failure: running it twice changes nothing; a future month is refused.
3. **Tenant pays by prompt.** Choose the unit, see the balance, pay all or part. The payment is applied to the
   oldest charge first and a receipt is issued. Failures: the gateway is slow, the prompt is cancelled or times
   out, the success arrives late or twice, the page reloads mid-payment, the amount is over the gateway cap.
   Kodi shows "confirming", never "paid", until the gateway says succeeded.
4. **Statement import.** Load a paybill or till statement. Lines whose account text is exactly a unit code are
   matched. Everything else, such as a typo, a missing account or a number only, goes to an exceptions queue
   with ranked suggestions that a person must accept. Failures: wrong unit code, duplicate receipt, payment
   after the lease ended.
5. **Arrears ageing.** Current, 1 to 30, 31 to 60, 61 to 90, over 90 days, per tenant and per property, with a
   collection list and a reminder draft (never sent by Kodi) that offers a payment plan.
6. **Deposits.** Held as a liability. A deduction needs a reason and itemised evidence that adds up to the
   amount. A refund on exit is a new entry.
7. **Late fees.** A monthly step: Kodi lists the fees it would charge, the landlord reviews, unticks anyone,
   and confirms. Nothing is charged silently.
8. **Owner statement.** Per property and month: collected, commission, expenses, net remitted. Closing a month
   is an explicit step and the closed figures never change.
9. **Lease events.** Leases expiring soon, vacant units, plain-language notice templates.

Roles: **owner** (everything), **agent** (day-to-day operations, no waivers, no deposit refunds, no users),
**caretaker** (their own properties: view balances, record cash), **tenant** (their own data only).

## Scope and explicit non-goals

Kodi will not:

- **Automate evictions or legal notices, or give legal advice.** Notice templates are plain-language
  starting points. Not legal advice; confirm with a professional.
- **Send real SMS or messages.** It drafts reminder text. A person copies it and sends it.
- **Hold or move real money.** Payments go through the owner's M-Pesa gateway (a mock by default). A real
  deployment would need its own paybill or till and a Safaricom Daraja Go Live. Nothing here is production
  ready.
- **Store real tenants' data.** All sample data is invented. The demo keeps data in the visitor's browser only.
- **Keep full phone numbers or ID numbers.** Phone numbers are stored as a keyed hash plus a masked copy.
- **Do tax, VAT or KRA returns, or rent control or tribunal workflows.**
- **Support credit refunds to tenants, multi-currency, multiple owners per property or SMS delivery.** These
  are on the roadmap, not in v0.1.

Fair process: arrears wording is calm and factual, always offers a payment plan, and contains no threats.
A lease on an agreed payment plan is excluded from late-fee runs.

## Assumptions and risks

Every row is unvalidated.

| Assumption                                                                 | Risk if wrong                                         | How to validate with real users                                                       |
| -------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Landlords will confirm a late-fee preview instead of wanting it automatic  | They find the step tedious and skip fees              | Watch five landlords run the step; time it; ask whether they would turn it off        |
| Oldest-charge-first is the allocation landlords expect                     | Disputes about which month a payment covered          | Ask ten landlords and ten tenants to allocate three example payments by hand          |
| Exact unit-code matching covers most paybill lines                         | The exceptions queue is long and annoying             | Run one real month of statement lines (with consent, masked) and count exact matches  |
| Tenants will use a self-service pay page                                   | Caretaker cash remains the main path                  | Offer the link to one building for one month and count payments by channel            |
| Caretakers can record a payment one-handed in under a minute at 360 px     | They go back to the notebook                          | Time five caretakers recording three payments each                                    |
| A kept-forever, append-only record is acceptable to tenants and landlords  | Requests to "fix" a wrong entry pile up              | Interview landlords about corrections; check the reverse-by-waiver flow is enough     |
| Statement formats resemble the sample CSV                                  | Import fails on real exports                          | Compare against real paybill and till exports; the parser is mapped by column name    |

## Success measures (hypotheses, not results)

- Time for a caretaker to record a cash payment: under 60 seconds from opening the app.
- Time to run a month for 30 units: under 3 minutes including review.
- Share of statement lines matched without a person: above 80 percent.
- Rent disputes per month that need the statement to resolve: a count that falls over three months.
- Time to prepare an owner statement: from an hour by hand to under 5 minutes.

None of these has been measured on real users.

## Regulatory and ethical notes

Not legal advice; confirm with a professional.

- **Data Protection Act, 2019 (Kenya).** A real deployment would make the landlord a data controller for tenant
  data. Kodi is built for data minimisation: no ID numbers, no full phone numbers (a keyed hash and a masked
  copy), tenant statements show only the tenant's own data. Purpose: collecting and accounting for rent. A
  real deployment needs a privacy notice and tenant consent or another lawful basis, which are the
  landlord's to arrange.
- **Retention.** Money records (charges, payments, journal, audit) are append-only and are kept while a
  tenancy is active and for the period the landlord's accountant advises, commonly years. Kodi does not
  delete them. Non-money personal data (name, masked phone) can be erased after a tenancy ends and its
  balance is zero; the ledger rows then refer to "former tenant". The demo's data lives only in the visitor's
  browser and **Reset** erases it.
- **Export and deletion.** A tenant's statement can be printed or shared as text. A full export per tenant and
  an erasure path are described in `docs/THREATS.md` (privacy section); an export button is on the roadmap.
- **People in difficulty.** Arrears language is calm, factual and offers a payment plan. Late fees are
  confirmed by a person, capped, and skipped for tenants on a plan. Kodi never threatens, shames or
  mentions eviction.
- **Tax.** Kodi totals what was billed and collected. It does not compute tax.
