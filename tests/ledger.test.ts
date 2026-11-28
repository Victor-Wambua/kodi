import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { all, get, run } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import {
  createCharge,
  leaseBalance,
  openCharges,
  recordPayment,
  settleLease,
  waiveCharge,
} from '../server/domain/ledger.ts';
import { ctxFor, openTestDb, seedWorld } from './helpers.ts';

async function setup() {
  const db = await openTestDb();
  const w = seedWorld(db);
  const ctx = ctxFor(db);
  return { db, w, ctx };
}

const rent = (ctx: ReturnType<typeof ctxFor>, leaseId: number, period: string, amount = 15_000) =>
  createCharge(ctx, {
    leaseId,
    kind: 'rent',
    label: 'Rent',
    period,
    amount,
    dueDate: `${period}-05`,
  });

describe('ledger', () => {
  it('a partial payment of 8,000 against 15,000 leaves 7,000 owed and the books balanced', async () => {
    const { db, w, ctx } = await setup();
    rent(ctx, w.leaseId, '2026-11');
    const r = recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 8_000,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: ctx.now(),
    });
    assert.equal(r.alreadyRecorded, false);
    assert.deepEqual(
      r.allocations.map((a) => a.amount),
      [8_000],
    );
    const b = leaseBalance(db, w.leaseId);
    assert.equal(b.outstanding, 7_000);
    assert.equal(b.credit, 0);
    // charge 15,000 + payment 8,000 + allocation 8,000, on each side
    assert.deepEqual(verifyBooks(db), {
      ok: true,
      problems: [],
      debitTotal: 31_000,
      creditTotal: 31_000,
    });
  });

  it('settles oldest charge first across months', async () => {
    const { db, w, ctx } = await setup();
    rent(ctx, w.leaseId, '2026-10');
    rent(ctx, w.leaseId, '2026-11');
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 20_000,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: ctx.now(),
    });
    const open = openCharges(db, w.leaseId);
    assert.deepEqual(
      open.map((c) => [c.period, c.outstanding]),
      [['2026-11', 10_000]],
    );
  });

  it('an overpayment is held as credit and is applied by the next charge', async () => {
    const { db, w, ctx } = await setup();
    rent(ctx, w.leaseId, '2026-11');
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 18_000,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: ctx.now(),
    });
    assert.equal(leaseBalance(db, w.leaseId).credit, 3_000);
    rent(ctx, w.leaseId, '2026-12');
    settleLease(ctx, w.leaseId);
    const b = leaseBalance(db, w.leaseId);
    assert.equal(b.credit, 0);
    assert.equal(b.outstanding, 12_000);
    assert.ok(verifyBooks(db).ok);
  });

  it('recording the same source twice writes nothing the second time (idempotent)', async () => {
    const { db, w, ctx } = await setup();
    rent(ctx, w.leaseId, '2026-11');
    const a = recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 5_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:pay_1',
      mpesaReceipt: 'MOCKAAA111',
      receivedAt: ctx.now(),
    });
    const b = recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 5_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:pay_1',
      mpesaReceipt: 'MOCKAAA111',
      receivedAt: ctx.now(),
    });
    assert.equal(b.alreadyRecorded, true);
    assert.equal(b.payment.id, a.payment.id);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 1);
    assert.equal(leaseBalance(db, w.leaseId).outstanding, 10_000);
  });

  it('the same M-Pesa receipt arriving by another route is not recorded twice', async () => {
    const { db, w, ctx } = await setup();
    rent(ctx, w.leaseId, '2026-11');
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 5_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:pay_1',
      mpesaReceipt: 'SHK3A9X2PQ',
      receivedAt: ctx.now(),
    });
    const dup = recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 5_000,
      method: 'mpesa_statement',
      sourceRef: 'st:SHK3A9X2PQ',
      mpesaReceipt: 'SHK3A9X2PQ',
      receivedAt: ctx.now(),
    });
    assert.equal(dup.alreadyRecorded, true);
    assert.equal(leaseBalance(db, w.leaseId).paid, 5_000);
  });

  it('a waiver reduces what is owed, needs room on the charge, and keeps the books balanced', async () => {
    const { db, w, ctx } = await setup();
    const c = rent(ctx, w.leaseId, '2026-11');
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 10_000,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: ctx.now(),
    });
    assert.throws(() => waiveCharge(ctx, c, 6_000, 'goodwill'), /Only KES 5,000/);
    waiveCharge(ctx, c, 5_000, 'goodwill after a burst pipe');
    assert.equal(leaseBalance(db, w.leaseId).outstanding, 0);
    assert.ok(verifyBooks(db).ok);
  });

  it('refuses non-integer, zero and negative amounts', async () => {
    const { w, ctx } = await setup();
    for (const amount of [0, -5, 1.5, Number.NaN]) {
      assert.throws(() =>
        recordPayment(ctx, {
          leaseId: w.leaseId,
          amount,
          method: 'cash',
          sourceRef: `cash:${amount}`,
          receivedAt: 0,
        }),
      );
      assert.throws(() =>
        createCharge(ctx, {
          leaseId: w.leaseId,
          kind: 'rent',
          label: 'Rent',
          period: '2026-11',
          amount,
          dueDate: '2026-11-05',
        }),
      );
    }
  });

  it('refuses a payment for a lease that does not exist', async () => {
    const { ctx } = await setup();
    assert.throws(
      () =>
        recordPayment(ctx, {
          leaseId: 999,
          amount: 5,
          method: 'cash',
          sourceRef: 'cash:x',
          receivedAt: 0,
        }),
      /does not exist/,
    );
  });
});

