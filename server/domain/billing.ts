import { billableDays, invoiceDueDate, prorate } from '../../shared/prorata.ts';
import { currentPeriod } from '../../shared/time.ts';
import { all, get, insert, tx } from '../db/core.ts';
import { conflict, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { createCharge, settleLease, type ChargeKind } from './ledger.ts';
import { assertLease, assertProperty } from './scope.ts';

export interface InvoiceLine {
  kind: ChargeKind;
  label: string;
  amount: number;
}

export interface InvoicePlan {
  leaseId: number;
  unitCode: string;
  tenantName: string;
  propertyId: number;
  propertyName: string;
  dueDate: string;
  days: number;
  daysInMonth: number;
  lines: InvoiceLine[];
  total: number;
}

export interface RunPreview {
  period: string;
  items: InvoicePlan[];
  /** Leases that already have an invoice for this month: nothing will be done for them. */
  alreadyInvoiced: number;
  total: number;
}

interface LeaseRow {
  id: number;
  unit_id: number;
  start_date: string;
  end_date: string | null;
  ended_on: string | null;
  due_day: number;
  rent_kes: number;
  unit_code: string;
  tenant_name: string;
  property_id: number;
  property_name: string;
}

/** Work out, without writing anything, what a monthly run would create. */
export function previewRun(ctx: Ctx, period: string, propertyId?: number): RunPreview {
  if (period > currentPeriod(ctx.now()))
    throw unprocessable('You can only invoice the current month or an earlier one.', 'period');
  if (propertyId !== undefined) assertProperty(ctx, propertyId);
  const leases = all<LeaseRow>(
    ctx.db,
    `SELECT l.id, l.unit_id, l.start_date, l.end_date, l.ended_on, l.due_day, l.rent_kes,
            u.code AS unit_code, t.name AS tenant_name, p.id AS property_id, p.name AS property_name
       FROM leases l JOIN units u ON u.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id JOIN properties p ON p.id = u.property_id
      WHERE (? IS NULL OR p.id = ?) ORDER BY p.id, u.code`,
    propertyId ?? null,
    propertyId ?? null,
  );
  const items: InvoicePlan[] = [];
  let alreadyInvoiced = 0;
  for (const l of leases) {
    const b = billableDays(period, l.start_date, l.ended_on ?? l.end_date);
    if (b.days === 0) continue;
    if (get(ctx.db, 'SELECT id FROM invoices WHERE lease_id = ? AND period = ?', l.id, period)) {
      alreadyInvoiced += 1;
      continue;
    }
    const lines: InvoiceLine[] = [];
    const rent = prorate(l.rent_kes, b.days, b.daysInMonth);
    if (rent > 0)
      lines.push({
        kind: 'rent',
        label: b.days < b.daysInMonth ? `Rent (${b.days} of ${b.daysInMonth} days)` : 'Rent',
        amount: rent,
      });
    for (const c of all<{ kind: ChargeKind; label: string; amount_kes: number }>(
      ctx.db,
      'SELECT kind, label, amount_kes FROM unit_charges WHERE unit_id = ? AND active = 1 ORDER BY id',
      l.unit_id,
    )) {
      const amount = prorate(c.amount_kes, b.days, b.daysInMonth);
      if (amount > 0) lines.push({ kind: c.kind, label: c.label, amount });
    }
    if (lines.length === 0) continue;
    items.push({
      leaseId: l.id,
      unitCode: l.unit_code,
      tenantName: l.tenant_name,
      propertyId: l.property_id,
      propertyName: l.property_name,
      dueDate: invoiceDueDate(period, l.due_day, l.start_date),
      days: b.days,
      daysInMonth: b.daysInMonth,
      lines,
      total: lines.reduce((s, x) => s + x.amount, 0),
    });
  }
  return { period, items, alreadyInvoiced, total: items.reduce((s, x) => s + x.total, 0) };
}

export interface RunResult {
  period: string;
  invoices: number;
  total: number;
}

/**
 * Create the invoices the preview showed. The caller states how many invoices and what total it
 * confirmed; if the data has changed since, the run is refused instead of creating something the
 * landlord did not see. Running it again for the same month creates nothing.
 */
export function applyRun(
  ctx: Ctx,
  period: string,
  expect: { count: number; total: number },
  propertyId?: number,
): RunResult {
  return tx(ctx.db, () => {
    const preview = previewRun(ctx, period, propertyId);
    if (preview.items.length !== expect.count || preview.total !== expect.total) {
      throw conflict(
        'Things changed since you looked. Review the run again before confirming.',
        'stale_preview',
      );
    }
    for (const it of preview.items) {
      const invoiceId = insert(
        ctx.db,
        `INSERT INTO invoices (number, lease_id, period, issued_at, due_date, total_kes) VALUES (?,?,?,?,?,?)`,
        `INV-${period}-${it.unitCode}`,
        it.leaseId,
        period,
        ctx.now(),
        it.dueDate,
        it.total,
      );
      for (const line of it.lines) {
        createCharge(ctx, {
          leaseId: it.leaseId,
          kind: line.kind,
          label: line.label,
          period,
          amount: line.amount,
          dueDate: it.dueDate,
          invoiceId,
        });
      }
      settleLease(ctx, it.leaseId);
    }
    audit(ctx, 'billing.run', 'period', period, {
      invoices: preview.items.length,
      total: preview.total,
      propertyId: propertyId ?? null,
    });
    return { period, invoices: preview.items.length, total: preview.total };
  });
}

export interface OneOffCharge {
  leaseId: number;
  kind: 'service' | 'water' | 'other';
  label: string;
  period: string;
  amount: number;
  dueDate: string;
}

/** A one-off charge such as a water bill. Any credit already on the lease is applied to it. */
export function addOneOffCharge(ctx: Ctx, c: OneOffCharge): number {
  return tx(ctx.db, () => {
    assertLease(ctx, c.leaseId);
    const id = createCharge(ctx, { ...c });
    audit(ctx, 'charge.add', 'charge', id, {
      leaseId: c.leaseId,
      kind: c.kind,
      amount: c.amount,
      period: c.period,
    });
    settleLease(ctx, c.leaseId);
    return id;
  });
}
