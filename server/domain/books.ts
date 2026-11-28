import { ACCOUNTS } from '../../shared/accounts.ts';
import { all, scalar } from '../db/core.ts';
import type { Db } from '../db/core.ts';

export interface BooksReport {
  ok: boolean;
  problems: string[];
  debitTotal: number;
  creditTotal: number;
}

const n = (db: Db, sql: string, params: (string | number)[] = []) =>
  scalar<number>(db, sql, params, 0);

/**
 * The books check: every rule a ledger of rent has to satisfy, computed independently from the
 * sub-ledgers (charges, payments, allocations, waivers, deposits) and from the journal, and
 * compared. A non-empty `problems` list means something wrote around the domain code.
 */
export function verifyBooks(db: Db): BooksReport {
  const problems: string[] = [];

  const unbalanced = all<{ id: number; d: number; c: number; total: number }>(
    db,
    `SELECT e.id, e.total_kes AS total,
            COALESCE(SUM(CASE WHEN l.side='D' THEN l.amount_kes END),0) AS d,
            COALESCE(SUM(CASE WHEN l.side='C' THEN l.amount_kes END),0) AS c
       FROM journal_entries e LEFT JOIN journal_lines l ON l.entry_id = e.id
      GROUP BY e.id HAVING d <> c OR d <> e.total_kes`,
  );
  for (const u of unbalanced)
    problems.push(`journal entry ${u.id} does not balance (D ${u.d}, C ${u.c}, total ${u.total})`);

  const debitTotal = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM journal_lines WHERE side='D'`);
  const creditTotal = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM journal_lines WHERE side='C'`);
  if (debitTotal !== creditTotal)
    problems.push(`trial balance differs: debits ${debitTotal}, credits ${creditTotal}`);

  const net = (account: string) =>
    n(
      db,
      `SELECT COALESCE(SUM(CASE WHEN side='D' THEN amount_kes ELSE -amount_kes END),0) FROM journal_lines WHERE account = ?`,
      [account],
    );

  const charged = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM charges`);
  const allocated = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM allocations`);
  const waived = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM waivers`);
  const paid = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM payments`);

  if (net(ACCOUNTS.receivable) !== charged - allocated - waived) {
    problems.push(
      `receivable ${net(ACCOUNTS.receivable)} differs from charges - allocations - waivers ${charged - allocated - waived}`,
    );
  }
  if (-net(ACCOUNTS.credits) !== paid - allocated) {
    problems.push(
      `tenant credits ${-net(ACCOUNTS.credits)} differ from payments - allocations ${paid - allocated}`,
    );
  }

  const dep = (kind: string) =>
    n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM deposits WHERE kind = ?`, [kind]);
  const held = dep('receipt') - dep('deduction') - dep('refund');
  if (-net(ACCOUNTS.deposits) !== held)
    problems.push(
      `deposits held ${-net(ACCOUNTS.deposits)} differ from receipts - deductions - refunds ${held}`,
    );

  const offsets = n(
    db,
    `SELECT COALESCE(SUM(amount_kes),0) FROM payments WHERE method = 'deposit_offset'`,
  );
  const expenses = n(db, `SELECT COALESCE(SUM(amount_kes),0) FROM expenses`);
  const remitted = n(db, `SELECT COALESCE(SUM(net_kes + commission_kes),0) FROM remittances`);
  const expectedCash = paid - offsets + dep('receipt') - dep('refund') - expenses - remitted;
  if (net(ACCOUNTS.cash) !== expectedCash)
    problems.push(`cash ${net(ACCOUNTS.cash)} differs from the sub-ledgers ${expectedCash}`);

  const overPaid = all<{ id: number }>(
    db,
    `SELECT p.id FROM payments p WHERE p.amount_kes < COALESCE((SELECT SUM(amount_kes) FROM allocations a WHERE a.payment_id = p.id),0)`,
  );
  for (const p of overPaid) problems.push(`payment ${p.id} is over-allocated`);

  const overCharged = all<{ id: number }>(
    db,
    `SELECT c.id FROM charges c WHERE c.amount_kes < COALESCE((SELECT SUM(amount_kes) FROM allocations a WHERE a.charge_id = c.id),0)
                                                  + COALESCE((SELECT SUM(amount_kes) FROM waivers w WHERE w.charge_id = c.id),0)`,
  );
  for (const c of overCharged) problems.push(`charge ${c.id} is over-settled`);

  // After settling, money waiting and money owed never coexist on one lease.
  const both = all<{ lease_id: number }>(
    db,
    `SELECT l.id AS lease_id FROM leases l
      WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM payments WHERE lease_id = l.id)
          - (SELECT COALESCE(SUM(a.amount_kes),0) FROM allocations a JOIN payments p ON p.id = a.payment_id WHERE p.lease_id = l.id) > 0
        AND (SELECT COALESCE(SUM(amount_kes),0) FROM charges WHERE lease_id = l.id)
          - (SELECT COALESCE(SUM(a.amount_kes),0) FROM allocations a JOIN charges c ON c.id = a.charge_id WHERE c.lease_id = l.id)
          - (SELECT COALESCE(SUM(w.amount_kes),0) FROM waivers w JOIN charges c ON c.id = w.charge_id WHERE c.lease_id = l.id) > 0`,
  );
  for (const b of both)
    problems.push(`lease ${b.lease_id} has both unapplied credit and an unpaid balance`);

  return { ok: problems.length === 0, problems, debitTotal, creditTotal };
}
