import type { Db } from './core.ts';

/**
 * Schema, in numbered migrations. Money tables are append-only: triggers refuse UPDATE and DELETE.
 * Triggers also stop an allocation from exceeding its payment or its charge, a deposit from going
 * negative, and a journal line from pushing an entry past its stated total. Equality of debits
 * and credits is checked when an entry is posted (`journal.ts`) and re-checked by `verifyBooks`.
 */
const APPEND_ONLY = [
  'charges',
  'payments',
  'allocations',
  'waivers',
  'deposits',
  'journal_entries',
  'journal_lines',
  'audit_log',
  'late_fee_items',
  'expenses',
  'remittances',
  'imports',
];

const MIGRATION_1 = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE properties (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  address TEXT NOT NULL DEFAULT '' CHECK (length(address) <= 160),
  commission_bp INTEGER NOT NULL DEFAULT 0 CHECK (commission_bp BETWEEN 0 AND 3000),
  late_fee_mode TEXT NOT NULL DEFAULT 'none' CHECK (late_fee_mode IN ('none','flat','percent')),
  late_fee_flat_kes INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_flat_kes BETWEEN 0 AND 1000000),
  late_fee_percent_bp INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_percent_bp BETWEEN 0 AND 2000),
  late_fee_cap_kes INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_cap_kes BETWEEN 0 AND 1000000),
  created_at INTEGER NOT NULL
);

