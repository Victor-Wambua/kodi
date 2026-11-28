import { lateFeeFor, isLateFeeEligible, type LateFeePolicy } from '../../shared/lateFee.ts';
import { daysPastDue } from '../../shared/ageing.ts';
import { currentPeriod, nairobiDate } from '../../shared/time.ts';
import { all, insert, tx } from '../db/core.ts';
import { conflict, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { createCharge, openCharges, settleLease } from './ledger.ts';
import { assertProperty } from './scope.ts';

export interface LateFeeItem {
  sourceChargeId: number;
  leaseId: number;
  unitCode: string;
  tenantName: string;
  propertyId: number;
  label: string;
  period: string;
  dueDate: string;
  daysPastDue: number;
  outstanding: number;
  fee: number;
}

export interface LateFeePreview {
  runDate: string;
  items: LateFeeItem[];
  total: number;
  /** Leases left out because they are on an agreed payment plan. */
  onPlan: number;
}

interface LeaseRow {
  id: number;
  grace_days: number;
  plan_active: number;
  unit_code: string;
  tenant_name: string;
  property_id: number;
  late_fee_mode: LateFeePolicy['mode'];
  late_fee_flat_kes: number;
  late_fee_percent_bp: number;
  late_fee_cap_kes: number;
}

/** What a late-fee run would charge today. Writes nothing. One fee per overdue charge, ever. */
export function previewLateFees(ctx: Ctx, propertyId?: number): LateFeePreview {
  if (propertyId !== undefined) assertProperty(ctx, propertyId);
  const runDate = nairobiDate(ctx.now());
  const leases = all<LeaseRow>(
    ctx.db,
    `SELECT l.id, l.grace_days, l.plan_active, u.code AS unit_code, t.name AS tenant_name, p.id AS property_id,
            p.late_fee_mode, p.late_fee_flat_kes, p.late_fee_percent_bp, p.late_fee_cap_kes
       FROM leases l JOIN units u ON u.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id JOIN properties p ON p.id = u.property_id
      WHERE l.start_date <= ? AND COALESCE(l.ended_on, l.end_date, '9999-12-31') >= ?
        AND p.late_fee_mode <> 'none' AND (? IS NULL OR p.id = ?)
      ORDER BY p.id, u.code`,
    runDate,
    runDate,
    propertyId ?? null,
    propertyId ?? null,
  );
  const feed = new Set(
    all<{ source_charge_id: number }>(ctx.db, 'SELECT source_charge_id FROM late_fee_items').map(
      (r) => r.source_charge_id,
    ),
  );
  const items: LateFeeItem[] = [];
  let onPlan = 0;
  for (const l of leases) {
    if (l.plan_active === 1) {
      onPlan += 1;
      continue;
    }
    const policy: LateFeePolicy = {
      mode: l.late_fee_mode,
      flatKes: l.late_fee_flat_kes,
      percentBp: l.late_fee_percent_bp,
      capKes: l.late_fee_cap_kes,
    };
    for (const c of openCharges(ctx.db, l.id)) {
      if (feed.has(c.id) || !isLateFeeEligible(c, l.grace_days, runDate)) continue;
      const fee = lateFeeFor(policy, c.outstanding);
      if (fee < 1) continue;
      items.push({
        sourceChargeId: c.id,
        leaseId: l.id,
        unitCode: l.unit_code,
        tenantName: l.tenant_name,
        propertyId: l.property_id,
        label: c.label,
        period: c.period,
        dueDate: c.dueDate,
        daysPastDue: daysPastDue(c.dueDate, runDate),
        outstanding: c.outstanding,
        fee,
      });
    }
  }
  return { runDate, items, total: items.reduce((s, i) => s + i.fee, 0), onPlan };
}

export interface LateFeeResult {
  runId: number;
  applied: number;
  total: number;
}

/**
 * Charge the fees the landlord ticked. Each id must still be in a fresh preview, and the total the
 * landlord confirmed must match, so nothing is charged that was not on the screen.
 */
export function applyLateFees(
  ctx: Ctx,
  input: { chargeIds: number[]; expectTotal: number; propertyId?: number },
): LateFeeResult {
  if (input.chargeIds.length === 0)
    throw unprocessable('Tick at least one fee to charge.', 'chargeIds');
  return tx(ctx.db, () => {
    const preview = previewLateFees(ctx, input.propertyId);
    const byId = new Map(preview.items.map((i) => [i.sourceChargeId, i]));
    const chosen = [...new Set(input.chargeIds)].map((id) => byId.get(id));
    if (chosen.some((c) => c === undefined))
      throw conflict(
        'Things changed since you looked. Review the fees again before confirming.',
        'stale_preview',
      );
    const items = chosen as LateFeeItem[];
    const total = items.reduce((s, i) => s + i.fee, 0);
    if (total !== input.expectTotal)
      throw conflict(
        'The total is not what you confirmed. Review the fees again.',
        'stale_preview',
      );
    const period = currentPeriod(ctx.now());
    const runId = insert(
      ctx.db,
      `INSERT INTO late_fee_runs (run_date, created_at, created_by, property_id, total_kes, item_count) VALUES (?,?,?,?,?,?)`,
      preview.runDate,
      ctx.now(),
      ctx.actor.id,
      input.propertyId ?? null,
      total,
      items.length,
    );
    const leases = new Set<number>();
    for (const it of items) {
      const feeId = createCharge(ctx, {
        leaseId: it.leaseId,
        kind: 'late_fee',
        label: `Late fee: ${it.label} ${it.period}`,
        period,
        amount: it.fee,
        dueDate: preview.runDate,
      });
      insert(
        ctx.db,
        `INSERT INTO late_fee_items (run_id, source_charge_id, fee_charge_id, fee_kes) VALUES (?,?,?,?)`,
        runId,
        it.sourceChargeId,
        feeId,
        it.fee,
      );
      leases.add(it.leaseId);
    }
    for (const l of leases) settleLease(ctx, l);
    audit(ctx, 'latefee.run', 'late_fee_run', runId, {
      items: items.length,
      total,
      runDate: preview.runDate,
    });
    return { runId, applied: items.length, total };
  });
}
