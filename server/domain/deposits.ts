import { ACCOUNTS } from '../../shared/accounts.ts';
import { isPositiveKes } from '../../shared/money.ts';
import { nairobiDate } from '../../shared/time.ts';
import { all, get, insert, scalar, tx } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { leaseBalance, propertyOfLease, recordPayment } from './ledger.ts';
import { post } from './journal.ts';
import { assertLease } from './scope.ts';

export interface DepositSummary {
  requiredKes: number;
  receivedKes: number;
  deductedKes: number;
  refundedKes: number;
  heldKes: number;
}

export function depositSummary(db: Db, leaseId: number): DepositSummary {
  const lease = get<{ deposit_kes: number }>(
    db,
    'SELECT deposit_kes FROM leases WHERE id = ?',
    leaseId,
  );
  if (!lease) throw notFound('That lease does not exist.');
  const sum = (kind: string) =>
    scalar<number>(
      db,
      `SELECT COALESCE(SUM(amount_kes),0) FROM deposits WHERE lease_id = ? AND kind = ?`,
      [leaseId, kind],
      0,
    );
  const receivedKes = sum('receipt');
  const deductedKes = sum('deduction');
  const refundedKes = sum('refund');
  return {
    requiredKes: lease.deposit_kes,
    receivedKes,
    deductedKes,
    refundedKes,
    heldKes: receivedKes - deductedKes - refundedKes,
  };
}

const leaseEnded = (ctx: Ctx, leaseId: number): boolean => {
  const l = get<{ ended: string | null }>(
    ctx.db,
    `SELECT COALESCE(ended_on, end_date) AS ended FROM leases WHERE id = ?`,
    leaseId,
  );
  return !!l?.ended && l.ended < nairobiDate(ctx.now());
};

export interface DepositEntryRow {
  id: number;
  kind: 'receipt' | 'deduction' | 'refund';
  amount_kes: number;
  category: string | null;
  reason: string;
  evidence: string;
  at: number;
}

export const depositEntries = (db: Db, leaseId: number): DepositEntryRow[] =>
  all<DepositEntryRow>(
    db,
    'SELECT id, kind, amount_kes, category, reason, evidence, at FROM deposits WHERE lease_id = ? ORDER BY id',
    leaseId,
  );

export interface ReceiveInput {
  leaseId: number;
  amount: number;
  /** Client idempotency key or the M-Pesa receipt: a repeat records nothing. */
  reference: string;
  note: string;
}

export function receiveDeposit(
  ctx: Ctx,
  i: ReceiveInput,
): { id: number; alreadyRecorded: boolean } {
  return tx(ctx.db, () => {
    assertLease(ctx, i.leaseId);
    const ref = `dep-in:${i.reference}`;
    const existing = get<{ id: number }>(
      ctx.db,
      'SELECT id FROM deposits WHERE source_ref = ?',
      ref,
    );
    if (existing) return { id: existing.id, alreadyRecorded: true };
    const s = depositSummary(ctx.db, i.leaseId);
    if (s.receivedKes + i.amount > s.requiredKes) {
      throw conflict(
        `The deposit for this lease is KES ${s.requiredKes.toLocaleString('en-KE')} and KES ${s.receivedKes.toLocaleString('en-KE')} is already received.`,
        'deposit_exceeds_required',
      );
    }
    const id = insert(
      ctx.db,
      `INSERT INTO deposits (lease_id, kind, amount_kes, reason, source_ref, at, by) VALUES (?,?,?,?,?,?,?)`,
      i.leaseId,
      'receipt',
      i.amount,
      i.note,
      ref,
      ctx.now(),
      ctx.actor.id,
    );
    const propertyId = propertyOfLease(ctx.db, i.leaseId);
    post(ctx, {
      kind: 'deposit_receipt',
      refType: 'deposit',
      refId: id,
      lines: [
        { account: ACCOUNTS.cash, side: 'D', amount: i.amount, leaseId: i.leaseId, propertyId },
        { account: ACCOUNTS.deposits, side: 'C', amount: i.amount, leaseId: i.leaseId, propertyId },
      ],
    });
    audit(ctx, 'deposit.receive', 'deposit', id, { leaseId: i.leaseId, amount: i.amount });
    return { id, alreadyRecorded: false };
  });
}

export interface DeductInput {
  leaseId: number;
  category: 'arrears' | 'damage' | 'cleaning' | 'other';
  reason: string;
  /** What the money was kept for, line by line. They add up to the amount kept. */
  items: { description: string; amount: number }[];
  reference: string;
}

/**
 * Keep part of a deposit. Needs a reason and itemised evidence; only after the lease has ended.
 * Money kept for arrears is applied to what the tenant owes (oldest first); money kept for damage
 * or cleaning becomes income. Either way the deposit liability falls by exactly the amount.
 */
