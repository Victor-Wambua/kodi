# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-11-28

First release: a working demo and the server code behind it.

### Added

- Rent collection for properties, units, tenants and leases with a due day and grace days.
- Monthly run: preview and confirm, one invoice per lease, rent and recurring charges, pro-rata for a part
  month, idempotent by lease and month.
- Allocation oldest charge first as a pure, property-tested function; credit from an overpayment is applied by
  the next charge.
- Paying by M-Pesa prompt: in-browser simulator (default), the mock gateway (up to KES 1,000), and an opt-in
  Safaricom sandbox gate (flat KES 1, acknowledgement never remembered). "Confirming" until the gateway says
  succeeded; late success and mismatches go to a person.
- Statement import (CSV): exact unit codes applied, everything else queued with suggestions; payment after
  lease end held; duplicate receipts skipped.
- Arrears ageing (not yet due, 1 to 30, 31 to 60, 61 to 90, over 90 days) per tenant and property, a
  collection list and reminder drafts that offer a payment plan (never sent).
- Deposits as a liability with itemised deductions and refunds as new entries.
- Late fees: preview, untick, confirm; once per overdue charge; paused for an agreed payment plan.
- Owner statement per property and month with commission, expenses and a month close that freezes the figures.
- Lease events: expiring leases, vacant units, deposits still held, plain-language notice drafts.
- Roles (owner, agent, caretaker, tenant) enforced on the server; audit log; double-entry journal with
  append-only triggers and a books check.
- Installable, offline-capable demo with a "new version ready" bar, light and dark themes, print styles for
  receipts, statements and the owner statement.
- Documentation: product definition, threat model, decisions, UX review, case study, acceptance evidence.

### Known gaps

- No production server entry point (Node or Worker); the server code runs in the browser demo and in tests.
- No erasure or export buttons; no void for a mistyped expense; English only; not tested on physical devices or
  with a screen reader. See `docs/ACCEPTANCE.md`.
