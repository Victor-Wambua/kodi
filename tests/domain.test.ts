import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, get, run } from '../server/db/core.ts';
import { applyRun, previewRun, addOneOffCharge } from '../server/domain/billing.ts';
import { verifyBooks } from '../server/domain/books.ts';
import {
  deductDeposit,
  depositSummary,
  receiveDeposit,
  refundDeposit,
} from '../server/domain/deposits.ts';
import {
  applyImport,
  dismissException,
  listExceptions,
  previewImport,
  resolveException,
} from '../server/domain/imports.ts';
import { applyLateFees, previewLateFees } from '../server/domain/lateFees.ts';
import { leaseBalance, openCharges, recordPayment, waiveCharge } from '../server/domain/ledger.ts';
import {
  createLease,
  createTenant,
  createUnit,
  endLease,
  setPaymentPlan,
} from '../server/domain/setup.ts';
import { hmacHex } from '../server/lib/crypto.ts';
import { ctxFor, openTestDb, seedWorld, OWNER } from './helpers.ts';

const hashPhone = (p: string) => hmacHex('test-key', p);

async function world(date = '2026-11-28', opts: Parameters<typeof seedWorld>[1] = {}) {
  const db = await openTestDb();
  const w = seedWorld(db, opts);
  const ctx = ctxFor(db, undefined, OWNER);
  ctx.clock.set(date);
  return { db, w, ctx };
}

describe('monthly run', () => {
  it('invoices rent plus service charges, once, and a second run creates nothing', async () => {
    const { db, w, ctx } = await world();
    run(
      db,
      `INSERT INTO unit_charges (unit_id, kind, label, amount_kes) VALUES (${w.unitId}, 'service', 'Garbage and security', 1200)`,
    );
    const p = previewRun(ctx, '2026-11');
    assert.equal(p.items.length, 1);
    assert.deepEqual(
      p.items[0]?.lines.map((l) => [l.label, l.amount]),
      [
        ['Rent', 15_000],
        ['Garbage and security', 1_200],
      ],
    );
    assert.equal(p.total, 16_200);
    const r = applyRun(ctx, '2026-11', { count: 1, total: 16_200 });
    assert.equal(r.invoices, 1);
    assert.equal(leaseBalance(db, w.leaseId).outstanding, 16_200);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM invoices')?.n, 1);
    const again = previewRun(ctx, '2026-11');
    assert.equal(again.items.length, 0);
    assert.equal(again.alreadyInvoiced, 1);
    assert.equal(applyRun(ctx, '2026-11', { count: 0, total: 0 }).invoices, 0);
    assert.ok(verifyBooks(db).ok);
  });

  it('pro-rates a mid-month start and sets the due date to the start day', async () => {
    const { ctx } = await world('2026-11-28', { start: '2026-11-16' });
    const p = previewRun(ctx, '2026-11');
    assert.equal(p.items[0]?.total, 7_500);
    assert.equal(p.items[0]?.days, 15);
    assert.equal(p.items[0]?.dueDate, '2026-11-16');
    assert.match(p.items[0]?.lines[0]?.label ?? '', /15 of 30 days/);
  });

  it('pro-rates the last month when a lease ends early', async () => {
    const { ctx } = await world('2026-11-28', { end: '2026-11-10' });
    assert.equal(previewRun(ctx, '2026-11').items[0]?.total, 5_000);
    ctx.clock.set('2026-12-02');
    assert.equal(previewRun(ctx, '2026-12').items.length, 0);
  });

  it('refuses a future month and a changed preview', async () => {
    const { ctx } = await world();
    assert.throws(() => previewRun(ctx, '2026-12'), /current month or an earlier/);
    assert.throws(() => applyRun(ctx, '2026-11', { count: 1, total: 1 }), /Things changed/);
  });

  it('applies existing credit to a new invoice straight away', async () => {
    const { db, w, ctx } = await world();
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 20_000,
      method: 'cash',
      sourceRef: 'cash:1',
      receivedAt: ctx.now(),
    });
    applyRun(ctx, '2026-11', { count: 1, total: 15_000 });
    const b = leaseBalance(db, w.leaseId);
    assert.equal(b.outstanding, 0);
    assert.equal(b.credit, 5_000);
  });

  it('adds a one-off water charge that credit can settle', async () => {
    const { db, w, ctx } = await world();
    addOneOffCharge(ctx, {
      leaseId: w.leaseId,
      kind: 'water',
      label: 'Water October',
      period: '2026-11',
      amount: 450,
      dueDate: '2026-11-10',
    });
    assert.equal(leaseBalance(db, w.leaseId).outstanding, 450);
  });

  it('bills a month before the first invoice exists for leases that started earlier (catch-up)', async () => {
    const { db, w, ctx } = await world();
    for (const period of ['2026-09', '2026-10', '2026-11'])
      applyRun(ctx, period, { count: 1, total: 15_000 });
    assert.equal(openCharges(db, w.leaseId).length, 3);
  });
});

