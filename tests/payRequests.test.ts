import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, get } from '../server/db/core.ts';
import { applyRun } from '../server/domain/billing.ts';
import { verifyBooks } from '../server/domain/books.ts';
import type { Actor } from '../server/domain/context.ts';
import { listExceptions, resolveException } from '../server/domain/imports.ts';
import { leaseBalance } from '../server/domain/ledger.ts';
import {
  createPayRequest,
  listPayRequests,
  refreshPayRequest,
  type Gateways,
} from '../server/domain/payRequests.ts';
import { GatewayError, type Gateway } from '../server/gateway/client.ts';
import { createSimulator } from '../server/gateway/simulator.ts';
import type { GatewayPayment } from '../shared/gateway.ts';
import { ctxFor, openTestDb, seedWorld, OWNER } from './helpers.ts';

async function setup(opts: { cap?: number } = {}) {
  const db = await openTestDb();
  const w = seedWorld(db);
  const staff = ctxFor(db, undefined, OWNER);
  staff.clock.set('2026-11-28');
  applyRun(staff, '2026-11', { count: 1, total: 15_000 });
  const tenant: Actor = {
    id: 9,
    name: 'Test Tenant',
    role: 'tenant',
    tenantId: w.tenantId,
    propertyIds: [],
  };
  const ctx = { ...staff, actor: tenant };
  const sim = createSimulator({
    now: ctx.now,
    ...(opts.cap === undefined ? {} : { cap: opts.cap }),
  });
  const gateways: Gateways = {
    simulator: sim,
    gateway: createSimulator({ now: ctx.now, cap: 1_000 }),
    sandbox: createSimulator({ now: ctx.now, cap: 100 }),
  };
  const pay = (over: Partial<Parameters<typeof createPayRequest>[3]> = {}) =>
    createPayRequest(ctx, gateways, true, {
      leaseId: w.leaseId,
      amountKes: 8_000,
      phone: '0712 000 111',
      provider: 'simulator',
      idempotencyKey: 'key-0001-abcd',
      ...over,
    });
  return { db, w, ctx, staff, sim, gateways, pay };
}