describe('database constraints', () => {
  it('money tables refuse UPDATE and DELETE', async () => {
    const { db, w, ctx } = await setup();
    const c = rent(ctx, w.leaseId, '2026-11');
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 100,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: 0,
    });
    const attempts = [
      `UPDATE charges SET amount_kes = 1 WHERE id = ${c}`,
      `DELETE FROM charges WHERE id = ${c}`,
      `UPDATE payments SET amount_kes = 1`,
      `DELETE FROM payments`,
      `UPDATE allocations SET amount_kes = 1`,
      `DELETE FROM allocations`,
      `UPDATE journal_lines SET amount_kes = 1`,
      `DELETE FROM journal_lines`,
      `UPDATE journal_entries SET memo = 'x'`,
      `DELETE FROM audit_log`,
      `UPDATE audit_log SET action = 'x'`,
    ];
    for (const sql of attempts) assert.throws(() => run(db, sql), /append-only/, sql);
  });

  it('an allocation cannot exceed its payment or its charge, or cross leases', async () => {
    const { db, w, ctx } = await setup();
    const c = rent(ctx, w.leaseId, '2026-11');
    const p = recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 1_000,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: 0,
    }).payment;
    assert.throws(
      () =>
        run(
          db,
          `INSERT INTO allocations (payment_id, charge_id, amount_kes, created_at) VALUES (?,?,?,0)`,
          p.id,
          c,
          1,
        ),
      /exceed the payment/,
    );
    const other = seedWorld(db, { code: 'B202' });
    createCharge(ctx, {
      leaseId: other.leaseId,
      kind: 'rent',
      label: 'Rent',
      period: '2026-11',
      amount: 50,
      dueDate: '2026-11-05',
    });
    const p2 = recordPayment(ctx, {
      leaseId: other.leaseId,
      amount: 5_000,
      method: 'cash',
      sourceRef: 'cash:2',
      receivedAt: 0,
    }).payment;
    assert.throws(
      () =>
        run(
          db,
          `INSERT INTO allocations (payment_id, charge_id, amount_kes, created_at) VALUES (?,?,?,0)`,
          p2.id,
          c,
          1,
        ),
      /different leases/,
    );
    assert.throws(
      () =>
        run(
          db,
          `INSERT INTO allocations (payment_id, charge_id, amount_kes, created_at) VALUES (?,?,?,0)`,
          p.id,
          c,
          20_000,
        ),
      /exceed the/,
    );
  });

  it('a journal side cannot exceed the entry total', async () => {
    const { db } = await setup();
    run(
      db,
      `INSERT INTO journal_entries (id, at, kind, ref_type, ref_id, total_kes) VALUES (900, 0, 'x', 'x', 1, 100)`,
    );
    run(
      db,
      `INSERT INTO journal_lines (entry_id, account, side, amount_kes) VALUES (900, '1000', 'D', 100)`,
    );
    assert.throws(
      () =>
        run(
          db,
          `INSERT INTO journal_lines (entry_id, account, side, amount_kes) VALUES (900, '1000', 'D', 1)`,
        ),
      /exceeds the entry total/,
    );
  });

  it('refuses overlapping leases on one unit but allows back-to-back leases', async () => {
    const { db, w } = await setup();
    const ins = (start: string, end: string | null) =>
      run(
        db,
        `INSERT INTO leases (unit_id, tenant_id, start_date, end_date, due_day, rent_kes, created_at) VALUES (?,?,?,?,5,1,0)`,
        w.unitId,
        w.tenantId,
        start,
        end,
      );
    assert.throws(() => ins('2026-06-01', '2026-12-31'), /overlaps/);
    run(db, `UPDATE leases SET end_date = '2026-12-31' WHERE id = ${w.leaseId}`);
    ins('2027-01-01', null);
    assert.equal(all(db, 'SELECT id FROM leases').length, 2);
  });

  it('the books check catches a direct write that bypasses the domain code', async () => {
    const { db, w, ctx } = await setup();
    rent(ctx, w.leaseId, '2026-11');
    run(
      db,
      `INSERT INTO journal_entries (id, at, kind, ref_type, ref_id, total_kes) VALUES (901, 0, 'x', 'x', 1, 100)`,
    );
    run(
      db,
      `INSERT INTO journal_lines (entry_id, account, side, amount_kes) VALUES (901, '1000', 'D', 100)`,
    );
    const r = verifyBooks(db);
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /journal entry 901 does not balance/);
  });
});

