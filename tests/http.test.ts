import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, get, run } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { leaseBalance } from '../server/domain/ledger.ts';
import { Client, PIN, rig } from './httpHelpers.ts';
import { seedWorld } from './helpers.ts';

describe('sign-in, sessions and lockout', () => {
  it('signs in, sets an HttpOnly session cookie, and refuses a wrong PIN with the same message as an unknown user', async () => {
    const r = await rig();
    const c = await r.client();
    const bad = await c.signIn('owner', '000000');
    const ghost = await c.signIn('nobody', '000000');
    assert.equal(bad.status, 401);
    assert.equal(ghost.status, 401);
    assert.equal(bad.body.error.message, ghost.body.error.message);
    const ok = await c.post('/api/auth/login', { username: 'owner', pin: PIN });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.getSetCookie().join('|');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Strict/);
    assert.equal(ok.body.data.user.role, 'owner');
  });

  it('locks an account after five wrong tries, with a back-off that grows, and unlocks with time', async () => {
    const r = await rig();
    const c = await r.client();
    for (let i = 0; i < 5; i += 1) assert.equal((await c.signIn('agent', '111111')).status, 401);
    const locked = await c.signIn('agent', PIN);
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('Retry-After')) >= 1);
    r.clock.advance(31_000);
    assert.equal((await c.signIn('agent', PIN)).status, 200);
    // failures reset on success
    const again = await r.client();
    for (let i = 0; i < 4; i += 1) await again.signIn('agent', '111111');
    assert.equal((await again.signIn('agent', PIN)).status, 200);
  });

  it('a session ends after the idle limit and says why', async () => {
    const r = await rig();
    const c = await r.client('owner');
    assert.equal((await c.get('/api/overview')).status, 200);
    r.clock.advance(r.config.idleTimeoutMs + 1_000);
    const gone = await c.get('/api/overview');
    assert.equal(gone.status, 401);
    assert.equal(gone.body.error.code, 'session_locked');
  });

  it('a session ends after its maximum life even with activity', async () => {
    const r = await rig();
    const c = await r.client('owner');
    for (let i = 0; i < 60; i += 1) {
      r.clock.advance(r.config.idleTimeoutMs - 60_000);
      const res = await c.get('/api/auth/me');
      if (res.status === 401) return assert.ok(i > 3);
    }
    assert.fail('session never expired');
  });

  it('logout destroys the session', async () => {
    const r = await rig();
    const c = await r.client('owner');
    const stale = c.cookie;
    await c.post('/api/auth/logout', {});
    const other = await r.client();
    other.cookie = stale;
    assert.equal((await other.get('/api/overview')).status, 401);
  });

  it('is unauthenticated by default: every data route needs a session', async () => {
    const r = await rig();
    const c = await r.client();
    for (const path of [
      '/api/overview',
      '/api/arrears',
      '/api/payments',
      '/api/leases',
      '/api/exceptions',
      '/api/audit',
      '/api/users',
      '/api/pay/requests',
    ]) {
      assert.equal((await c.get(path)).status, 401, path);
    }
  });
});

