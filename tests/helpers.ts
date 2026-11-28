import type { SqlJsStatic } from 'sql.js';
import { openNodeDb } from '../server/db/nodeSqlite.ts';
import { openSqlJsDb } from '../server/db/sqljs.ts';
import type { Db } from '../server/db/core.ts';
import { insert, run } from '../server/db/core.ts';
import type { Actor, Ctx } from '../server/domain/context.ts';
import { startOfNairobiDay } from '../shared/time.ts';

let sqlJsModule: Promise<SqlJsStatic> | undefined;

/** A fresh, migrated database. `KODI_TEST_DB=sqljs` runs the same tests on the browser's SQLite build. */
export async function openTestDb(): Promise<Db> {
  if (process.env.KODI_TEST_DB === 'sqljs') {
    const { default: initSqlJs } = await import('sql.js');
    sqlJsModule ??= initSqlJs();
    return openSqlJsDb(await sqlJsModule);
  }
  return openNodeDb(':memory:');
}

export const OWNER: Actor = {
  id: 1,
  name: 'Test Owner',
  role: 'owner',
  tenantId: null,
  propertyIds: null,
};

/** A mutable clock set to noon Nairobi on a fixed day, so no test depends on the date it runs. */
export function fixedClock(date = '2026-11-28') {
  let t = startOfNairobiDay(date) + 12 * 3600 * 1000;
  return {
    now: () => t,
    set: (d: string, hour = 12) => {
      t = startOfNairobiDay(d) + hour * 3600 * 1000;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export function ctxFor(
  db: Db,
  clock = fixedClock(),
  actor: Actor = OWNER,
): Ctx & { clock: ReturnType<typeof fixedClock> } {
  return { db, now: clock.now, actor, requestId: 'test', clock };
}

export interface World {
  propertyId: number;
  unitId: number;
  tenantId: number;
  leaseId: number;
}

/** One property, one unit (code A101, rent 15,000), one tenant and an open lease from 2026-01-01. */
export function seedWorld(
  db: Db,
  opts: {
    code?: string;
    rent?: number;
    start?: string;
    end?: string | null;
    dueDay?: number;
    grace?: number;
    deposit?: number;
  } = {},
): World {
  const propertyId = insert(
    db,
    `INSERT INTO properties (name, address, commission_bp, created_at) VALUES ('Test Court', 'Nowhere Rd', 1000, 0)`,
  );
  const unitId = insert(
    db,
    `INSERT INTO units (property_id, code, rent_kes, deposit_kes) VALUES (?,?,?,?)`,
    propertyId,
    opts.code ?? 'A101',
    opts.rent ?? 15_000,
    opts.deposit ?? 15_000,
  );
  const tenantId = insert(db, `INSERT INTO tenants (name, created_at) VALUES ('Test Tenant', 0)`);
  const leaseId = insert(
    db,
    `INSERT INTO leases (unit_id, tenant_id, start_date, end_date, due_day, grace_days, rent_kes, deposit_kes, created_at)
     VALUES (?,?,?,?,?,?,?,?,0)`,
    unitId,
    tenantId,
    opts.start ?? '2026-01-01',
    opts.end ?? null,
    opts.dueDay ?? 5,
    opts.grace ?? 0,
    opts.rent ?? 15_000,
    opts.deposit ?? 15_000,
  );
  return { propertyId, unitId, tenantId, leaseId };
}

export const exec = run;
