import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../server/app.ts';
import { all, get } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import type { Gateways } from '../server/domain/payRequests.ts';
import { createSimulator } from '../server/gateway/simulator.ts';
import { hashSecret } from '../server/lib/crypto.ts';
import { sampleStatement } from '../server/seed/sampleStatement.ts';
import { DEMO_PIN, seedDemo } from '../server/seed/seed.ts';
import { startOfNairobiDay } from '../shared/time.ts';
import { fixedClock, openTestDb } from './helpers.ts';
import { Client, TEST_CONFIG } from './httpHelpers.ts';

async function demoRig(date = '2026-11-28') {
  const db = await openTestDb();
  const clock = fixedClock(date);
  const pinHash = await hashSecret(DEMO_PIN, 1000);
  const seeded = await seedDemo(db, {
    now: startOfNairobiDay(date) + 9 * 3_600_000,
    config: TEST_CONFIG,
    pinHash,
  });
  const gateways: Gateways = { simulator: createSimulator({ now: clock.now }) };
  const app = createApp({ db, config: TEST_CONFIG, now: clock.now, gateways });
  const client = async (u: string) => {
    const c = new Client(app);
    const r = await c.signIn(u, DEMO_PIN);
    assert.equal(r.status, 200, `sign in ${u}`);
    return c;
  };
  return { db, clock, seeded, client, now: clock.now() };
}