export function deductDeposit(
  ctx: Ctx,
  i: DeductInput,
): { id: number; amount: number; alreadyRecorded: boolean } {
  if (i.items.length < 1 || i.items.length > 12)
    throw unprocessable('List between 1 and 12 items.', 'items');
  for (const it of i.items) {
    if (!isPositiveKes(it.amount))
      throw unprocessable('Each item needs a whole-shilling amount.', 'items');
    if (it.description.trim().length < 3)
      throw unprocessable('Each item needs a description.', 'items');
  }
  const amount = i.items.reduce((s, x) => s + x.amount, 0);
  return tx(ctx.db, () => {
    assertLease(ctx, i.leaseId);
    const ref = `dep-out:${i.reference}`;
    const existing = get<{ id: number; amount_kes: number }>(
      ctx.db,
      'SELECT id, amount_kes FROM deposits WHERE source_ref = ?',
      ref,
    );
    if (existing) return { id: existing.id, amount: existing.amount_kes, alreadyRecorded: true };
    if (!leaseEnded(ctx, i.leaseId))
      throw conflict(
        'A deposit can only be deducted from after the lease has ended.',
        'lease_not_ended',
      );
    const s = depositSummary(ctx.db, i.leaseId);
    if (amount > s.heldKes)
      throw conflict(
        `Only KES ${s.heldKes.toLocaleString('en-KE')} of the deposit is held.`,
        'exceeds_held',
      );
    let paymentId: number | null = null;
    if (i.category === 'arrears') {
      const owed = leaseBalance(ctx.db, i.leaseId).outstanding;
      if (amount > owed)
        throw conflict(
          `The tenant owes KES ${owed.toLocaleString('en-KE')}, which is less than the amount you are keeping.`,
          'exceeds_owed',
        );
      paymentId = recordPayment(ctx, {
        leaseId: i.leaseId,
        amount,
        method: 'deposit_offset',
        sourceRef: `dep-offset:${i.reference}`,
        receivedAt: ctx.now(),
        note: 'Deposit kept for arrears',
      }).payment.id;
    }
    const id = insert(
      ctx.db,
      `INSERT INTO deposits (lease_id, kind, amount_kes, category, reason, evidence, payment_id, source_ref, at, by)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      i.leaseId,
      'deduction',
      amount,
      i.category,
      i.reason,
      JSON.stringify(i.items),
      paymentId,
      ref,
      ctx.now(),
      ctx.actor.id,
    );
    if (i.category !== 'arrears') {
      const propertyId = propertyOfLease(ctx.db, i.leaseId);
      post(ctx, {
        kind: 'deposit_deduction',
        refType: 'deposit',
        refId: id,
        memo: i.reason,
        lines: [
          { account: ACCOUNTS.deposits, side: 'D', amount, leaseId: i.leaseId, propertyId },
          { account: ACCOUNTS.otherIncome, side: 'C', amount, leaseId: i.leaseId, propertyId },
        ],
      });
    }
    audit(ctx, 'deposit.deduct', 'deposit', id, {
      leaseId: i.leaseId,
      amount,
      category: i.category,
      reason: i.reason,
      items: i.items,
    });
    return { id, amount, alreadyRecorded: false };
  });
}

export interface RefundInput {
  leaseId: number;
  amount: number;
  reference: string;
  note: string;
}

/** Hand back what is still held. A new entry after the lease has ended; nothing earlier is changed. */
export function refundDeposit(ctx: Ctx, i: RefundInput): { id: number; alreadyRecorded: boolean } {
  return tx(ctx.db, () => {
    assertLease(ctx, i.leaseId);
    const ref = `dep-refund:${i.reference}`;
    const existing = get<{ id: number }>(
      ctx.db,
      'SELECT id FROM deposits WHERE source_ref = ?',
      ref,
    );
    if (existing) return { id: existing.id, alreadyRecorded: true };
    if (!leaseEnded(ctx, i.leaseId))
      throw conflict(
        'A deposit can only be refunded after the lease has ended.',
        'lease_not_ended',
      );
    const s = depositSummary(ctx.db, i.leaseId);
    if (i.amount > s.heldKes)
      throw conflict(
        `Only KES ${s.heldKes.toLocaleString('en-KE')} of the deposit is held.`,
        'exceeds_held',
      );
    const id = insert(
      ctx.db,
      `INSERT INTO deposits (lease_id, kind, amount_kes, reason, source_ref, at, by) VALUES (?,?,?,?,?,?,?)`,
      i.leaseId,
      'refund',
      i.amount,
      i.note,
      ref,
      ctx.now(),
      ctx.actor.id,
    );
    const propertyId = propertyOfLease(ctx.db, i.leaseId);
    post(ctx, {
      kind: 'deposit_refund',
      refType: 'deposit',
      refId: id,
      lines: [
        { account: ACCOUNTS.deposits, side: 'D', amount: i.amount, leaseId: i.leaseId, propertyId },
        { account: ACCOUNTS.cash, side: 'C', amount: i.amount, leaseId: i.leaseId, propertyId },
      ],
    });
    audit(ctx, 'deposit.refund', 'deposit', id, { leaseId: i.leaseId, amount: i.amount });
    return { id, alreadyRecorded: false };
  });
}
