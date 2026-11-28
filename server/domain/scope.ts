import type { Db } from '../db/core.ts';
import { get } from '../db/core.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import type { Ctx } from './context.ts';

/** A caretaker may only touch properties assigned to them; everyone else with a staff role sees all. */
export function assertProperty(ctx: Ctx, propertyId: number): void {
  const ids = ctx.actor.propertyIds;
  if (ids !== null && !ids.includes(propertyId))
    throw forbidden('That property is not assigned to you.');
}

export function propertyOfUnit(db: Db, unitId: number): number {
  const row = get<{ property_id: number }>(
    db,
    'SELECT property_id FROM units WHERE id = ?',
    unitId,
  );
  if (!row) throw notFound('That unit does not exist.');
  return row.property_id;
}

/** Throws unless the actor may act on this lease: staff by property scope, tenants only on their own. */
export function assertLease(ctx: Ctx, leaseId: number): { propertyId: number; tenantId: number } {
  const row = get<{ property_id: number; tenant_id: number }>(
    ctx.db,
    `SELECT u.property_id, l.tenant_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?`,
    leaseId,
  );
  if (!row) throw notFound('That lease does not exist.');
  if (ctx.actor.role === 'tenant') {
    if (ctx.actor.tenantId !== row.tenant_id) throw notFound('That lease does not exist.');
  } else assertProperty(ctx, row.property_id);
  return { propertyId: row.property_id, tenantId: row.tenant_id };
}

/** SQL fragment and parameters limiting a query on `units u` to the actor's properties. */
export function propertyFilter(
  ctx: Ctx,
  column = 'u.property_id',
): { sql: string; params: number[] } {
  if (ctx.actor.role === 'tenant') return { sql: '1=0', params: [] };
  const ids = ctx.actor.propertyIds;
  if (ids === null) return { sql: '1=1', params: [] };
  if (ids.length === 0) return { sql: '1=0', params: [] };
  return { sql: `${column} IN (${ids.map(() => '?').join(',')})`, params: ids };
}