describe('ledger invariants under random activity (property test)', () => {
  const action = fc.oneof(
    fc.record({
      t: fc.constant('charge' as const),
      amt: fc.integer({ min: 1, max: 60_000 }),
      month: fc.integer({ min: 1, max: 12 }),
    }),
    fc.record({ t: fc.constant('pay' as const), amt: fc.integer({ min: 1, max: 80_000 }) }),
    fc.record({ t: fc.constant('waive' as const), amt: fc.integer({ min: 1, max: 20_000 }) }),
  );

  it('books balance, allocations never exceed payments, credit and debt never coexist', async () => {
    const db = await openTestDb();
    const ctx = ctxFor(db);
    const w = seedWorld(db);
    let n = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 25 }), async (actions) => {
        for (const a of actions) {
          n += 1;
          if (a.t === 'charge') {
            const period = `2026-${String(a.month).padStart(2, '0')}`;
            createCharge(ctx, {
              leaseId: w.leaseId,
              kind: 'rent',
              label: `Rent ${n}`,
              period,
              amount: a.amt,
              dueDate: `${period}-05`,
            });
            settleLease(ctx, w.leaseId);
          } else if (a.t === 'pay') {
            recordPayment(ctx, {
              leaseId: w.leaseId,
              amount: a.amt,
              method: 'cash',
              sourceRef: `cash:${n}`,
              receivedAt: n,
            });
          } else {
            const open = openCharges(db, w.leaseId)[0];
            if (open) waiveCharge(ctx, open.id, Math.min(open.outstanding, a.amt), 'property test');
          }
        }
        const r = verifyBooks(db);
        assert.deepEqual(r.problems, []);
        const b = leaseBalance(db, w.leaseId);
        assert.equal(b.outstanding, b.charged - b.allocated - b.waived);
        assert.equal(b.credit, b.paid - b.allocated);
        assert.ok(b.outstanding === 0 || b.credit === 0);
      }),
      { numRuns: 60 },
    );
  });
});