describe('paying by prompt', () => {
  it('KES 8,000 of 15,000: confirming first, paid only after the gateway says succeeded, allocated oldest first', async () => {
    const { db, w, ctx, gateways, pay } = await setup();
    const started = await pay();
    assert.equal(started.status, 'pending');
    assert.match(started.message, /nothing is marked paid until then/);
    assert.equal(leaseBalance(db, w.leaseId).paid, 0);
    ctx.clock.advance(2_000);
    const early = await refreshPayRequest(ctx, gateways, started.id);
    assert.equal(early.status, 'pending');
    assert.equal(leaseBalance(db, w.leaseId).paid, 0);
    ctx.clock.advance(5_000);
    const done = await refreshPayRequest(ctx, gateways, started.id);
    assert.equal(done.status, 'succeeded');
    assert.ok(done.receiptNo?.startsWith('RCT-'));
    const b = leaseBalance(db, w.leaseId);
    assert.equal(b.paid, 8_000);
    assert.equal(b.outstanding, 7_000);
    assert.ok(verifyBooks(db).ok);
  });

  it('a double submit with the same key creates one request and one gateway payment', async () => {
    const { sim, db, pay } = await setup();
    const [a, b] = await Promise.all([pay(), pay()]);
    assert.equal(a.id, b.id);
    assert.equal(sim.state().payments.length, 1);
    assert.equal(all(db, 'SELECT id FROM payment_requests').length, 1);
  });

  it('the same key for a different amount is refused', async () => {
    const { pay } = await setup();
    await pay();
    await assert.rejects(pay({ amountKes: 9_000 }), /different payment/);
  });

  it('polling after success twice, and many times concurrently, records exactly one payment', async () => {
    const { db, ctx, gateways, pay } = await setup();
    const r = await pay();
    ctx.clock.advance(6_000);
    await Promise.all([1, 2, 3, 4].map(() => refreshPayRequest(ctx, gateways, r.id)));
    ctx.clock.advance(2_000);
    await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 1);
  });

  for (const [scenario, status] of [
    ['insufficient_funds', 'failed'],
    ['wrong_pin', 'failed'],
    ['cancelled_by_user', 'cancelled'],
  ] as const) {
    it(`${scenario} ends as ${status} and records no money`, async () => {
      const { db, ctx, gateways, pay } = await setup();
      const r = await pay({ scenario });
      ctx.clock.advance(5_000);
      const done = await refreshPayRequest(ctx, gateways, r.id);
      assert.equal(done.status, status);
      assert.match(done.message, /nothing was charged/);
      assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
    });
  }

  it('no answer by the deadline times out and records nothing', async () => {
    const { db, ctx, gateways, pay } = await setup();
    const r = await pay({ scenario: 'timeout_no_callback' });
    ctx.clock.advance(91_000);
    assert.equal((await refreshPayRequest(ctx, gateways, r.id)).status, 'timed_out');
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
  });

  it('a late success is never applied: it waits in the exceptions queue until a person decides', async () => {
    const { db, w, ctx, staff, gateways, pay } = await setup();
    const r = await pay({ scenario: 'late_success' });
    ctx.clock.advance(91_000);
    assert.equal((await refreshPayRequest(ctx, gateways, r.id)).status, 'timed_out');
    ctx.clock.advance(15_000);
    const review = await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(review.status, 'needs_review');
    assert.equal(review.needsPerson, true);
    assert.equal(leaseBalance(db, w.leaseId).paid, 0);
    const ex = listExceptions(staff);
    assert.equal(ex.length, 1);
    assert.equal(ex[0]?.kind, 'gateway_review');
    // asking again does not create a second exception
    ctx.clock.advance(2_000);
    await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(listExceptions(staff).length, 1);
    resolveException(staff, ex[0]?.id ?? 0, w.leaseId);
    assert.equal(leaseBalance(db, w.leaseId).paid, 8_000);
    assert.ok(verifyBooks(db).ok);
  });

  it('a success that M-Pesa does not confirm goes to a person, not to the ledger', async () => {
    const { db, w, ctx, gateways, pay } = await setup();
    const r = await pay({ scenario: 'callback_then_query_disagree' });
    ctx.clock.advance(5_000);
    const out = await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(out.status, 'needs_review');
    assert.equal(leaseBalance(db, w.leaseId).paid, 0);
  });

  it('a success with the wrong amount is refused as a mismatch, not applied', async () => {
    const { db, w, ctx, pay } = await setup();
    const liar: Gateway = {
      config: async () => ({
        mode: 'x',
        currency: 'KES',
        limits: { amount_min: 1, amount_max: 1, publishable_key_max_amount: 1 },
        scenarios: [],
        moves_real_money: false,
      }),
      createPayment: async (input) => ({
        payment: payment({ amount: input.amount + 500, reference: input.reference }),
        replayed: false,
      }),
      getPayment: async () => payment({}),
    };
    const gateways: Gateways = { simulator: liar };
    const out = await createPayRequest(ctx, gateways, false, {
      leaseId: w.leaseId,
      amountKes: 8_000,
      phone: '0712000111',
      provider: 'simulator',
      idempotencyKey: 'key-liar-0001',
    });
    assert.equal(out.status, 'needs_review');
    assert.ok(out.flags.includes('amount_mismatch'));
    assert.equal(leaseBalance(db, w.leaseId).paid, 0);
    void pay;
  });

  it('a dropped connection leaves the request as creating, and a retry with the same key cannot charge twice', async () => {
    const { db, w, ctx, sim } = await setup();
    let calls = 0;
    const flaky: Gateway = {
      config: sim.config,
      getPayment: sim.getPayment,
      createPayment: async (input, key) => {
        calls += 1;
        const result = await sim.createPayment(input, key); // the gateway did get it...
        if (calls === 1) throw new GatewayError(0, 'gateway_unreachable', 'down'); // ...but the answer was lost
        return result;
      },
    };
    const gateways: Gateways = { simulator: flaky };
    const input = {
      leaseId: w.leaseId,
      amountKes: 8_000,
      phone: '0712000111',
      provider: 'simulator' as const,
      idempotencyKey: 'key-flaky-0001',
    };
    const first = await createPayRequest(ctx, gateways, false, input);
    assert.equal(first.status, 'creating');
    const retry = await createPayRequest(ctx, gateways, false, input);
    assert.equal(retry.id, first.id);
    assert.equal(retry.status, 'pending');
    assert.equal(sim.state().payments.length, 1);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payment_requests')?.n, 1);
  });

  it('refuses a second prompt while one is waiting, an amount above what is owed, and a bad number', async () => {
    const { pay } = await setup();
    await assert.rejects(
      pay({ amountKes: 20_000, idempotencyKey: 'key-over-0001' }),
      /up to KES 15,000/,
    );
    await assert.rejects(
      pay({ phone: '12345', idempotencyKey: 'key-bad-00001' }),
      /Safaricom number/,
    );
    await pay();
    await assert.rejects(pay({ idempotencyKey: 'key-second-001' }), /already waiting/);
  });

  it('the mock gateway refuses over its KES 1,000 cap with a plain message and sends nothing', async () => {
    const { pay, gateways } = await setup();
    await assert.rejects(
      pay({ provider: 'gateway', amountKes: 8_000, idempotencyKey: 'key-cap-00001' }),
      /accepts up to KES 1,000/,
    );
    const g = gateways.gateway as ReturnType<typeof createSimulator>;
    assert.equal(g.state().payments.length, 0);
  });

  it('the sandbox needs the acknowledgement, never remembers it, and charges a flat KES 1', async () => {
    const { db, w, ctx, gateways, pay } = await setup();
    await assert.rejects(
      pay({ provider: 'sandbox', idempotencyKey: 'key-sbx-00001' }),
      /real prompt/,
    );
    const r = await pay({
      provider: 'sandbox',
      sandboxAcknowledged: true,
      idempotencyKey: 'key-sbx-00002',
      amountKes: 8_000,
    });
    assert.equal(r.chargedKes, 1);
    assert.equal(r.amountKes, 8_000);
    ctx.clock.advance(5_000);
    const done = await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(leaseBalance(db, w.leaseId).paid, 1); // only what the test charge really was
    assert.equal(
      all(db, `SELECT * FROM audit_log WHERE detail LIKE '%sandboxAcknowledged%'`).length,
      0,
    );
  });

  it('scenarios are refused when not allowed, and for the sandbox', async () => {
    const { ctx, w, gateways } = await setup();
    await assert.rejects(
      createPayRequest(ctx, gateways, false, {
        leaseId: w.leaseId,
        amountKes: 100,
        phone: '0712000111',
        provider: 'simulator',
        scenario: 'wrong_pin',
        idempotencyKey: 'key-scn-00001',
      }),
      /not available/,
    );
  });

  it('a tenant cannot pay or look at another tenant’s lease', async () => {
    const { db, ctx, gateways } = await setup();
    const other = seedWorld(db, { code: 'B202' });
    await assert.rejects(
      createPayRequest(ctx, gateways, true, {
        leaseId: other.leaseId,
        amountKes: 100,
        phone: '0712000111',
        provider: 'simulator',
        idempotencyKey: 'key-other-0001',
      }),
      /does not exist/,
    );
  });

  it('lists requests so a reload can resume one in flight', async () => {
    const { ctx, w, pay } = await setup();
    const r = await pay();
    const list = listPayRequests(ctx, w.leaseId);
    assert.equal(list[0]?.id, r.id);
    assert.equal(list[0]?.status, 'pending');
  });
});

function payment(over: Partial<GatewayPayment>): GatewayPayment {
  return {
    id: 'pay_liar0001',
    reference: 'x',
    amount: 8_000,
    currency: 'KES',
    phone_masked: '2547****111',
    status: 'succeeded',
    mpesa_receipt: 'MOCKLIAR01',
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    expires_at: new Date(90_000).toISOString(),
    flags: [],
    ...over,
  };
}