describe('late fees', () => {
  async function overdue() {
    const x = await world('2026-11-28', { grace: 5 });
    run(
      x.db,
      `UPDATE properties SET late_fee_mode = 'percent', late_fee_percent_bp = 500, late_fee_cap_kes = 1000 WHERE id = ${x.w.propertyId}`,
    );
    applyRun(x.ctx, '2026-10', { count: 1, total: 15_000 });
    applyRun(x.ctx, '2026-11', { count: 1, total: 15_000 });
    return x;
  }

  it('previews capped fees on overdue charges past the grace days, and charges nothing until confirmed', async () => {
    const { db, w, ctx } = await overdue();
    const p = previewLateFees(ctx);
    assert.deepEqual(
      p.items.map((i) => [i.period, i.fee]),
      [
        ['2026-10', 750],
        ['2026-11', 750],
      ],
    );
    assert.equal(leaseBalance(db, w.leaseId).charged, 30_000);
  });

  it('charges only the ticked fees, once per charge, and a second run finds nothing for them', async () => {
    const { db, w, ctx } = await overdue();
    const p = previewLateFees(ctx);
    const first = p.items[0];
    assert.ok(first);
    const r = applyLateFees(ctx, { chargeIds: [first.sourceChargeId], expectTotal: first.fee });
    assert.equal(r.applied, 1);
    assert.equal(leaseBalance(db, w.leaseId).charged, 30_750);
    const next = previewLateFees(ctx);
    assert.equal(next.items.length, 1);
    assert.equal(next.items[0]?.period, '2026-11');
    assert.ok(verifyBooks(db).ok);
    // a late fee never earns a fee of its own
    assert.ok(previewLateFees(ctx).items.every((i) => !i.label.startsWith('Late fee')));
  });

  it('refuses a stale or tampered confirmation', async () => {
    const { ctx } = await overdue();
    const p = previewLateFees(ctx);
    assert.throws(
      () => applyLateFees(ctx, { chargeIds: [p.items[0]?.sourceChargeId ?? 0], expectTotal: 1 }),
      /not what you confirmed/,
    );
    assert.throws(
      () => applyLateFees(ctx, { chargeIds: [999_999], expectTotal: 1 }),
      /Things changed/,
    );
    assert.throws(() => applyLateFees(ctx, { chargeIds: [], expectTotal: 0 }), /at least one/);
  });

  it('leaves out a tenant on an agreed payment plan', async () => {
    const { db, w, ctx } = await overdue();
    setPaymentPlan(ctx, w.leaseId, true, 'Agreed 5,000 a month from December');
    const p = previewLateFees(ctx);
    assert.equal(p.items.length, 0);
    assert.equal(p.onPlan, 1);
    assert.ok(get(db, `SELECT id FROM audit_log WHERE action = 'lease.plan_start'`));
  });

  it('charges nothing where the property has no late-fee policy', async () => {
    const { db, w, ctx } = await overdue();
    run(db, `UPDATE properties SET late_fee_mode = 'none' WHERE id = ${w.propertyId}`);
    assert.equal(previewLateFees(ctx).items.length, 0);
  });
});