CREATE TABLE units (
  id INTEGER PRIMARY KEY,
  property_id INTEGER NOT NULL REFERENCES properties(id),
  code TEXT NOT NULL UNIQUE CHECK (code GLOB '[A-Z0-9]*' AND length(code) BETWEEN 2 AND 12),
  rent_kes INTEGER NOT NULL CHECK (rent_kes BETWEEN 0 AND 10000000),
  deposit_kes INTEGER NOT NULL DEFAULT 0 CHECK (deposit_kes BETWEEN 0 AND 10000000),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE unit_charges (
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES units(id),
  kind TEXT NOT NULL CHECK (kind IN ('service','water','other')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  amount_kes INTEGER NOT NULL CHECK (amount_kes BETWEEN 1 AND 10000000),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE tenants (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  phone_hash TEXT,
  phone_masked TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','former')),
  created_at INTEGER NOT NULL
);

CREATE TABLE leases (
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES units(id),
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  start_date TEXT NOT NULL,
  end_date TEXT,
  ended_on TEXT,
  due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 28),
  grace_days INTEGER NOT NULL DEFAULT 0 CHECK (grace_days BETWEEN 0 AND 30),
  rent_kes INTEGER NOT NULL CHECK (rent_kes BETWEEN 0 AND 10000000),
  deposit_kes INTEGER NOT NULL DEFAULT 0 CHECK (deposit_kes BETWEEN 0 AND 10000000),
  plan_active INTEGER NOT NULL DEFAULT 0 CHECK (plan_active IN (0,1)),
  plan_note TEXT NOT NULL DEFAULT '' CHECK (length(plan_note) <= 300),
  created_at INTEGER NOT NULL,
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK (ended_on IS NULL OR ended_on >= start_date)
);
CREATE INDEX leases_unit ON leases(unit_id);
CREATE INDEX leases_tenant ON leases(tenant_id);

CREATE TRIGGER leases_no_overlap BEFORE INSERT ON leases
BEGIN
  SELECT RAISE(ABORT, 'lease overlaps another lease on this unit')
  WHERE EXISTS (
    SELECT 1 FROM leases o
    WHERE o.unit_id = NEW.unit_id
      AND o.start_date <= COALESCE(NEW.ended_on, NEW.end_date, '9999-12-31')
      AND NEW.start_date <= COALESCE(o.ended_on, o.end_date, '9999-12-31')
  );
END;

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK (length(username) BETWEEN 2 AND 40),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','agent','caretaker','tenant')),
  pin_hash TEXT NOT NULL,
  tenant_id INTEGER REFERENCES tenants(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at INTEGER NOT NULL,
  CHECK ((role = 'tenant') = (tenant_id IS NOT NULL))
);
CREATE TABLE user_properties (
  user_id INTEGER NOT NULL REFERENCES users(id),
  property_id INTEGER NOT NULL REFERENCES properties(id),
  PRIMARY KEY (user_id, property_id)
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE login_attempts (
  username TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE idempotency_keys (
  key TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (key, scope)
);

CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  lease_id INTEGER NOT NULL REFERENCES leases(id),
  period TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  due_date TEXT NOT NULL,
  total_kes INTEGER NOT NULL CHECK (total_kes > 0),
  UNIQUE (lease_id, period)
);

CREATE TABLE charges (
  id INTEGER PRIMARY KEY,
  lease_id INTEGER NOT NULL REFERENCES leases(id),
  invoice_id INTEGER REFERENCES invoices(id),
  kind TEXT NOT NULL CHECK (kind IN ('rent','service','water','other','late_fee')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  period TEXT NOT NULL,
  amount_kes INTEGER NOT NULL CHECK (amount_kes BETWEEN 1 AND 10000000),
  due_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by INTEGER
);
CREATE INDEX charges_lease ON charges(lease_id, due_date, id);

CREATE TABLE payments (
  id INTEGER PRIMARY KEY,
  receipt_no TEXT NOT NULL UNIQUE,
  lease_id INTEGER NOT NULL REFERENCES leases(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes BETWEEN 1 AND 10000000),
  method TEXT NOT NULL CHECK (method IN ('mpesa_prompt','mpesa_statement','cash','bank','deposit_offset')),
  source_ref TEXT NOT NULL UNIQUE,
  mpesa_receipt TEXT,
  payer_masked TEXT,
  received_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  recorded_by INTEGER,
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200)
);
CREATE UNIQUE INDEX payments_mpesa_receipt ON payments(mpesa_receipt) WHERE mpesa_receipt IS NOT NULL;
CREATE INDEX payments_lease ON payments(lease_id, received_at, id);

CREATE TABLE allocations (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  charge_id INTEGER NOT NULL REFERENCES charges(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  created_at INTEGER NOT NULL
);
CREATE INDEX allocations_charge ON allocations(charge_id);
CREATE INDEX allocations_payment ON allocations(payment_id);

CREATE TRIGGER allocations_within_payment AFTER INSERT ON allocations
BEGIN
  SELECT RAISE(ABORT, 'allocations exceed the payment')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE payment_id = NEW.payment_id)
      > (SELECT amount_kes FROM payments WHERE id = NEW.payment_id);
  SELECT RAISE(ABORT, 'allocations and waivers exceed the charge')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE charge_id = NEW.charge_id)
      + (SELECT COALESCE(SUM(amount_kes),0) FROM waivers WHERE charge_id = NEW.charge_id)
      > (SELECT amount_kes FROM charges WHERE id = NEW.charge_id);
  SELECT RAISE(ABORT, 'payment and charge belong to different leases')
  WHERE (SELECT lease_id FROM payments WHERE id = NEW.payment_id)
     <> (SELECT lease_id FROM charges WHERE id = NEW.charge_id);
END;

CREATE TABLE waivers (
  id INTEGER PRIMARY KEY,
  charge_id INTEGER NOT NULL REFERENCES charges(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  created_by INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TRIGGER waivers_within_charge AFTER INSERT ON waivers
BEGIN
  SELECT RAISE(ABORT, 'allocations and waivers exceed the charge')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE charge_id = NEW.charge_id)
      + (SELECT COALESCE(SUM(amount_kes),0) FROM waivers WHERE charge_id = NEW.charge_id)
      > (SELECT amount_kes FROM charges WHERE id = NEW.charge_id);
END;

CREATE TABLE deposits (
  id INTEGER PRIMARY KEY,
  lease_id INTEGER NOT NULL REFERENCES leases(id),
  kind TEXT NOT NULL CHECK (kind IN ('receipt','deduction','refund')),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  category TEXT CHECK (category IN ('arrears','damage','cleaning','other')),
  reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 300),
  evidence TEXT NOT NULL DEFAULT '[]',
  payment_id INTEGER REFERENCES payments(id),
  source_ref TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  by INTEGER,
  CHECK (kind <> 'deduction' OR (category IS NOT NULL AND length(reason) >= 3))
);
CREATE TRIGGER deposits_never_negative AFTER INSERT ON deposits
BEGIN
  SELECT RAISE(ABORT, 'deposit held would go below zero')
  WHERE (SELECT COALESCE(SUM(CASE WHEN kind = 'receipt' THEN amount_kes ELSE -amount_kes END),0)
         FROM deposits WHERE lease_id = NEW.lease_id) < 0;
END;

CREATE TABLE late_fee_runs (
  id INTEGER PRIMARY KEY,
  run_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by INTEGER,
  property_id INTEGER REFERENCES properties(id),
  total_kes INTEGER NOT NULL,
  item_count INTEGER NOT NULL
);
CREATE TABLE late_fee_items (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES late_fee_runs(id),
  source_charge_id INTEGER NOT NULL UNIQUE REFERENCES charges(id),
  fee_charge_id INTEGER NOT NULL REFERENCES charges(id),
  fee_kes INTEGER NOT NULL CHECK (fee_kes > 0)
);

CREATE TABLE expenses (
  id INTEGER PRIMARY KEY,
  property_id INTEGER NOT NULL REFERENCES properties(id),
  spent_on TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('repairs','utilities','security','cleaning','insurance','other')),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 3 AND 160),
  receipt_text TEXT NOT NULL DEFAULT '' CHECK (length(receipt_text) <= 300),
  amount_kes INTEGER NOT NULL CHECK (amount_kes BETWEEN 1 AND 10000000),
  source_ref TEXT NOT NULL UNIQUE,
  created_by INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE remittances (
  id INTEGER PRIMARY KEY,
  property_id INTEGER NOT NULL REFERENCES properties(id),
  period TEXT NOT NULL,
  collected_kes INTEGER NOT NULL,
  commission_kes INTEGER NOT NULL,
  expenses_kes INTEGER NOT NULL,
  net_kes INTEGER NOT NULL,
  commission_bp INTEGER NOT NULL,
  remitted_on TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (property_id, period),
  CHECK (net_kes = collected_kes - commission_kes - expenses_kes)
);

CREATE TABLE journal_entries (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref_type TEXT NOT NULL,
  ref_id INTEGER NOT NULL,
  memo TEXT NOT NULL DEFAULT '',
  total_kes INTEGER NOT NULL CHECK (total_kes > 0),
  created_by INTEGER
);
CREATE TABLE journal_lines (
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id),
  account TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('D','C')),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  lease_id INTEGER REFERENCES leases(id),
  property_id INTEGER REFERENCES properties(id)
);
CREATE INDEX journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX journal_lines_account ON journal_lines(account);
CREATE TRIGGER journal_lines_within_total AFTER INSERT ON journal_lines
BEGIN
  SELECT RAISE(ABORT, 'journal side exceeds the entry total')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM journal_lines WHERE entry_id = NEW.entry_id AND side = NEW.side)
      > (SELECT total_kes FROM journal_entries WHERE id = NEW.entry_id);
