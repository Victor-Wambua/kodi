import { ACCOUNTS, INCOME_FOR_KIND } from '../../shared/accounts.ts';
import { settle, type Allocation, type OpenCharge } from '../../shared/allocation.ts';
import { isPositiveKes } from '../../shared/money.ts';
import { all, get, insert, scalar, tx } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { post } from './journal.ts';

export type ChargeKind = 'rent' | 'service' | 'water' | 'other' | 'late_fee';
export type PaymentMethod = 'mpesa_prompt' | 'mpesa_statement' | 'cash' | 'bank' | 'deposit_offset';

export interface PaymentRow {
  id: number;
  receipt_no: string;
  lease_id: number;
  amount_kes: number;
  method: PaymentMethod;
  source_ref: string;
  mpesa_receipt: string | null;
  payer_masked: string | null;
  received_at: number;
  recorded_at: number;
  recorded_by: number | null;
  note: string;
}

export interface ChargeRow {
  id: number;
  lease_id: number;
  invoice_id: number | null;
  kind: ChargeKind;
  label: string;
  period: string;
  amount_kes: number;
  due_date: string;
  created_at: number;
}

export interface OpenChargeRow extends OpenCharge {
  kind: ChargeKind;
  label: string;
  period: string;
  amount: number;
}

/** Property id of a lease, for tagging journal lines so reports can be cut per property. */
export function propertyOfLease(db: Db, leaseId: number): number {
  const row = get<{ property_id: number }>(
    db,
    `SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?`,
    leaseId,
  );
  if (!row) throw notFound('That lease does not exist.');
  return row.property_id;
}

const OUTSTANDING_SQL = `c.amount_kes
  - COALESCE((SELECT SUM(a.amount_kes) FROM allocations a WHERE a.charge_id = c.id), 0)
  - COALESCE((SELECT SUM(w.amount_kes) FROM waivers w WHERE w.charge_id = c.id), 0)`;

/** Charges on a lease that still owe something, with what they still owe. */
export function openCharges(db: Db, leaseId: number): OpenChargeRow[] {
  return all<{
    id: number;
    due_date: string;
    kind: ChargeKind;
    label: string;
    period: string;
    amount_kes: number;
    outstanding: number;
  }>(
    db,
    `SELECT c.id, c.due_date, c.kind, c.label, c.period, c.amount_kes, ${OUTSTANDING_SQL} AS outstanding
       FROM charges c WHERE c.lease_id = ? ORDER BY c.due_date, c.id`,
    leaseId,
  )
    .filter((r) => r.outstanding > 0)
    .map((r) => ({
      id: r.id,
      dueDate: r.due_date,
      kind: r.kind,
      label: r.label,
      period: r.period,
      amount: r.amount_kes,
      outstanding: r.outstanding,
    }));
}

export interface AvailablePaymentRow {
  id: number;
  receivedAt: number;
  available: number;
}

export function availablePayments(db: Db, leaseId: number): AvailablePaymentRow[] {
  return all<{ id: number; received_at: number; available: number }>(
    db,
    `SELECT p.id, p.received_at,
            p.amount_kes - COALESCE((SELECT SUM(a.amount_kes) FROM allocations a WHERE a.payment_id = p.id), 0) AS available
       FROM payments p WHERE p.lease_id = ? ORDER BY p.received_at, p.id`,
    leaseId,
  )
    .filter((r) => r.available > 0)
    .map((r) => ({ id: r.id, receivedAt: r.received_at, available: r.available }));
}

export interface LeaseBalance {
  charged: number;
  allocated: number;
  waived: number;
  paid: number;
  /** charges - allocations - waivers */
  outstanding: number;
  /** payments - allocations */
  credit: number;
}

export function leaseBalance(db: Db, leaseId: number): LeaseBalance {
  const charged = scalar<number>(
    db,
    `SELECT COALESCE(SUM(amount_kes),0) FROM charges WHERE lease_id = ?`,
    [leaseId],
    0,
  );
  const allocated = scalar<number>(
    db,
    `SELECT COALESCE(SUM(a.amount_kes),0) FROM allocations a JOIN charges c ON c.id = a.charge_id WHERE c.lease_id = ?`,
    [leaseId],
    0,
  );
  const waived = scalar<number>(
    db,
    `SELECT COALESCE(SUM(w.amount_kes),0) FROM waivers w JOIN charges c ON c.id = w.charge_id WHERE c.lease_id = ?`,
    [leaseId],
    0,
  );
  const paid = scalar<number>(
    db,
    `SELECT COALESCE(SUM(amount_kes),0) FROM payments WHERE lease_id = ?`,
    [leaseId],
    0,
  );
  return {
    charged,
    allocated,
    waived,
    paid,
    outstanding: charged - allocated - waived,
    credit: paid - allocated,
  };
}

