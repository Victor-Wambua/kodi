import { addDays } from '../../shared/time.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { assertProperty } from './scope.ts';

export interface PropertyInput {
  name: string;
  address: string;
  commissionBp: number;
  lateFeeMode: 'none' | 'flat' | 'percent';
  lateFeeFlatKes: number;
  lateFeePercentBp: number;
  lateFeeCapKes: number;
}

export function createProperty(ctx: Ctx, p: PropertyInput): number {
  return tx(ctx.db, () => {
    const id = insert(
      ctx.db,
      `INSERT INTO properties (name, address, commission_bp, late_fee_mode, late_fee_flat_kes, late_fee_percent_bp, late_fee_cap_kes, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      p.name,
      p.address,
      p.commissionBp,
      p.lateFeeMode,
      p.lateFeeFlatKes,
      p.lateFeePercentBp,
      p.lateFeeCapKes,
      ctx.now(),
    );
    audit(ctx, 'property.create', 'property', id, { name: p.name });
    return id;
  });
}

export function updateProperty(ctx: Ctx, id: number, p: PropertyInput): void {
  tx(ctx.db, () => {
    if (!get(ctx.db, 'SELECT id FROM properties WHERE id = ?', id))
      throw notFound('That property does not exist.');
    run(
      ctx.db,
      `UPDATE properties SET name=?, address=?, commission_bp=?, late_fee_mode=?, late_fee_flat_kes=?, late_fee_percent_bp=?, late_fee_cap_kes=? WHERE id=?`,
      p.name,
      p.address,
      p.commissionBp,
      p.lateFeeMode,
      p.lateFeeFlatKes,
      p.lateFeePercentBp,
      p.lateFeeCapKes,
      id,
    );
    audit(ctx, 'property.update', 'property', id, { ...p });
  });
}

export interface UnitInput {
  propertyId: number;
  code: string;
  rentKes: number;
  depositKes: number;
  charges: { kind: 'service' | 'water' | 'other'; label: string; amountKes: number }[];
}

export function createUnit(ctx: Ctx, u: UnitInput): number {
  return tx(ctx.db, () => {
    assertProperty(ctx, u.propertyId);
    if (!get(ctx.db, 'SELECT id FROM properties WHERE id = ?', u.propertyId))
      throw notFound('That property does not exist.');
    if (get(ctx.db, 'SELECT id FROM units WHERE code = ?', u.code)) {
      throw conflict(
        `The unit code ${u.code} is already used. Codes must be different across all your properties, because tenants pay to the code.`,
        'duplicate_code',
      );
    }
    const id = insert(
      ctx.db,
      `INSERT INTO units (property_id, code, rent_kes, deposit_kes) VALUES (?,?,?,?)`,
      u.propertyId,
      u.code,
      u.rentKes,
      u.depositKes,
    );
    for (const c of u.charges) {
      insert(
        ctx.db,
        `INSERT INTO unit_charges (unit_id, kind, label, amount_kes) VALUES (?,?,?,?)`,
        id,
        c.kind,
        c.label,
        c.amountKes,
      );
    }
    audit(ctx, 'unit.create', 'unit', id, { code: u.code, rent: u.rentKes });
    return id;
  });
}

export interface TenantInput {
  name: string;
  phoneHash: string | null;
  phoneMasked: string | null;
}

export function createTenant(ctx: Ctx, t: TenantInput): number {
  return tx(ctx.db, () => {
    const id = insert(
      ctx.db,
      `INSERT INTO tenants (name, phone_hash, phone_masked, created_at) VALUES (?,?,?,?)`,
      t.name,
      t.phoneHash,
      t.phoneMasked,
      ctx.now(),
    );
    audit(ctx, 'tenant.create', 'tenant', id, { name: t.name });
    return id;
  });
}

export interface LeaseInput {
  unitId: number;
  tenantId: number;
  startDate: string;
  endDate: string | null;
  dueDay: number;
  graceDays: number;
  rentKes: number | null;
  depositKes: number | null;
}

export function createLease(ctx: Ctx, l: LeaseInput): number {
  return tx(ctx.db, () => {
    const unit = get<{ property_id: number; rent_kes: number; deposit_kes: number }>(
      ctx.db,
      'SELECT property_id, rent_kes, deposit_kes FROM units WHERE id = ?',
      l.unitId,
    );
    if (!unit) throw notFound('That unit does not exist.');
    assertProperty(ctx, unit.property_id);
    if (!get(ctx.db, 'SELECT id FROM tenants WHERE id = ?', l.tenantId))
      throw notFound('That tenant does not exist.');
    if (l.endDate !== null && l.endDate < l.startDate)
      throw unprocessable('The end date is before the start date.', 'endDate');
    let id: number;
    try {
      id = insert(
        ctx.db,
        `INSERT INTO leases (unit_id, tenant_id, start_date, end_date, due_day, grace_days, rent_kes, deposit_kes, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        l.unitId,
        l.tenantId,
        l.startDate,
        l.endDate,
        l.dueDay,
        l.graceDays,
        l.rentKes ?? unit.rent_kes,
        l.depositKes ?? unit.deposit_kes,
        ctx.now(),
      );
    } catch (err) {
      if (err instanceof Error && /overlaps/.test(err.message)) {
        throw conflict(
          'This unit already has a lease that overlaps those dates. End the earlier lease first.',
          'lease_overlap',
        );
      }
      throw err;
    }
    run(ctx.db, `UPDATE tenants SET status = 'active' WHERE id = ?`, l.tenantId);
    audit(ctx, 'lease.create', 'lease', id, {
      unitId: l.unitId,
      tenantId: l.tenantId,
      start: l.startDate,
    });
    return id;
  });
}