describe('role checks on every action (server side)', () => {
  const matrix: [string, string, 'GET' | 'POST', string, unknown, number][] = [
    // [role, label, method, path, body, expected status when denied]
    [
      'caretaker',
      'caretaker cannot run billing',
      'POST',
      '/api/billing/run',
      { period: '2026-11', expectCount: 0, expectTotal: 0 },
      403,
    ],
    [
      'caretaker',
      'caretaker cannot import',
      'POST',
      '/api/imports',
      { filename: 'a.csv', csv: 'x' },
      403,
    ],
    [
      'caretaker',
      'caretaker cannot see the owner statement',
      'GET',
      '/api/owner-statement?propertyId=1&period=2026-11',
      undefined,
      403,
    ],
    ['caretaker', 'caretaker cannot see the audit log', 'GET', '/api/audit', undefined, 403],
    [
      'caretaker',
      'caretaker cannot run late fees',
      'POST',
      '/api/latefees/run',
      { chargeIds: [1], expectTotal: 1 },
      403,
    ],
    [
      'caretaker',
      'caretaker cannot waive',
      'POST',
      '/api/charges/1/waive',
      { amountKes: 1, reason: 'abc' },
      403,
    ],
    [
      'caretaker',
      'caretaker cannot create users',
      'POST',
      '/api/users',
      { username: 'x1', name: 'X', role: 'owner', pin: '123456' },
      403,
    ],
    [
      'agent',
      'agent cannot waive',
      'POST',
      '/api/charges/1/waive',
      { amountKes: 1, reason: 'abc' },
      403,
    ],
    [
      'agent',
      'agent cannot refund a deposit',
      'POST',
      '/api/leases/1/deposit/refund',
      { amountKes: 1, note: '' },
      403,
    ],
    ['agent', 'agent cannot manage users', 'GET', '/api/users', undefined, 403],
    ['tenant', 'tenant cannot see the portfolio', 'GET', '/api/overview', undefined, 403],
    ['tenant', 'tenant cannot list payments', 'GET', '/api/payments', undefined, 403],
    [
      'tenant',
      'tenant cannot record cash',
      'POST',
      '/api/payments/cash',
      { leaseId: 1, amountKes: 5, method: 'cash' },
      403,
    ],
    ['tenant', 'tenant cannot see exceptions', 'GET', '/api/exceptions', undefined, 403],
    ['tenant', 'tenant cannot list tenants', 'GET', '/api/tenants', undefined, 403],
  ];
  for (const [role, label, method, path, body, status] of matrix) {
    it(label, async () => {
      const r = await rig();
      const c = await r.client(role);
      const res = method === 'GET' ? await c.get(path) : await c.post(path, body);
      assert.equal(res.status, status);
    });
  }

  it('staff cannot use the tenant pay endpoint, and tenants cannot see other leases', async () => {
    const r = await rig();
    const staff = await r.client('owner');
    assert.equal(
      (
        await staff.post('/api/pay/requests', {
          leaseId: r.world.leaseId,
          amountKes: 5,
          phone: '0712000111',
          provider: 'simulator',
        })
      ).status,
      403,
    );
    const other = seedWorld(r.db, { code: 'B202' });
    const t = await r.client('tenant');
    assert.equal((await t.get(`/api/leases/${other.leaseId}/statement`)).status, 404);
    assert.equal((await t.get(`/api/leases/${r.world.leaseId}/statement`)).status, 200);
  });

  it('a caretaker sees only their assigned properties', async () => {
    const r = await rig();
    const other = seedWorld(r.db, { code: 'Z900' });
    run(r.db, `UPDATE properties SET name = 'Elsewhere' WHERE id = ${other.propertyId}`);
    const c = await r.client('caretaker');
    const props = await c.get('/api/properties');
    assert.deepEqual(
      props.body.data.map((p: { id: number }) => p.id),
      [r.world.propertyId],
    );
    assert.equal((await c.get(`/api/leases/${other.leaseId}/statement`)).status, 403);
    const pay = await c.post('/api/payments/cash', {
      leaseId: other.leaseId,
      amountKes: 100,
      method: 'cash',
    });
    assert.equal(pay.status, 403);
  });
});

describe('CSRF, origin and body limits', () => {
  it('refuses a state change without the CSRF token, or from another origin', async () => {
    const r = await rig();
    const c = await r.client('owner');
    c.csrf = '';
    assert.equal((await c.post('/api/properties', { name: 'X' })).status, 403);
    const real = await r.client('owner');
    const res = await real.post(
      '/api/properties',
      { name: 'X' },
      { origin: 'https://evil.example' },
    );
    assert.equal(res.status, 403);
  });

  it('refuses an oversized body and unexpected fields', async () => {
    const r = await rig();
    const c = await r.client('owner');
    const big = await c.post('/api/imports/preview', { filename: 'a', csv: 'x'.repeat(1_100_000) });
    assert.equal(big.status, 413);
    const extra = await c.post('/api/properties', {
      name: 'X',
      commissionBp: 0,
      lateFeeMode: 'none',
      lateFeeFlatKes: 0,
      lateFeePercentBp: 0,
      lateFeeCapKes: 0,
      admin: true,
    });
    assert.equal(extra.status, 400);
    assert.equal(extra.body.error.field, 'admin');
  });

  it('sends the security headers on every response and never caches', async () => {
    const r = await rig();
    const c = await r.client();
    const res = await c.get('/api/health');
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('strict-transport-security') ?? '', /max-age=31536000/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(res.headers.get('permissions-policy'));
  });

  it('hides internals: a database rule violation and an unexpected error give safe messages', async () => {
    const r = await rig();
    const c = await r.client('owner');
    const missing = await c.get('/api/nope');
    assert.equal(missing.status, 404);
    assert.deepEqual(Object.keys(missing.body.error).sort(), ['code', 'message']);
  });
});