export interface NewCharge {
  leaseId: number;
  kind: ChargeKind;
  label: string;
  period: string;
  amount: number;
  dueDate: string;
  invoiceId?: number | null;
}

/** Add one charge and its journal entry (money owed: debit receivable, credit the income account). */
export function createCharge(ctx: Ctx, c: NewCharge): number {
  if (!isPositiveKes(c.amount))
    throw unprocessable('A charge must be a positive whole number of shillings.', 'amount');
  const propertyId = propertyOfLease(ctx.db, c.leaseId);
  const id = insert(
    ctx.db,
    `INSERT INTO charges (lease_id, invoice_id, kind, label, period, amount_kes, due_date, created_at, created_by)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    c.leaseId,
    c.invoiceId ?? null,
    c.kind,
    c.label,
    c.period,
    c.amount,
    c.dueDate,
    ctx.now(),
    ctx.actor.id,
  );
  post(ctx, {
    kind: 'charge',
    refType: 'charge',
    refId: id,
    memo: `${c.label} ${c.period}`,
    lines: [
      { account: ACCOUNTS.receivable, side: 'D', amount: c.amount, leaseId: c.leaseId, propertyId },
      {
        account: INCOME_FOR_KIND[c.kind],
        side: 'C',
        amount: c.amount,
        leaseId: c.leaseId,
        propertyId,
      },
    ],
  });
  return id;
}

/**
 * Apply every unapplied payment on a lease to every open charge, oldest first (`shared/allocation.ts`),
 * and post each allocation to the journal. Safe to call at any time: with nothing to apply it does nothing.
 */
export function settleLease(ctx: Ctx, leaseId: number): Allocation[] {
  return tx(ctx.db, () => {
    const result = settle(openCharges(ctx.db, leaseId), availablePayments(ctx.db, leaseId));
    if (result.allocations.length === 0) return [];
    const propertyId = propertyOfLease(ctx.db, leaseId);
    for (const a of result.allocations) {
      const id = insert(
        ctx.db,
        `INSERT INTO allocations (payment_id, charge_id, amount_kes, created_at) VALUES (?,?,?,?)`,
        a.paymentId,
        a.chargeId,
        a.amount,
        ctx.now(),
      );
      post(ctx, {
        kind: 'allocation',
        refType: 'allocation',
        refId: id,
        lines: [
          { account: ACCOUNTS.credits, side: 'D', amount: a.amount, leaseId, propertyId },
          { account: ACCOUNTS.receivable, side: 'C', amount: a.amount, leaseId, propertyId },
        ],
      });
    }
    return result.allocations;
  });
}

export interface NewPayment {
  leaseId: number;
  amount: number;
  method: PaymentMethod;
  /** Unique across all payments: `gw:<gateway id>`, `st:<statement receipt>`, `cash:<idempotency key>` ... */
  sourceRef: string;
  mpesaReceipt?: string | null;
  payerMasked?: string | null;
  receivedAt: number;
  note?: string;
}

export interface RecordedPayment {
  payment: PaymentRow;
  /** True when this exact source (or M-Pesa receipt) was already recorded: nothing new was written. */
  alreadyRecorded: boolean;
  allocations: Allocation[];
}

const PAYMENT_COLUMNS = `id, receipt_no, lease_id, amount_kes, method, source_ref, mpesa_receipt, payer_masked,
  received_at, recorded_at, recorded_by, note`;

export const paymentBySource = (db: Db, sourceRef: string): PaymentRow | undefined =>
  get<PaymentRow>(db, `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE source_ref = ?`, sourceRef);

export const paymentByMpesaReceipt = (db: Db, receipt: string): PaymentRow | undefined =>
  get<PaymentRow>(db, `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE mpesa_receipt = ?`, receipt);

export const paymentById = (db: Db, id: number): PaymentRow | undefined =>
  get<PaymentRow>(db, `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = ?`, id);

/**
 * Record money received, exactly once. A repeat of the same source reference, or of an M-Pesa
 * receipt already on file, returns the original payment and writes nothing. New money is posted
 * (debit cash, or the deposit liability for a deposit offset; credit tenant credits) and then
 * applied to what the lease owes, oldest charge first.
 */
export function recordPayment(ctx: Ctx, p: NewPayment): RecordedPayment {
  if (!isPositiveKes(p.amount))
    throw unprocessable('A payment must be a positive whole number of shillings.', 'amount');
  return tx(ctx.db, () => {
    const existing =
      paymentBySource(ctx.db, p.sourceRef) ??
      (p.mpesaReceipt ? paymentByMpesaReceipt(ctx.db, p.mpesaReceipt) : undefined);
    if (existing) return { payment: existing, alreadyRecorded: true, allocations: [] };
    const lease = get<{ id: number }>(ctx.db, `SELECT id FROM leases WHERE id = ?`, p.leaseId);
    if (!lease) throw notFound('That lease does not exist.');
    const propertyId = propertyOfLease(ctx.db, p.leaseId);
    const next = scalar<number>(ctx.db, `SELECT COALESCE(MAX(id),0) + 1 FROM payments`, [], 1);
    const receiptNo = `RCT-${String(next).padStart(5, '0')}`;
    const id = insert(
      ctx.db,
      `INSERT INTO payments (id, receipt_no, lease_id, amount_kes, method, source_ref, mpesa_receipt, payer_masked,
                             received_at, recorded_at, recorded_by, note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      next,
      receiptNo,
      p.leaseId,
      p.amount,
      p.method,
      p.sourceRef,
      p.mpesaReceipt ?? null,
      p.payerMasked ?? null,
      p.receivedAt,
      ctx.now(),
      ctx.actor.id,
      p.note ?? '',
    );
    post(ctx, {
      kind: 'payment',
      refType: 'payment',
      refId: id,
      memo: `${receiptNo} ${p.method}`,
      lines: [
        {
          account: p.method === 'deposit_offset' ? ACCOUNTS.deposits : ACCOUNTS.cash,
          side: 'D',
          amount: p.amount,
          leaseId: p.leaseId,
          propertyId,
        },
        { account: ACCOUNTS.credits, side: 'C', amount: p.amount, leaseId: p.leaseId, propertyId },
      ],
    });
    audit(ctx, 'payment.record', 'payment', id, {
      leaseId: p.leaseId,
      amount: p.amount,
      method: p.method,
      receipt: receiptNo,
      mpesaReceipt: p.mpesaReceipt ?? null,
    });
    const allocations = settleLease(ctx, p.leaseId);
    const payment = paymentById(ctx.db, id) as PaymentRow;
    return { payment, alreadyRecorded: false, allocations };
  });
}