describe('deposits', () => {
  async function ended() {
    const x = await world('2026-11-28', { end: '2026-10-31' });
    receiveDeposit(x.ctx, {
      leaseId: x.w.leaseId,
      amount: 15_000,
      reference: 'DEP1',
      note: 'Cash at move in',
    });
    return x;
  }

  it('is a liability: held, never income, until deducted', async () => {
    const { db, w, ctx } = await world();
    receiveDeposit(ctx, { leaseId: w.leaseId, amount: 15_000, reference: 'DEP1', note: '' });
    assert.equal(depositSummary(db, w.leaseId).heldKes, 15_000);
    assert.ok(verifyBooks(db).ok);
    assert.equal(
      receiveDeposit(ctx, { leaseId: w.leaseId, amount: 15_000, reference: 'DEP1', note: '' })
        .alreadyRecorded,
      true,
    );
    assert.throws(
      () => receiveDeposit(ctx, { leaseId: w.leaseId, amount: 1, reference: 'DEP2', note: '' }),
      /already received/,
    );
  });

  it('a deduction needs a reason and itemised evidence, only after the lease ends', async () => {
    const live = await world();
    receiveDeposit(live.ctx, { leaseId: live.w.leaseId, amount: 15_000, reference: 'D', note: '' });
    assert.throws(
      () =>
        deductDeposit(live.ctx, {
          leaseId: live.w.leaseId,
          category: 'damage',
          reason: 'Broken window',
          items: [{ description: 'Window pane', amount: 2_500 }],
          reference: 'X1',
        }),
      /after the lease has ended/,
    );
    const { db, w, ctx } = await ended();
    assert.throws(
      () =>
        deductDeposit(ctx, {
          leaseId: w.leaseId,
          category: 'damage',
          reason: 'Broken window',
          items: [],
          reference: 'X2',
        }),
      /1 and 12/,
    );
    assert.throws(
      () =>
        deductDeposit(ctx, {
          leaseId: w.leaseId,
          category: 'damage',
          reason: 'Broken window',
          items: [{ description: 'x', amount: 5 }],
          reference: 'X3',
        }),
      /description/,
    );
    const r = deductDeposit(ctx, {
      leaseId: w.leaseId,
      category: 'damage',
      reason: 'Broken window and repainting',
      items: [
        { description: 'Window pane, receipt 4471', amount: 2_500 },
        { description: 'Repainting living room', amount: 4_000 },
      ],
      reference: 'X4',
    });
    assert.equal(r.amount, 6_500);
    assert.equal(depositSummary(db, w.leaseId).heldKes, 8_500);
    assert.ok(verifyBooks(db).ok);
    const row = get<{ evidence: string; reason: string }>(
      db,
      `SELECT evidence, reason FROM deposits WHERE kind = 'deduction'`,
    );
    assert.equal(JSON.parse(row?.evidence ?? '[]').length, 2);
    assert.throws(
      () =>
        deductDeposit(ctx, {
          leaseId: w.leaseId,
          category: 'damage',
          reason: 'Too much',
          items: [{ description: 'Everything', amount: 9_000 }],
          reference: 'X5',
        }),
      /Only KES 8,500/,
    );
  });

  it('keeping money for arrears applies it to what the tenant owes and balances', async () => {
    const { db, w, ctx } = await ended();
    applyRun(ctx, '2026-10', { count: 1, total: 15_000 });
    assert.throws(
      () =>
        deductDeposit(ctx, {
          leaseId: w.leaseId,
          category: 'arrears',
          reason: 'October rent unpaid',
          items: [{ description: 'Rent October', amount: 16_000 }],
          reference: 'A0',
        }),
      /Only KES 15,000/,
    );
    deductDeposit(ctx, {
      leaseId: w.leaseId,
      category: 'arrears',
      reason: 'October rent unpaid',
      items: [{ description: 'Rent October', amount: 15_000 }],
      reference: 'A1',
    });
    assert.equal(leaseBalance(db, w.leaseId).outstanding, 0);
    assert.equal(depositSummary(db, w.leaseId).heldKes, 0);
    assert.ok(verifyBooks(db).ok, verifyBooks(db).problems.join());
  });

  it('refunds the rest as a new entry, never more than is held, and not twice', async () => {
    const { db, w, ctx } = await ended();
    deductDeposit(ctx, {
      leaseId: w.leaseId,
      category: 'cleaning',
      reason: 'Cleaning after exit',
      items: [{ description: 'Cleaner, 1 day', amount: 1_500 }],
      reference: 'C1',
    });
    assert.throws(
      () => refundDeposit(ctx, { leaseId: w.leaseId, amount: 15_000, reference: 'R0', note: '' }),
      /Only KES 13,500/,
    );
    refundDeposit(ctx, {
      leaseId: w.leaseId,
      amount: 13_500,
      reference: 'R1',
      note: 'Sent by M-Pesa',
    });
    assert.equal(
      refundDeposit(ctx, { leaseId: w.leaseId, amount: 13_500, reference: 'R1', note: '' })
        .alreadyRecorded,
      true,
    );
    assert.equal(depositSummary(db, w.leaseId).heldKes, 0);
    assert.equal(all(db, 'SELECT id FROM deposits').length, 3);
    assert.ok(verifyBooks(db).ok);
  });
});