END;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor_id INTEGER,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  request_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX audit_entity ON audit_log(entity, entity_id);

CREATE TABLE imports (
  id INTEGER PRIMARY KEY,
  filename TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  uploaded_by INTEGER,
  at INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  matched INTEGER NOT NULL,
  exceptions INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  skipped INTEGER NOT NULL
);

CREATE TABLE exceptions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('unknown_account','no_account','after_lease_end','gateway_review')),
  import_id INTEGER REFERENCES imports(id),
  source_ref TEXT NOT NULL UNIQUE,
  mpesa_receipt TEXT,
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  paid_at INTEGER NOT NULL,
  account_text TEXT NOT NULL DEFAULT '',
  phone_masked TEXT,
  phone_hash TEXT,
  details TEXT NOT NULL DEFAULT '',
  suggestions TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolution TEXT NOT NULL DEFAULT '',
  payment_id INTEGER REFERENCES payments(id),
  resolved_by INTEGER,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX exceptions_status ON exceptions(status);

CREATE TABLE payment_requests (
  id TEXT PRIMARY KEY,
  lease_id INTEGER NOT NULL REFERENCES leases(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  provider TEXT NOT NULL CHECK (provider IN ('simulator','gateway','sandbox')),
  idem_key TEXT NOT NULL UNIQUE,
  gateway_payment_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('creating','pending','succeeded','failed','cancelled','timed_out','needs_review')),
  flags TEXT NOT NULL DEFAULT '[]',
  result_desc TEXT NOT NULL DEFAULT '',
  receipt TEXT,
  payment_id INTEGER REFERENCES payments(id),
  phone_masked TEXT,
  requested_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_polled_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX payment_requests_lease ON payment_requests(lease_id);
`;

const appendOnlyTriggers = (): string =>
  APPEND_ONLY.map(
    (t) => `
CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;
CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;`,
  ).join('\n');

/** Bump when the schema changes; the browser demo keeps its saved database only for the same version. */
export const SCHEMA_VERSION = 1;

export function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const current = row?.user_version ?? 0;
  if (current >= SCHEMA_VERSION) return;
  db.exec('BEGIN');
  try {
    if (current < 1) {
      db.exec(MIGRATION_1);
      db.exec(appendOnlyTriggers());
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