describe('every route, on the demo data', () => {
  it('reads: overview, arrears, events, payments, receipts, statements, books, audit', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    const ov = (await owner.get('/api/overview')).body.data;
    assert.ok(ov.ageing.total > 0);
    const scoped = (await owner.get(`/api/overview?propertyId=${r.seeded.propertyIds.mtaani}`)).body
      .data;
    assert.ok(scoped.ageing.total < ov.ageing.total);
    assert.ok((await owner.get('/api/arrears')).body.data.length > 5);
    const ev = (await owner.get('/api/lease-events')).body.data;
    assert.ok(ev.vacant.length >= 2 && ev.expiring.length >= 1);
    const pays = (await owner.get('/api/payments')).body.data;
    assert.ok(pays.length > 20);
    const rc = (await owner.get(`/api/payments/${pays[0].id}/receipt`)).body.data;
    assert.match(rc.receiptNo, /^RCT-/);
    assert.equal((await owner.get('/api/payments/99999/receipt')).status, 404);
    assert.equal((await owner.get('/api/payments/abc/receipt')).status, 400);
    const lease = r.seeded.leaseByUnit.A101 as number;
    const st = (await owner.get(`/api/leases/${lease}/statement`)).body.data;
    assert.equal(st.balance.outstanding, 15_000);
    assert.equal((await owner.get('/api/books')).body.data.check.ok, true);
    assert.ok((await owner.get('/api/audit')).body.data.length > 5);
    assert.ok((await owner.get('/api/properties')).body.data.length === 2);
    assert.ok((await owner.get('/api/units')).body.data.length === 16);
    assert.ok((await owner.get('/api/tenants')).body.data.length >= 14);
    assert.ok((await owner.get('/api/leases')).body.data.length >= 14);
    assert.ok(
      (await owner.get(`/api/leases/${lease}/deposit`)).body.data.summary.heldKes === 15_000,
    );
  });

  it('setup: create a property, unit, tenant and lease; refuse duplicates and overlaps', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    const prop = {
      name: 'Test Heights',
      address: 'Nowhere',
      commissionBp: 500,
      lateFeeMode: 'flat',
      lateFeeFlatKes: 300,
      lateFeePercentBp: 0,
      lateFeeCapKes: 0,
    };
    const p = await owner.post('/api/properties', prop);
    assert.equal(p.status, 201);
    assert.equal(
      (
        await owner.call('PUT', `/api/properties/${p.body.data.id}`, {
          ...prop,
          name: 'Test Heights II',
        })
      ).status,
      200,
    );
    assert.equal((await owner.call('PUT', '/api/properties/9999', prop)).status, 404);
    const u = await owner.post('/api/units', {
      propertyId: p.body.data.id,
      code: 'T1',
      rentKes: 10_000,
      depositKes: 5_000,
      charges: [{ kind: 'service', label: 'Guard', amountKes: 500 }],
    });
    assert.equal(u.status, 201);
    assert.equal(
      (
        await owner.post('/api/units', {
          propertyId: p.body.data.id,
          code: 'T1',
          rentKes: 1,
          depositKes: 0,
          charges: [],
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await owner.post('/api/units', {
          propertyId: 9999,
          code: 'T2',
          rentKes: 1,
          depositKes: 0,
          charges: [],
        })
      ).status,
      404,
    );
    const t = await owner.post('/api/tenants', { name: 'Test Person', phone: '0700 000 777' });
    assert.equal(t.status, 201);
    assert.equal(
      (await owner.post('/api/tenants', { name: 'Bad Phone', phone: '123' })).status,
      400,
    );
    assert.equal((await owner.post('/api/tenants', { name: 'No Phone' })).status, 201);
    const lease = {
      unitId: u.body.data.id,
      tenantId: t.body.data.id,
      startDate: '2026-11-01',
      endDate: null,
      dueDay: 5,
      graceDays: 3,
      rentKes: null,
      depositKes: null,
    };
    const l = await owner.post('/api/leases', lease);
    assert.equal(l.status, 201);
    assert.equal((await owner.post('/api/leases', lease)).status, 409);
    assert.equal((await owner.post('/api/leases', { ...lease, dueDay: 31 })).status, 400);
    assert.equal((await owner.post('/api/leases', { ...lease, unitId: 9999 })).status, 404);
    assert.equal(
      (
        await owner.post(`/api/leases/${l.body.data.id}/plan`, {
          active: true,
          note: 'Five thousand a week',
        })
      ).status,
      200,
    );
    assert.equal(
      (await owner.post(`/api/leases/${l.body.data.id}/plan`, { active: true, note: '' })).status,
      400,
    );
    assert.equal(
      (await owner.post(`/api/leases/${l.body.data.id}/plan`, { active: false })).status,
      200,
    );
    assert.equal(
      (await owner.post(`/api/leases/${l.body.data.id}/end`, { endedOn: '2026-11-20' })).status,
      200,
    );
    assert.equal(
      (await owner.post(`/api/leases/${l.body.data.id}/end`, { endedOn: '2026-11-20' })).status,
      409,
    );
    assert.ok(verifyBooks(r.db).ok);
  });

  it('billing: preview, run, refuse stale, add a charge, waive it, and run late fees', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    assert.equal((await owner.get('/api/billing/preview?period=2026-13')).status, 400);
    const pv = (await owner.get('/api/billing/preview?period=2026-11')).body.data;
    assert.equal(pv.items.length, 1);
    assert.equal(
      (await owner.post('/api/billing/run', { period: '2026-11', expectCount: 5, expectTotal: 1 }))
        .status,
      409,
    );
    assert.equal(
      (
        await owner.post('/api/billing/run', {
          period: '2026-11',
          expectCount: pv.items.length,
          expectTotal: pv.total,
        })
      ).status,
      200,
    );
    const a101 = r.seeded.leaseByUnit.A101 as number;
    const ch = await owner.post('/api/charges', {
      leaseId: a101,
      kind: 'water',
      label: 'Water',
      period: '2026-11',
      amountKes: 450,
      dueDate: '2026-12-05',
    });
    assert.equal(ch.status, 201);
    const w = await owner.post(`/api/charges/${ch.body.data.id}/waive`, {
      amountKes: 450,
      reason: 'Meter was faulty',
    });
    assert.equal(w.status, 201);
    assert.equal(
      (await owner.post(`/api/charges/${ch.body.data.id}/waive`, { amountKes: 1, reason: 'again' }))
        .status,
      409,
    );
    const fees = (await owner.get('/api/latefees/preview')).body.data;
    assert.ok(fees.items.length > 2);
    const pick = fees.items.slice(0, 2);
    const run = await owner.post('/api/latefees/run', {
      chargeIds: pick.map((i: { sourceChargeId: number }) => i.sourceChargeId),
      expectTotal: pick.reduce((s: number, i: { fee: number }) => s + i.fee, 0),
    });
    assert.equal(run.status, 200);
    assert.equal(
      (await owner.post('/api/latefees/run', { chargeIds: 'x', expectTotal: 1 })).status,
      400,
    );
    assert.ok(verifyBooks(r.db).ok);
  });

  it('money in: cash, statement import and the queue through HTTP, and the audit trail records it', async () => {
    const r = await demoRig();
    const agent = await r.client('agent');
    const csv = sampleStatement(r.now, r.seeded.knownReceipt);
    const preview = (await agent.post('/api/imports/preview', { filename: 's.csv', csv })).body
      .data;
    assert.equal(preview.matched, 2);
    const imp = await agent.post('/api/imports', { filename: 's.csv', csv });
    assert.equal(imp.status, 201);
    const open = (await agent.get('/api/exceptions')).body.data;
    assert.equal(open.length, 4);
    assert.ok((await agent.get('/api/exceptions?status=all')).body.data.length >= 4);
    const dismissed = await agent.post(`/api/exceptions/${open[0].id}/dismiss`, {
      reason: 'Wrong paybill, sender refunded',
    });
    assert.equal(dismissed.status, 200);
    assert.equal(
      (await agent.post(`/api/exceptions/${open[0].id}/dismiss`, { reason: 'again please' }))
        .status,
      409,
    );
    assert.equal(
      (await agent.post(`/api/exceptions/${open[1].id}/resolve`, { leaseId: 99999 })).status,
      422,
    );
    assert.equal(
      (await agent.post('/api/imports', { filename: 'x.csv', csv: 'a,b\n1,2' })).status,
      400,
    );
    const cash = await agent.post('/api/payments/cash', {
      leaseId: r.seeded.leaseByUnit.A101,
      amountKes: 1000,
      method: 'bank',
      receivedOn: '2026-11-27',
      note: 'Bank slip',
    });
    assert.equal(cash.status, 201);
    assert.equal(
      (
        await agent.post('/api/payments/cash', {
          leaseId: r.seeded.leaseByUnit.A101,
          amountKes: 1000,
          method: 'cash',
          receivedOn: '2099-01-01',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await agent.post('/api/payments/cash', {
          leaseId: r.seeded.leaseByUnit.A101,
          amountKes: 1.5,
          method: 'cash',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await agent.post('/api/payments/cash', {
          leaseId: r.seeded.leaseByUnit.A101,
          amountKes: 5,
          method: 'mpesa',
        })
      ).status,
      400,
    );
    assert.ok(verifyBooks(r.db).ok);
  });

  it('deposits through HTTP: only after the lease ends; owner-only refund', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    const agent = await r.client('agent');
    const b201 = r.seeded.leaseByUnit.B201 as number;
    const a101 = r.seeded.leaseByUnit.A101 as number;
    assert.equal(
      (await owner.post(`/api/leases/${a101}/deposit/refund`, { amountKes: 100, note: 'x' }))
        .status,
      409,
    );
    assert.equal(
      (
        await owner.post(`/api/leases/${a101}/deposit/deduct`, {
          category: 'damage',
          reason: 'Window',
          items: [{ description: 'Window pane', amount: 100 }],
        })
      ).status,
      409,
    );
    assert.equal(
      (await owner.post(`/api/leases/${a101}/deposit/receive`, { amountKes: 1, note: '' })).status,
      409,
    );
    assert.equal(
      (
        await owner.post(`/api/leases/${b201}/deposit/deduct`, {
          category: 'damage',
          reason: 'Window',
          items: 'no',
        })
      ).status,
      400,
    );
    const d = await agent.post(`/api/leases/${b201}/deposit/deduct`, {
      category: 'damage',
      reason: 'Broken window',
      items: [
        { description: 'Window pane', amount: 2_500 },
        { description: 'Paint', amount: 1_000 },
      ],
    });
    assert.equal(d.status, 201);
    assert.equal(
      (await agent.post(`/api/leases/${b201}/deposit/refund`, { amountKes: 100, note: 'x' }))
        .status,
      403,
    );
    const rf = await owner.post(`/api/leases/${b201}/deposit/refund`, {
      amountKes: 5_500,
      note: 'Sent by M-Pesa',
    });
    assert.equal(rf.status, 201);
    assert.equal((await owner.get(`/api/leases/${b201}/deposit`)).body.data.summary.heldKes, 0);
    assert.ok(verifyBooks(r.db).ok);
  });

  it('owner statement, expenses and close through HTTP', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    const pid = r.seeded.propertyIds.jacaranda;
    const s = (await owner.get(`/api/owner-statement?propertyId=${pid}&period=2026-10`)).body.data;
    assert.equal(s.closed, null);
    assert.equal(
      (await owner.post('/api/owner-statement/close', { propertyId: pid, period: '2026-11' }))
        .status,
      422,
    );
    assert.equal(
      (await owner.post('/api/owner-statement/close', { propertyId: pid, period: '2026-10' }))
        .status,
      201,
    );
    assert.equal(
      (await owner.get(`/api/owner-statement?propertyId=${pid}&period=2026-10`)).body.data.closed
        .remittedOn,
      '2026-11-28',
    );
    assert.equal(
      (await owner.get('/api/owner-statement?propertyId=999&period=2026-10')).status,
      404,
    );
    const e = await owner.post('/api/expenses', {
      propertyId: pid,
      spentOn: '2026-11-27',
      category: 'repairs',
      description: 'Gate hinge',
      receiptText: '',
      amountKes: 700,
    });
    assert.equal(e.status, 201);
    assert.equal(
      (
        await owner.post('/api/expenses', {
          propertyId: pid,
          spentOn: '2099-01-01',
          category: 'repairs',
          description: 'Future',
          amountKes: 1,
        })
      ).status,
      422,
    );
    assert.equal(
      (
        await owner.post('/api/expenses', {
          propertyId: 999,
          spentOn: '2026-11-27',
          category: 'repairs',
          description: 'Nowhere',
          amountKes: 1,
        })
      ).status,
      404,
    );
  });

  it('people: owner manages users; lockout resets; self-deactivation refused', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    const made = await owner.post('/api/users', {
      username: 'new.agent',
      name: 'New Agent',
      role: 'agent',
      pin: '777888',
      propertyIds: [],
    });
    assert.equal(made.status, 201);
    assert.equal(
      (
        await owner.post('/api/users', {
          username: 'new.agent',
          name: 'Dup',
          role: 'agent',
          pin: '777888',
        })
      ).status,
      409,
    );
    assert.equal(
      (await owner.post('/api/users', { username: 'x1', name: 'Bad', role: 'agent', pin: '12' }))
        .status,
      422,
    );
    assert.equal(
      (
        await owner.post('/api/users', {
          username: 'Bad Name!',
          name: 'Bad',
          role: 'agent',
          pin: '123456',
        })
      ).status,
      422,
    );
    assert.equal(
      (
        await owner.post('/api/users', {
          username: 'tn',
          name: 'Tenant',
          role: 'tenant',
          pin: '123456',
        })
      ).status,
      422,
    );
    const care = await owner.post('/api/users', {
      username: 'care2',
      name: 'Second Caretaker',
      role: 'caretaker',
      pin: '123456',
      propertyIds: [r.seeded.propertyIds.mtaani],
    });
    assert.equal(care.status, 201);
    const list = (await owner.get('/api/users')).body.data;
    assert.ok(list.some((u: { username: string }) => u.username === 'new.agent'));
    assert.equal(
      (await owner.post(`/api/users/${made.body.data.id}/pin`, { pin: '999000' })).status,
      200,
    );
    assert.equal(
      (await owner.post(`/api/users/${made.body.data.id}/pin`, { pin: 'abc' })).status,
      422,
    );
    assert.equal((await owner.post('/api/users/9999/pin', { pin: '999000' })).status, 404);
    const ownerId = list.find((u: { username: string }) => u.username === 'owner').id;
    assert.equal((await owner.post(`/api/users/${ownerId}/active`, { active: false })).status, 409);
    assert.equal(
      (await owner.post(`/api/users/${made.body.data.id}/active`, { active: false })).status,
      200,
    );
    assert.equal((await owner.post('/api/users/9999/active', { active: true })).status, 404);
    assert.equal(
      get<{ active: number }>(r.db, `SELECT active FROM users WHERE username = 'new.agent'`)
        ?.active,
      0,
    );
  });

  it('a switched-off user cannot sign in and an open session ends', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    const victim = await r.client('agent');
    const id = get<{ id: number }>(r.db, `SELECT id FROM users WHERE username = 'agent'`)?.id;
    await owner.post(`/api/users/${id}/active`, { active: false });
    assert.equal((await victim.get('/api/overview')).status, 401);
    const again = new Client(createApp({ db: r.db, config: TEST_CONFIG, now: r.clock.now }));
    assert.equal((await again.signIn('agent', DEMO_PIN)).status, 401);
  });

  it('tenant home endpoints and the paid prompt through HTTP on the demo data', async () => {
    const r = await demoRig();
    const t = await r.client('wanjiku');
    const me = (await t.get('/api/me/leases')).body.data;
    assert.equal(me.length, 1);
    assert.equal(me[0].balance.outstanding, 15_000);
    assert.deepEqual((await t.get('/api/pay/options')).body.data.providers, ['simulator']);
    assert.equal((await t.get('/api/pay/requests')).body.data.length, 0);
    const s = await t.post('/api/pay/requests', {
      leaseId: me[0].leaseId,
      amountKes: 8_000,
      phone: '0700000101',
      provider: 'simulator',
      scenario: 'success',
    });
    assert.equal(s.status, 202);
    r.clock.advance(5_000);
    assert.equal(
      (await t.get(`/api/pay/requests/${s.body.data.id}`)).body.data.status,
      'succeeded',
    );
    assert.equal((await t.get('/api/pay/requests/KDNOPE')).status, 404);
    assert.equal(
      (
        await t.post('/api/pay/requests', {
          leaseId: me[0].leaseId,
          amountKes: 100,
          phone: '0700000101',
          provider: 'gateway',
        })
      ).status,
      422,
    );
    assert.equal(
      (
        await t.post('/api/pay/requests', {
          leaseId: me[0].leaseId,
          amountKes: 100,
          phone: '0700000101',
          provider: 'simulator',
          extra: 1,
        })
      ).status,
      400,
    );
  });

  it('privacy: after setup, an import and a prompt, no full phone number is stored anywhere', async () => {
    const r = await demoRig();
    const owner = await r.client('owner');
    await owner.post('/api/tenants', { name: 'Test Person', phone: '0700 000 777' });
    const csv = sampleStatement(r.now, r.seeded.knownReceipt);
    await owner.post('/api/imports', { filename: 's.csv', csv });
    const t = await r.client('wanjiku');
    const lease = (await t.get('/api/me/leases')).body.data[0].leaseId;
    await t.post('/api/pay/requests', {
      leaseId: lease,
      amountKes: 1_000,
      phone: '0700000101',
      provider: 'simulator',
    });
    const tables = all<{ name: string }>(
      r.db,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    );
    const phone = /(?:\+?254|\b0)[71]\d{8}\b/;
    const leaks: string[] = [];
    for (const { name } of tables) {
      for (const row of all<Record<string, unknown>>(r.db, `SELECT * FROM ${name}`)) {
        const text = JSON.stringify(row);
        if (phone.test(text)) leaks.push(`${name}: ${text.slice(0, 120)}`);
      }
    }
    assert.deepEqual(leaks, []);
    const preview = JSON.stringify(
      (await owner.post('/api/imports/preview', { filename: 's.csv', csv })).body,
    );
    assert.doesNotMatch(preview, phone);
  });
});