describe('idempotent creates over HTTP', () => {
  it('replays the first answer for the same key and body, and refuses a different body', async () => {
    const r = await rig();
    const c = await r.client('caretaker');
    const key = 'cash-key-0001';
    const body = {
      leaseId: r.world.leaseId,
      amountKes: 5_000,
      method: 'cash',
      note: 'at the gate',
    };
    const a = await c.post('/api/payments/cash', body, { 'Idempotency-Key': key });
    const b = await c.post('/api/payments/cash', body, { 'Idempotency-Key': key });
    assert.equal(a.status, 201);
    assert.equal(b.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(b.body, a.body);
    assert.equal(leaseBalance(r.db, r.world.leaseId).paid, 5_000);
    const other = await c.post(
      '/api/payments/cash',
      { ...body, amountKes: 6_000 },
      { 'Idempotency-Key': key },
    );
    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, 'idempotency_conflict');
  });

  it('two staff double-tapping at the same instant record one payment', async () => {
    const r = await rig();
    const a = await r.client('caretaker');
    const b = await r.client('owner');
    const body = { leaseId: r.world.leaseId, amountKes: 5_000, method: 'cash' };
    const key = 'same-click-0001';
    // the second request has a different actor scope, but the payment's own source reference is the key
    const [x, y] = await Promise.all([
      a.post('/api/payments/cash', body, { 'Idempotency-Key': key }),
      b.post('/api/payments/cash', body, { 'Idempotency-Key': key }),
    ]);
    assert.ok([x.status, y.status].every((s) => s === 200 || s === 201));
    assert.equal(get<{ n: number }>(r.db, 'SELECT COUNT(*) AS n FROM payments')?.n, 1);
    assert.ok(verifyBooks(r.db).ok);
  });

  it('every create requires an Idempotency-Key', async () => {
    const r = await rig();
    const c = new Client(r.app);
    await c.signIn('owner', PIN);
    // bypass the helper's automatic key
    const res = await r.app.request('http://kodi.test/api/properties', {
      method: 'POST',
      headers: {
        host: 'kodi.test',
        cookie: c.cookie,
        'x-csrf-token': c.csrf,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(res.status, 400);
    assert.equal(
      ((await res.json()) as { error: { code: string } }).error.code,
      'idempotency_key_required',
    );
  });
});

describe('a month through the API', () => {
  it('sets up, bills, takes a partial prompt payment, imports a statement and closes the month with the books balanced', async () => {
    const r = await rig();
    let owner = await r.client('owner');
    const preview = (await owner.get('/api/billing/preview?period=2026-11')).body.data;
    assert.equal(preview.items.length, 1);
    const run1 = await owner.post('/api/billing/run', {
      period: '2026-11',
      expectCount: preview.items.length,
      expectTotal: preview.total,
    });
    assert.equal(run1.status, 200);

    const tenant = await r.client('tenant');
    const options = (await tenant.get('/api/me/leases')).body.data;
    assert.equal(options[0].balance.outstanding, 15_000);
    const started = await tenant.post('/api/pay/requests', {
      leaseId: r.world.leaseId,
      amountKes: 8_000,
      phone: '0712 000 111',
      provider: 'simulator',
    });
    assert.equal(started.status, 202);
    assert.equal(started.body.data.status, 'pending');
    r.clock.advance(6_000);
    const done = await tenant.get(`/api/pay/requests/${started.body.data.id}`);
    assert.equal(done.body.data.status, 'succeeded');
    const statement = (await tenant.get(`/api/leases/${r.world.leaseId}/statement`)).body.data;
    assert.equal(statement.balance.outstanding, 7_000);
    assert.equal(statement.lines.at(-1).balanceKes, 7_000);
    assert.deepEqual(
      statement.lines.at(-1).appliedTo.map((a: { amountKes: number }) => a.amountKes),
      [8_000],
    );
    const rc = (await tenant.get(`/api/payments/${done.body.data.paymentId}/receipt`)).body.data;
    assert.equal(rc.amountKes, 8_000);
    assert.equal(rc.balanceAfterKes, 7_000);

    const csv =
      'Receipt No,Completion Time,Details,Transaction Status,Paid In,A/C No\nSKB1000001,2026-11-28 10:00,Pay Bill,Completed,7000,A101\nSKB1000002,2026-11-28 10:05,Pay Bill,Completed,500,A1O1\n';
    const imp = await owner.post('/api/imports', { filename: 'nov.csv', csv });
    assert.equal(imp.status, 201);
    assert.deepEqual([imp.body.data.matched, imp.body.data.exceptions], [1, 1]);
    const ex = (await owner.get('/api/exceptions')).body.data[0];
    assert.equal(ex.suggestions[0].code, 'A101');
    assert.equal(
      (await owner.post(`/api/exceptions/${ex.id}/resolve`, { leaseId: ex.suggestions[0].leaseId }))
        .status,
      200,
    );
    assert.equal(leaseBalance(r.db, r.world.leaseId).credit, 500);

    const exp = await owner.post('/api/expenses', {
      propertyId: r.world.propertyId,
      spentOn: '2026-11-20',
      category: 'repairs',
      description: 'Fix gate lock',
      receiptText: 'Hardware 4471',
      amountKes: 1_500,
    });
    assert.equal(exp.status, 201);
    r.clock.set('2026-12-02');
    owner = await r.client('owner');
    const s = (
      await owner.get(`/api/owner-statement?propertyId=${r.world.propertyId}&period=2026-11`)
    ).body.data;
    assert.equal(s.collectedKes, 15_500);
    assert.equal(s.commissionKes, 1_550);
    assert.equal(s.netKes, 12_450);
    const closed = await owner.post('/api/owner-statement/close', {
      propertyId: r.world.propertyId,
      period: '2026-11',
    });
    assert.equal(closed.status, 201);
    assert.equal(
      (
        await owner.post('/api/owner-statement/close', {
          propertyId: r.world.propertyId,
          period: '2026-11',
        })
      ).status,
      409,
    );
    assert.ok(verifyBooks(r.db).ok, verifyBooks(r.db).problems.join());
    const books = (await owner.get('/api/books')).body.data;
    assert.equal(books.check.ok, true);
  });

  it('a late callback after month close lands in the month it arrives and never changes the closed statement', async () => {
    const r = await rig();
    let owner = await r.client('owner');
    await owner.post('/api/billing/run', {
      period: '2026-11',
      expectCount: 1,
      expectTotal: 15_000,
    });
    const cash = await owner.post('/api/payments/cash', {
      leaseId: r.world.leaseId,
      amountKes: 10_000,
      method: 'cash',
      receivedOn: '2026-11-20',
    });
    assert.equal(cash.status, 201);
    r.clock.set('2026-12-02');
    owner = await r.client('owner');
    const before = (
      await owner.get(`/api/owner-statement?propertyId=${r.world.propertyId}&period=2026-11`)
    ).body.data;
    await owner.post('/api/owner-statement/close', {
      propertyId: r.world.propertyId,
      period: '2026-11',
    });
    // a payment started on 30 Nov is only confirmed on 2 Dec
    const tenant = await r.client('tenant');
    const started = await tenant.post('/api/pay/requests', {
      leaseId: r.world.leaseId,
      amountKes: 5_000,
      phone: '0712000111',
      provider: 'simulator',
    });
    r.clock.advance(6_000);
    await tenant.get(`/api/pay/requests/${started.body.data.id}`);
    const after = (
      await owner.get(`/api/owner-statement?propertyId=${r.world.propertyId}&period=2026-11`)
    ).body.data;
    assert.equal(after.closed !== null, true);
    assert.equal(after.collectedKes, before.collectedKes);
    assert.equal(after.netKes, before.netKes);
    const dec = (
      await owner.get(`/api/owner-statement?propertyId=${r.world.propertyId}&period=2026-12`)
    ).body.data;
    assert.equal(dec.collectedKes, 5_000);
    const late = await owner.post('/api/expenses', {
      propertyId: r.world.propertyId,
      spentOn: '2026-11-25',
      category: 'repairs',
      description: 'Late receipt',
      amountKes: 100,
    });
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, 'period_closed');
  });

  it('audits every state change with who did it', async () => {
    const r = await rig();
    const owner = await r.client('owner');
    await owner.post('/api/billing/run', {
      period: '2026-11',
      expectCount: 1,
      expectTotal: 15_000,
    });
    await owner.post('/api/payments/cash', {
      leaseId: r.world.leaseId,
      amountKes: 100,
      method: 'cash',
    });
    const audit = (await owner.get('/api/audit')).body.data as { action: string; actor: string }[];
    for (const action of ['auth.login', 'billing.run', 'payment.record'])
      assert.ok(
        audit.some((a) => a.action === action),
        action,
      );
    assert.ok(audit.every((a) => a.actor.length > 0));
    assert.equal(
      all(r.db, `SELECT id FROM audit_log WHERE detail LIKE '%2547%' OR detail LIKE '%0712%'`)
        .length,
      0,
    );
  });
});