describe('statement import', () => {
  const HEADER = 'Receipt No,Completion Time,Details,Transaction Status,Paid In,A/C No,Phone';
  const row = (r: string, t: string, amt: number, acct: string, phone = '') =>
    `${r},${t},Pay Bill,Completed,${amt},${acct},${phone}`;

  async function setup() {
    const x = await world();
    // a second unit with its own tenant, and a unit whose lease ended in October
    const t2 = await hashPhone('254712000222');
    const tenant2 = createTenant(x.ctx, {
      name: 'Second Tenant',
      phoneHash: t2,
      phoneMasked: '2547****222',
    });
    const unit2 = createUnit(x.ctx, {
      propertyId: x.w.propertyId,
      code: 'A102',
      rentKes: 12_000,
      depositKes: 12_000,
      charges: [],
    });
    const lease2 = createLease(x.ctx, {
      unitId: unit2,
      tenantId: tenant2,
      startDate: '2026-01-01',
      endDate: null,
      dueDay: 5,
      graceDays: 0,
      rentKes: null,
      depositKes: null,
    });
    const unit3 = createUnit(x.ctx, {
      propertyId: x.w.propertyId,
      code: 'B201',
      rentKes: 9_000,
      depositKes: 0,
      charges: [],
    });
    const t3 = createTenant(x.ctx, { name: 'Former Tenant', phoneHash: null, phoneMasked: null });
    const lease3 = createLease(x.ctx, {
      unitId: unit3,
      tenantId: t3,
      startDate: '2026-01-01',
      endDate: '2026-10-31',
      dueDay: 5,
      graceDays: 0,
      rentKes: null,
      depositKes: null,
    });
    for (const period of ['2026-10', '2026-11'])
      applyRun(x.ctx, period, {
        count: period === '2026-10' ? 3 : 2,
        total: period === '2026-10' ? 36_000 : 27_000,
      });
    return { ...x, lease2, lease3 };
  }

  it('applies exact unit codes and queues everything else with suggestions', async () => {
    const { db, w, ctx, lease2 } = await setup();
    const csv = [
      HEADER,
      row('SKA1000001', '2026-11-27 09:00', 8_000, 'A101'),
      row('SKA1000002', '2026-11-27 09:05', 12_000, 'a-102'),
      row('SKA1000003', '2026-11-27 09:10', 3_000, 'A1O1'),
      row('SKA1000004', '2026-11-27 09:15', 4_000, '', '0712000222'),
      row('SKA1000005', '2026-11-27 09:20', 9_000, 'B201'),
      row('SKA1000006', '2026-11-27 09:25', 500, 'ZZZ'),
    ].join('\n');
    const r = await applyImport(ctx, 'nov.csv', csv, 'h1', hashPhone);
    assert.deepEqual([r.matched, r.exceptions, r.duplicates], [2, 4, 0]);
    assert.equal(leaseBalance(db, w.leaseId).paid, 8_000);
    assert.equal(leaseBalance(db, lease2).outstanding, 12_000); // two months billed, one paid
    const open = listExceptions(ctx);
    assert.equal(open.length, 4);
    const typo = open.find((e) => e.account_text === 'A1O1');
    assert.equal(typo?.kind, 'unknown_account');
    assert.deepEqual(
      typo?.suggestions.map((s) => s.code),
      ['A101'],
    );
    const phoneOnly = open.find((e) => e.mpesa_receipt === 'SKA1000004');
    assert.equal(phoneOnly?.kind, 'no_account');
    assert.deepEqual(
      phoneOnly?.suggestions.map((s) => s.code),
      ['A102'],
    );
    const ended = open.find((e) => e.account_text === 'B201');
    assert.equal(ended?.kind, 'after_lease_end');
    // nothing fuzzy was applied
    assert.equal(
      get<{ n: number }>(
        db,
        `SELECT COUNT(*) AS n FROM payments WHERE source_ref IN ('st:SKA1000003','st:SKA1000004','st:SKA1000005','st:SKA1000006')`,
      )?.n,
      0,
    );
    assert.ok(verifyBooks(db).ok);
  });

  it('importing the same file twice records nothing new', async () => {
    const { db, ctx } = await setup();
    const csv = [
      HEADER,
      row('SKA2000001', '2026-11-27 09:00', 8_000, 'A101'),
      row('SKA2000002', '2026-11-27 09:05', 100, 'nope'),
    ].join('\n');
    await applyImport(ctx, 'a.csv', csv, 'h', hashPhone);
    const again = await applyImport(ctx, 'a.csv', csv, 'h', hashPhone);
    assert.deepEqual([again.matched, again.exceptions, again.duplicates], [0, 0, 2]);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 1);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM exceptions')?.n, 1);
  });

  it('a receipt already recorded through the gateway is a duplicate, not a second payment', async () => {
    const { db, w, ctx } = await setup();
    recordPayment(ctx, {
      leaseId: w.leaseId,
      amount: 1_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:pay_1',
      mpesaReceipt: 'SKA3000001',
      receivedAt: ctx.now(),
    });
    const r = await applyImport(
      ctx,
      'a.csv',
      [HEADER, row('SKA3000001', '2026-11-27 09:00', 1_000, 'A101')].join('\n'),
      'h',
      hashPhone,
    );
    assert.equal(r.duplicates, 1);
    assert.equal(leaseBalance(db, w.leaseId).paid, 1_000);
  });

  it('two tenants paying one unit both apply, oldest charge first, with no double allocation', async () => {
    const { db, w, ctx } = await setup();
    const csv = [
      HEADER,
      row('SKA4000001', '2026-11-27 09:00', 10_000, 'A101', '0712000111'),
      row('SKA4000002', '2026-11-27 10:00', 10_000, 'A101', '0733000999'),
    ].join('\n');
    const r = await applyImport(ctx, 'a.csv', csv, 'h', hashPhone);
    assert.equal(r.matched, 2);
    const b = leaseBalance(db, w.leaseId);
    assert.equal(b.paid, 20_000);
    assert.equal(b.outstanding, 10_000);
    assert.deepEqual(
      openCharges(db, w.leaseId).map((c) => c.period),
      ['2026-11'],
    );
    assert.ok(verifyBooks(db).ok);
  });

  it('a person resolves an exception once; a second attempt is refused; payment after lease end applies explicitly', async () => {
    const { db, lease3, ctx } = await setup();
    await applyImport(
      ctx,
      'a.csv',
      [HEADER, row('SKA5000001', '2026-11-20 09:00', 9_000, 'B201')].join('\n'),
      'h',
      hashPhone,
    );
    const ex = listExceptions(ctx)[0];
    assert.ok(ex);
    assert.equal(ex.kind, 'after_lease_end');
    const r = resolveException(ctx, ex.id, lease3);
    assert.equal(r.alreadyRecorded, false);
    assert.equal(leaseBalance(db, lease3).outstanding, 0);
    assert.throws(() => resolveException(ctx, ex.id, lease3), /already been dealt with/);
    assert.equal(listExceptions(ctx).length, 0);
    assert.ok(verifyBooks(db).ok);
  });

  it('dismissing needs a reason and records no money', async () => {
    const { db, ctx } = await setup();
    await applyImport(
      ctx,
      'a.csv',
      [HEADER, row('SKA6000001', '2026-11-20 09:00', 100, 'zzz')].join('\n'),
      'h',
      hashPhone,
    );
    const ex = listExceptions(ctx)[0];
    assert.ok(ex);
    dismissException(ctx, ex.id, 'Sent to the wrong paybill; refunded by the sender');
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
    assert.equal(listExceptions(ctx).length, 0);
    assert.equal(listExceptions(ctx, 'all').length, 1);
  });

  it('previews without writing, and reports unreadable rows', async () => {
    const { db, ctx } = await setup();
    const p = await previewImport(
      ctx,
      [
        HEADER,
        row('SKA7000001', '2026-11-27 09:00', 100, 'A101'),
        row('bad', '2026-11-27 09:00', 100, 'A101'),
      ].join('\n'),
      hashPhone,
    );
    assert.equal(p.matched, 1);
    assert.equal(p.errors.length, 1);
    assert.ok(
      p.lines.every((l) => !('phone' in l.line)),
      'a preview never carries a full phone number',
    );
    assert.doesNotMatch(JSON.stringify(p), /2547\d{8}/);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
  });

  it('refuses a file with no readable header', async () => {
    const { ctx } = await setup();
    await assert.rejects(applyImport(ctx, 'x.csv', 'a,b\n1,2', 'h', hashPhone), /Receipt No/);
  });
});