/** Forgive part or all of what a charge still owes. Needs a reason; recorded as a waiver, never an edit. */
export function waiveCharge(ctx: Ctx, chargeId: number, amount: number, reason: string): number {
  if (!isPositiveKes(amount)) throw unprocessable('Enter a whole number of shillings.', 'amount');
  return tx(ctx.db, () => {
    const charge = get<ChargeRow & { outstanding: number }>(
      ctx.db,
      `SELECT c.id, c.lease_id, c.kind, c.label, c.period, ${OUTSTANDING_SQL} AS outstanding FROM charges c WHERE c.id = ?`,
      chargeId,
    );
    if (!charge) throw notFound('That charge does not exist.');
    if (amount > charge.outstanding) {
      throw conflict(
        `Only KES ${charge.outstanding.toLocaleString('en-KE')} is still owed on this charge.`,
        'exceeds_outstanding',
      );
    }
    const id = insert(
      ctx.db,
      `INSERT INTO waivers (charge_id, amount_kes, reason, created_by, created_at) VALUES (?,?,?,?,?)`,
      chargeId,
      amount,
      reason,
      ctx.actor.id,
      ctx.now(),
    );
    const propertyId = propertyOfLease(ctx.db, charge.lease_id);
    post(ctx, {
      kind: 'waiver',
      refType: 'waiver',
      refId: id,
      memo: reason,
      lines: [
        { account: ACCOUNTS.waivers, side: 'D', amount, leaseId: charge.lease_id, propertyId },
        { account: ACCOUNTS.receivable, side: 'C', amount, leaseId: charge.lease_id, propertyId },
      ],
    });
    audit(ctx, 'charge.waive', 'charge', chargeId, { waiverId: id, amount, reason });
    return id;
  });
}