/** End a lease on a date. The tenant becomes "former" when no other lease of theirs is still running. */
export function endLease(ctx: Ctx, leaseId: number, endedOn: string): void {
  tx(ctx.db, () => {
    const lease = get<{
      start_date: string;
      tenant_id: number;
      ended_on: string | null;
      unit_id: number;
    }>(ctx.db, 'SELECT start_date, tenant_id, ended_on, unit_id FROM leases WHERE id = ?', leaseId);
    if (!lease) throw notFound('That lease does not exist.');
    if (lease.ended_on !== null) throw conflict('That lease has already ended.', 'already_ended');
    if (endedOn < lease.start_date)
      throw unprocessable('The end date is before the lease started.', 'endedOn');
    // The unit's property decides the caretaker scope; look it up through the unit.
    const prop = get<{ property_id: number }>(
      ctx.db,
      'SELECT property_id FROM units WHERE id = ?',
      lease.unit_id,
    );
    if (prop) assertProperty(ctx, prop.property_id);
    run(ctx.db, 'UPDATE leases SET ended_on = ? WHERE id = ?', endedOn, leaseId);
    const stillRunning = get(
      ctx.db,
      `SELECT id FROM leases WHERE tenant_id = ? AND id <> ? AND COALESCE(ended_on, end_date, '9999-12-31') > ?`,
      lease.tenant_id,
      leaseId,
      endedOn,
    );
    if (!stillRunning)
      run(ctx.db, `UPDATE tenants SET status = 'former' WHERE id = ?`, lease.tenant_id);
    audit(ctx, 'lease.end', 'lease', leaseId, { endedOn });
  });
}

export function setPaymentPlan(ctx: Ctx, leaseId: number, active: boolean, note: string): void {
  tx(ctx.db, () => {
    if (!get(ctx.db, 'SELECT id FROM leases WHERE id = ?', leaseId))
      throw notFound('That lease does not exist.');
    run(
      ctx.db,
      'UPDATE leases SET plan_active = ?, plan_note = ? WHERE id = ?',
      active ? 1 : 0,
      active ? note : '',
      leaseId,
    );
    audit(ctx, active ? 'lease.plan_start' : 'lease.plan_end', 'lease', leaseId, { note });
  });
}

/** The lease on a unit that covers `date`, if any. */
export function leaseOnDate(ctx: Ctx, unitId: number, date: string): number | null {
  const r = get<{ id: number }>(
    ctx.db,
    `SELECT id FROM leases WHERE unit_id = ? AND start_date <= ? AND COALESCE(ended_on, end_date, '9999-12-31') >= ?`,
    unitId,
    date,
    date,
  );
  return r?.id ?? null;
}

export const dayAfter = (d: string): string => addDays(d, 1);

export const listPropertyIds = (ctx: Ctx): number[] =>
  all<{ id: number }>(ctx.db, 'SELECT id FROM properties ORDER BY id').map((r) => r.id);