describe('leases', () => {
  it('ending a lease marks the tenant former and refuses a second end', async () => {
    const { db, w, ctx } = await world();
    endLease(ctx, w.leaseId, '2026-11-30');
    assert.equal(
      get<{ status: string }>(db, `SELECT status FROM tenants WHERE id = ${w.tenantId}`)?.status,
      'former',
    );
    assert.throws(() => endLease(ctx, w.leaseId, '2026-11-30'), /already ended/);
  });

  it('refuses an overlapping lease and a duplicate unit code', async () => {
    const { w, ctx } = await world();
    assert.throws(
      () =>
        createLease(ctx, {
          unitId: w.unitId,
          tenantId: w.tenantId,
          startDate: '2026-06-01',
          endDate: null,
          dueDay: 5,
          graceDays: 0,
          rentKes: null,
          depositKes: null,
        }),
      /overlaps/,
    );
    assert.throws(
      () =>
        createUnit(ctx, {
          propertyId: w.propertyId,
          code: 'A101',
          rentKes: 1,
          depositKes: 0,
          charges: [],
        }),
      /already used/,
    );
  });

  it('waiving later still balances', async () => {
    const { db, w, ctx } = await world();
    applyRun(ctx, '2026-11', { count: 1, total: 15_000 });
    const c = openCharges(db, w.leaseId)[0];
    assert.ok(c);
    waiveCharge(ctx, c.id, 15_000, 'Landlord agreed after the flood');
    assert.equal(leaseBalance(db, w.leaseId).outstanding, 0);
    assert.ok(verifyBooks(db).ok);
  });
});
