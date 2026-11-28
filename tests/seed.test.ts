import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { get } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { applyImport, listExceptions } from '../server/domain/imports.ts';
import { applyLateFees, previewLateFees } from '../server/domain/lateFees.ts';
import { leaseBalance } from '../server/domain/ledger.ts';
import { arrears, leaseEvents, overview } from '../server/domain/reports.ts';
import { previewRun } from '../server/domain/billing.ts';
import { sampleStatement } from '../server/seed/sampleStatement.ts';
import { DEMO_PIN_HASH } from '../server/seed/demoPinHash.ts';
import { DEMO_PIN, seedDemo } from '../server/seed/seed.ts';
import { hashSecret, hmacHex, verifySecret } from '../server/lib/crypto.ts';
import { OWNER, ctxFor, openTestDb } from './helpers.ts';
import { TEST_CONFIG } from './httpHelpers.ts';

async function demo(date: string) {
  const db = await openTestDb();
  const clock = new Date(`${date}T09:00:00+03:00`).getTime();
  const pinHash = await hashSecret(DEMO_PIN, 1000);
  const seeded = await seedDemo(db, { now: clock, config: TEST_CONFIG, pinHash });
  const ctx = ctxFor(db, undefined, OWNER);
  ctx.clock.set(date);
  return { db, ctx, seeded, now: clock };
}

describe('demo seed (synthetic data)', () => {
  for (const date of ['2026-11-28', '2026-12-03', '2027-03-27', '2026-02-16']) {
    it(`builds a balanced ledger with every ageing bucket filled on ${date}`, async () => {
      const { db, ctx } = await demo(date);
      const books = verifyBooks(db);
      assert.deepEqual(books.problems, []);
      const a = overview(ctx);
      for (const bucket of ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const) {
        assert.ok(a.ageing[bucket] > 0, `${bucket} is empty on ${date}`);
      }
      assert.ok(a.units.vacant >= 2);
      assert.equal(a.leasesToInvoice, 1);
    });
  }

  it('the demo tenant owes exactly KES 15,000 for the partial-payment walk-through', async () => {
    const { db, seeded } = await demo('2026-11-28');
    const b = leaseBalance(db, seeded.leaseByUnit.A101 as number);
    assert.equal(b.outstanding, 15_000);
    assert.equal(b.credit, 0);
  });

  it('the monthly run has a mid-month start to pro-rate', async () => {
    const { ctx } = await demo('2026-11-28');
    const p = previewRun(ctx, '2026-11');
    assert.equal(p.items.length, 1);
    assert.equal(p.items[0]?.unitCode, 'A109');
    assert.equal(p.items[0]?.total, 7_500);
  });

  it('the sample statement exercises every import path', async () => {
    const { db, ctx, seeded, now } = await demo('2026-11-28');
    const csv = sampleStatement(now, seeded.knownReceipt);
    const hashPhone = (p: string) => hmacHex(TEST_CONFIG.phoneHashKey, p);
    const r = await applyImport(ctx, 'sample.csv', csv, 'x', hashPhone);
    assert.deepEqual([r.matched, r.exceptions, r.duplicates], [2, 4, 1]);
    const ex = listExceptions(ctx);
    assert.deepEqual(ex.map((e) => e.kind).sort(), [
      'after_lease_end',
      'no_account',
      'unknown_account',
      'unknown_account',
    ]);
    const typo = ex.find((e) => e.account_text === 'A1O3');
    assert.equal(typo?.suggestions[0]?.code, 'A103');
    const phone = ex.find((e) => e.kind === 'no_account');
    assert.equal(phone?.suggestions[0]?.code, 'A104');
    assert.ok(verifyBooks(db).ok);
  });

  it('the late-fee step has candidates, skips the tenant on a plan, and charges only what is ticked', async () => {
    const { db, ctx } = await demo('2026-11-28');
    const p = previewLateFees(ctx);
    assert.ok(p.items.length >= 3);
    assert.equal(p.onPlan, 1);
    assert.ok(p.items.every((i) => i.unitCode !== 'A108'));
    const one = p.items[0];
    assert.ok(one);
    applyLateFees(ctx, { chargeIds: [one.sourceChargeId], expectTotal: one.fee });
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM late_fee_items')?.n, 1);
    assert.ok(verifyBooks(db).ok);
  });

  it('has an ended lease holding a deposit, an expiring lease, and arrears sorted worst first', async () => {
    const { ctx } = await demo('2026-11-28');
    const e = leaseEvents(ctx);
    assert.ok(e.endedWithDeposit.some((l) => l.unitCode === 'B201'));
    assert.ok(e.expiring.some((l) => l.unitCode === 'A104'));
    const rows = arrears(ctx);
    for (let i = 1; i < rows.length; i += 1)
      assert.ok((rows[i - 1]?.overdueKes ?? 0) >= (rows[i]?.overdueKes ?? 0));
  });

  it('contains no real-looking personal data: only 0700 000 xxx numbers and invented names', async () => {
    const { db } = await demo('2026-11-28');
    const t = (await import('../server/db/core.ts')).all<{
      name: string;
      phone_masked: string | null;
    }>(db, 'SELECT name, phone_masked FROM tenants');
    for (const row of t) {
      assert.match(row.name, / Demo$/);
      if (row.phone_masked) assert.match(row.phone_masked, /^2547\*\*\*\*\d{3}$/);
    }
  });

  it('the precomputed demo PIN hash matches the demo PIN and not another', async () => {
    assert.equal(await verifySecret(DEMO_PIN, DEMO_PIN_HASH), true);
    assert.equal(await verifySecret('000000', DEMO_PIN_HASH), false);
    assert.match(DEMO_PIN_HASH, /^pbkdf2-sha256\$210000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  });
});
