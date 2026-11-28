import { Hono } from 'hono/tiny';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { can, type Permission } from '../shared/permissions.ts';
import { maskPhone, normalisePhone } from '../shared/phone.ts';
import { nairobiDate, startOfNairobiDay } from '../shared/time.ts';
import {
  COOKIE_NAME,
  createUser,
  csrfOk,
  listUsers,
  loadSession,
  login,
  logout,
  resetPin,
  setUserActive,
} from './auth.ts';
import type { Config } from './config.ts';
import { all, get } from './db/core.ts';
import type { Db } from './db/core.ts';
import { addOneOffCharge, applyRun, previewRun } from './domain/billing.ts';
import { verifyBooks } from './domain/books.ts';
import type { Ctx } from './domain/context.ts';
import {
  deductDeposit,
  depositEntries,
  depositSummary,
  receiveDeposit,
  refundDeposit,
} from './domain/deposits.ts';
import {
  applyImport,
  dismissException,
  listExceptions,
  previewImport,
  resolveException,
} from './domain/imports.ts';
import { applyLateFees, previewLateFees } from './domain/lateFees.ts';
import { trialBalance } from './domain/journal.ts';
import { recordPayment, waiveCharge } from './domain/ledger.ts';
import {
  createPayRequest,
  listPayRequests,
  refreshPayRequest,
  type Gateways,
} from './domain/payRequests.ts';
import {
  arrears,
  closeStatement,
  leaseEvents,
  leaseInfos,
  listPayments,
  overview,
  ownerStatement,
  receipt,
  recordExpense,
  tenantStatement,
} from './domain/reports.ts';
import { assertLease, assertProperty, propertyFilter } from './domain/scope.ts';
import {
  createLease,
  createProperty,
  createTenant,
  createUnit,
  endLease,
  setPaymentPlan,
  updateProperty,
} from './domain/setup.ts';
import { hmacHex, randomHex, sha256Hex } from './lib/crypto.ts';
import {
  badRequest,
  conflict,
  forbidden,
  HttpError,
  notFound,
  unauthorized,
} from './lib/errors.ts';
import * as v from './lib/validate.ts';

export interface AppDeps {
  db: Db;
  config: Config;
  now?: () => number;
  gateways?: Gateways;
}

type Env = {
  Variables: {
    ctx: Ctx;
    csrf: string;
    text: string;
    requestId: string;
    sessionState: 'ok' | 'idle' | 'none';
  };
};
type C = Context<Env>;

const MAX_BODY = 1_048_576;
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function createApp({ db, config, now = Date.now, gateways = {} }: AppDeps) {
  const app = new Hono<Env>();
  const hashPhone = (p: string) => hmacHex(config.phoneHashKey, p);
  const running = new Map<string, Promise<void>>();

  app.use('*', async (c, next) => {
    const requestId = c.req.header('x-request-id') ?? randomHex(6);
    c.header('X-Request-Id', requestId);
    c.set('requestId', requestId);
    c.set('text', '');
    await next();
    c.header('Content-Security-Policy', CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    c.header('Cache-Control', 'no-store');
  });

  // Cookie auth, so a state-changing request must come from this origin and echo the CSRF token.
  app.use('/api/*', async (c, next) => {
    const method = c.req.method;
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    if (mutating) {
      const origin = c.req.header('origin');
      const host = c.req.header('host');
      if (origin) {
        let originHost = '';
        try {
          originHost = new URL(origin).host;
        } catch {
          /* rejected below */
        }
        if (!host || originHost !== host) throw forbidden('That request came from another site.');
      }
      const len = Number(c.req.header('content-length') ?? 0);
      if (len > MAX_BODY) throw new HttpError(413, 'too_large', 'That request is too large.');
      const text = await c.req.text();
      if (text.length > MAX_BODY)
        throw new HttpError(413, 'too_large', 'That request is too large.');
      c.set('text', text);
    }
    const session = await loadSession(db, config, now, getCookie(c, COOKIE_NAME));
    const requestId = c.get('requestId');
    if (session && session !== 'idle') {
      c.set('ctx', { db, now, actor: session.actor, requestId });
      c.set('csrf', session.csrf);
      c.set('sessionState', 'ok');
      if (mutating && !csrfOk(c.req.header('x-csrf-token'), session.csrf))
        throw forbidden('Your page is out of date. Reload and try again.');
    } else {
      c.set('sessionState', session === 'idle' ? 'idle' : 'none');
    }
    await next();
  });

  const need = (): Ctx => {
    throw unauthorized();
  };
  const ctxOf = (c: C): Ctx => {
    const ctx = c.get('ctx') as Ctx | undefined;
    if (!ctx) {
      if (c.get('sessionState') === 'idle') {
        deleteCookie(c, COOKIE_NAME, { path: '/' });
        throw new HttpError(
          401,
          'session_locked',
          'You were signed out after a few minutes of no activity. Sign in again.',
        );
      }
      return need();
    }
    return ctx;
  };
  const perm =
    (p: Permission): MiddlewareHandler<Env> =>
    async (c, next) => {
      const ctx = ctxOf(c);
      if (!can(ctx.actor.role, p)) throw forbidden(`Your role (${ctx.actor.role}) cannot do that.`);
      await next();
    };
  const json = (c: C): Record<string, unknown> => {
    try {
      return v.asObject(JSON.parse(c.get('text') || 'null'));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw badRequest('Send a JSON object.');
    }
  };

  /**
   * Every create needs an Idempotency-Key. The same key with the same body returns the first answer
   * and does nothing again; the same key with a different body is refused. Concurrent repeats wait
   * for the first to finish.
   */
  const idem: MiddlewareHandler<Env> = async (c, next) => {
    const ctx = ctxOf(c);
    const key = c.req.header('idempotency-key') ?? '';
    if (!/^[\x21-\x7e]{8,128}$/.test(key))
      throw badRequest(
        'Send an Idempotency-Key header of 8 to 128 characters.',
        undefined,
        'idempotency_key_required',
      );
    const scope = `${ctx.actor.id}|${c.req.method} ${c.req.path}`;
    const hash = await sha256Hex(c.get('text'));
    const id = `${scope}|${key}`;
    const prior = running.get(id);
    if (prior) await prior.catch(() => undefined);
    const stored = get<{ request_hash: string; status: number; response: string }>(
      db,
      'SELECT request_hash, status, response FROM idempotency_keys WHERE key = ? AND scope = ?',
      key,
      scope,
    );
    if (stored) {
      if (stored.request_hash !== hash)
        throw conflict(
          'That Idempotency-Key was already used for a different request.',
          'idempotency_conflict',
        );
      return new Response(stored.response, {
        status: stored.status,
        headers: { 'Content-Type': 'application/json', 'Idempotent-Replayed': 'true' },
      });
    }
    let release: () => void = () => undefined;
    running.set(id, new Promise<void>((r) => (release = r)));
    try {
      await next();
      const res = c.res;
      if (res.status >= 200 && res.status < 300) {
        const body = await res.clone().text();
        db.prepare(
          'INSERT OR IGNORE INTO idempotency_keys (key, scope, request_hash, status, response, created_at) VALUES (?,?,?,?,?,?)',
        ).run(key, scope, hash, res.status, body, now());
      }
    } finally {
      running.delete(id);
      release();
    }
    return undefined;
  };

  const optId = (c: C, name: string): number | undefined => {
    const raw = c.req.query(name);
    return raw === undefined || raw === '' ? undefined : v.id(raw, name);
  };
  const keyOf = (c: C): string => c.req.header('idempotency-key') as string;

  // ---- auth -------------------------------------------------------------------------------
  app.get('/api/health', (c) => c.json({ ok: true }));

  app.post('/api/auth/login', async (c) => {
    const body = json(c);
    v.only(body, ['username', 'pin']);
    const username = v.str(body, 'username', { max: 40 });
    const pin = typeof body.pin === 'string' ? body.pin : '';
    const s = await login(db, config, now, username, pin);
    setCookie(c, COOKIE_NAME, s.token, {
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: Math.floor(config.sessionTtlMs / 1000),
    });
    const ctx: Ctx = { db, now, actor: s.actor, requestId: 'login' };
    db.prepare(
      `INSERT INTO audit_log (at, actor_id, actor_name, actor_role, action, entity, entity_id, request_id) VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      now(),
      s.actor.id,
      s.actor.name,
      s.actor.role,
      'auth.login',
      'user',
      String(s.actor.id),
      ctx.requestId,
    );
    return c.json({ data: { csrf: s.csrf, user: publicUser(s.actor) } });
  });

  app.post('/api/auth/logout', async (c) => {
    await logout(db, getCookie(c, COOKIE_NAME));
    deleteCookie(c, COOKIE_NAME, { path: '/' });
    return c.json({ data: { ok: true } });
  });

  app.get('/api/auth/me', (c) => {
    const ctx = ctxOf(c);
    return c.json({
      data: {
        csrf: c.get('csrf'),
        user: publicUser(ctx.actor),
        today: nairobiDate(now()),
        demo: config.demo,
        allowScenarios: config.allowScenarios,
        idleTimeoutMs: config.idleTimeoutMs,
      },
    });
  });

  // ---- reports and reads ----------------------------------------------------------------------
  app.get('/api/overview', perm('portfolio.view'), (c) =>
    c.json({ data: overview(ctxOf(c), optId(c, 'propertyId')) }),
  );
  app.get('/api/arrears', perm('portfolio.view'), (c) =>
    c.json({ data: arrears(ctxOf(c), optId(c, 'propertyId')) }),
  );
  app.get('/api/lease-events', perm('portfolio.view'), (c) =>
    c.json({ data: leaseEvents(ctxOf(c)) }),
  );
  app.get('/api/payments', perm('portfolio.view'), (c) =>
    c.json({
      data: listPayments(ctxOf(c), {
        ...(optId(c, 'propertyId') === undefined
          ? {}
          : { propertyId: optId(c, 'propertyId') as number }),
        limit: 100,
      }),
    }),
  );
  app.get('/api/payments/:id/receipt', (c) =>
    c.json({ data: receipt(ctxOf(c), v.id(c.req.param('id'))) }),
  );
  app.get('/api/leases/:id/statement', (c) =>
    c.json({ data: tenantStatement(ctxOf(c), v.id(c.req.param('id'))) }),
  );
  app.get('/api/audit', perm('audit.view'), (c) => {
    const rows = all<{
      id: number;
      at: number;
      actor_name: string;
      actor_role: string;
      action: string;
      entity: string;
      entity_id: string;
      detail: string;
    }>(
      db,
      'SELECT id, at, actor_name, actor_role, action, entity, entity_id, detail FROM audit_log ORDER BY id DESC LIMIT 200',
    );
    return c.json({
      data: rows.map((r) => ({
        id: r.id,
        at: r.at,
        actor: r.actor_name,
        role: r.actor_role,
        action: r.action,
        entity: r.entity,
        entityId: r.entity_id,
        detail: JSON.parse(r.detail) as unknown,
      })),
    });
  });
  app.get('/api/books', perm('audit.view'), (c) =>
    c.json({ data: { check: verifyBooks(db), trialBalance: trialBalance(db) } }),
  );

  // ---- setup ----------------------------------------------------------------------------------
  app.get('/api/properties', perm('portfolio.view'), (c) => {
    const ctx = ctxOf(c);
    const f = propertyFilter(ctx, 'p.id');
    return c.json({
      data: all<Record<string, unknown>>(
        db,
        `SELECT p.id, p.name, p.address, p.commission_bp AS commissionBp, p.late_fee_mode AS lateFeeMode, p.late_fee_flat_kes AS lateFeeFlatKes,
                p.late_fee_percent_bp AS lateFeePercentBp, p.late_fee_cap_kes AS lateFeeCapKes,
                (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id AND u.active = 1) AS unitCount
           FROM properties p WHERE ${f.sql} ORDER BY p.id`,
        ...f.params,
      ),
    });
  });
  const propertyBody = (b: Record<string, unknown>) => {
    v.only(b, [
      'name',
      'address',
      'commissionBp',
      'lateFeeMode',
      'lateFeeFlatKes',
      'lateFeePercentBp',
      'lateFeeCapKes',
    ]);
    return {
      name: v.str(b, 'name', { max: 80 }),
      address: v.str(b, 'address', { max: 160, optional: true }),
      commissionBp: v.int(b, 'commissionBp', 0, 3000),
      lateFeeMode: v.oneOf(b, 'lateFeeMode', ['none', 'flat', 'percent'] as const),
      lateFeeFlatKes: v.int(b, 'lateFeeFlatKes', 0, 1_000_000),
      lateFeePercentBp: v.int(b, 'lateFeePercentBp', 0, 2000),
      lateFeeCapKes: v.int(b, 'lateFeeCapKes', 0, 1_000_000),
    };
  };
  app.post('/api/properties', perm('setup.manage'), idem, (c) =>
    c.json({ data: { id: createProperty(ctxOf(c), propertyBody(json(c))) } }, 201),
  );
  app.put('/api/properties/:id', perm('setup.manage'), (c) => {
    const id = v.id(c.req.param('id'));
    updateProperty(ctxOf(c), id, propertyBody(json(c)));
    return c.json({ data: { id } });
  });

  app.get('/api/units', perm('portfolio.view'), (c) => {
    const ctx = ctxOf(c);
    const f = propertyFilter(ctx);
    const today = nairobiDate(now());
    const units = all<{
      id: number;
      code: string;
      rentKes: number;
      depositKes: number;
      propertyId: number;
      propertyName: string;
    }>(
      db,
      `SELECT u.id, u.code, u.rent_kes AS rentKes, u.deposit_kes AS depositKes, p.id AS propertyId, p.name AS propertyName
         FROM units u JOIN properties p ON p.id = u.property_id WHERE u.active = 1 AND ${f.sql} ORDER BY p.id, u.code`,
      ...f.params,
    );
    return c.json({
      data: units.map((u) => ({
        ...u,
        charges: all(
          db,
          'SELECT id, kind, label, amount_kes AS amountKes FROM unit_charges WHERE unit_id = ? AND active = 1 ORDER BY id',
          u.id,
        ),
        currentLease:
          get(
            db,
            `SELECT l.id AS leaseId, t.name AS tenantName FROM leases l JOIN tenants t ON t.id = l.tenant_id
            WHERE l.unit_id = ? AND l.start_date <= ? AND COALESCE(l.ended_on, l.end_date, '9999-12-31') >= ?`,
            u.id,
            today,
            today,
          ) ?? null,
      })),
    });
  });
  app.post('/api/units', perm('setup.manage'), idem, (c) => {
    const b = json(c);
    v.only(b, ['propertyId', 'code', 'rentKes', 'depositKes', 'charges']);
    const charges = Array.isArray(b.charges) ? b.charges : [];
    if (charges.length > 10) throw badRequest('Add at most 10 recurring charges.', 'charges');
    const id = createUnit(ctxOf(c), {
      propertyId: v.id(b.propertyId, 'propertyId'),
      code: v.str(b, 'code', { min: 2, max: 12 }).toUpperCase(),
      rentKes: v.kes(b, 'rentKes', { min: 0 }),
      depositKes: v.kes(b, 'depositKes', { min: 0 }),
      charges: charges.map((raw) => {
        const o = v.asObject(raw);
        return {
          kind: v.oneOf(o, 'kind', ['service', 'water', 'other'] as const),
          label: v.str(o, 'label', { max: 60 }),
          amountKes: v.kes(o, 'amountKes'),
        };
      }),
    });
    return c.json({ data: { id } }, 201);
  });

  app.get('/api/tenants', perm('portfolio.view'), (c) => {
    const ctx = ctxOf(c);
    const infos = leaseInfos(ctx);
    const seen = new Map<
      number,
      { id: number; name: string; phoneMasked: string | null; status: string; units: string[] }
    >();
    for (const l of infos) {
      const t = seen.get(l.tenantId) ?? {
        id: l.tenantId,
        name: l.tenantName,
        phoneMasked: l.phoneMasked,
        status: l.status === 'ended' ? 'former' : 'active',
        units: [],
      };
      if (l.status !== 'ended') {
        t.status = 'active';
        t.units.push(l.unitCode);
      }
      seen.set(l.tenantId, t);
    }
    if (ctx.actor.propertyIds === null) {
      for (const t of all<{
        id: number;
        name: string;
        phone_masked: string | null;
        status: string;
      }>(
        db,
        `SELECT id, name, phone_masked, status FROM tenants WHERE id NOT IN (SELECT tenant_id FROM leases)`,
      )) {
        seen.set(t.id, {
          id: t.id,
          name: t.name,
          phoneMasked: t.phone_masked,
          status: t.status,
          units: [],
        });
      }
    }
    return c.json({ data: [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)) });
  });
  app.post('/api/tenants', perm('setup.manage'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['name', 'phone']);
    const raw = v.str(b, 'phone', { optional: true, max: 20 });
    const phone = raw === '' ? null : normalisePhone(raw);
    if (raw !== '' && !phone)
      throw badRequest('Enter a Safaricom number like 0712 345 678.', 'phone');
    const id = createTenant(ctxOf(c), {
      name: v.str(b, 'name', { max: 80 }),
      phoneHash: phone ? await hashPhone(phone) : null,
      phoneMasked: phone ? maskPhone(phone) : null,
    });
    return c.json({ data: { id } }, 201);
  });

  app.get('/api/leases', perm('portfolio.view'), (c) =>
    c.json({
      data: leaseInfos(ctxOf(c), {
        ...(optId(c, 'propertyId') === undefined
          ? {}
          : { propertyId: optId(c, 'propertyId') as number }),
      }),
    }),
  );
  app.post('/api/leases', perm('lease.manage'), idem, (c) => {
    const b = json(c);
    v.only(b, [
      'unitId',
      'tenantId',
      'startDate',
      'endDate',
      'dueDay',
      'graceDays',
      'rentKes',
      'depositKes',
    ]);
    const id = createLease(ctxOf(c), {
      unitId: v.id(b.unitId, 'unitId'),
      tenantId: v.id(b.tenantId, 'tenantId'),
      startDate: v.date(b, 'startDate'),
      endDate: v.date(b, 'endDate', { optional: true }),
      dueDay: v.int(b, 'dueDay', 1, 28),
      graceDays: v.int(b, 'graceDays', 0, 30),
      rentKes:
        b.rentKes === undefined || b.rentKes === null ? null : v.kes(b, 'rentKes', { min: 0 }),
      depositKes:
        b.depositKes === undefined || b.depositKes === null
          ? null
          : v.kes(b, 'depositKes', { min: 0 }),
    });
    return c.json({ data: { id } }, 201);
  });
  app.post('/api/leases/:id/end', perm('lease.manage'), idem, (c) => {
    const b = json(c);
    v.only(b, ['endedOn']);
    endLease(ctxOf(c), v.id(c.req.param('id')), v.date(b, 'endedOn'));
    return c.json({ data: { ok: true } });
  });
  app.post('/api/leases/:id/plan', perm('lease.manage'), (c) => {
    const b = json(c);
    v.only(b, ['active', 'note']);
    const active = v.bool(b, 'active');
    setPaymentPlan(
      ctxOf(c),
      v.id(c.req.param('id')),
      active,
      active ? v.str(b, 'note', { min: 3, max: 300 }) : '',
    );
    return c.json({ data: { ok: true } });
  });

  // ---- billing, charges, late fees --------------------------------------------------------------
  app.get('/api/billing/preview', perm('billing.run'), (c) =>
    c.json({
      data: previewRun(
        ctxOf(c),
        v.period({ p: c.req.query('period') }, 'p'),
        optId(c, 'propertyId'),
      ),
    }),
  );
  app.post('/api/billing/run', perm('billing.run'), idem, (c) => {
    const b = json(c);
    v.only(b, ['period', 'expectCount', 'expectTotal', 'propertyId']);
    const pid =
      b.propertyId === undefined || b.propertyId === null
        ? undefined
        : v.id(b.propertyId, 'propertyId');
    return c.json({
      data: applyRun(
        ctxOf(c),
        v.period(b, 'period'),
        {
          count: v.int(b, 'expectCount', 0, 100_000),
          total: v.int(b, 'expectTotal', 0, 2_000_000_000),
        },
        pid,
      ),
    });
  });
  app.post('/api/charges', perm('charge.add'), idem, (c) => {
    const b = json(c);
    v.only(b, ['leaseId', 'kind', 'label', 'period', 'amountKes', 'dueDate']);
    const id = addOneOffCharge(ctxOf(c), {
      leaseId: v.id(b.leaseId, 'leaseId'),
      kind: v.oneOf(b, 'kind', ['service', 'water', 'other'] as const),
      label: v.str(b, 'label', { max: 80 }),
      period: v.period(b, 'period'),
      amount: v.kes(b, 'amountKes'),
      dueDate: v.date(b, 'dueDate'),
    });
    return c.json({ data: { id } }, 201);
  });
  app.post('/api/charges/:id/waive', perm('charge.waive'), idem, (c) => {
    const b = json(c);
    v.only(b, ['amountKes', 'reason']);
    return c.json(
      {
        data: {
          id: waiveCharge(
            ctxOf(c),
            v.id(c.req.param('id')),
            v.kes(b, 'amountKes'),
            v.str(b, 'reason', { min: 3, max: 200 }),
          ),
        },
      },
      201,
    );
  });
  app.get('/api/latefees/preview', perm('latefee.run'), (c) =>
    c.json({ data: previewLateFees(ctxOf(c), optId(c, 'propertyId')) }),
  );
  app.post('/api/latefees/run', perm('latefee.run'), idem, (c) => {
    const b = json(c);
    v.only(b, ['chargeIds', 'expectTotal', 'propertyId']);
    if (!Array.isArray(b.chargeIds) || b.chargeIds.length > 2000)
      throw badRequest('Tick the fees to charge.', 'chargeIds');
    return c.json({
      data: applyLateFees(ctxOf(c), {
        chargeIds: b.chargeIds.map((x) => v.id(x, 'chargeIds')),
        expectTotal: v.int(b, 'expectTotal', 0, 2_000_000_000),
        ...(b.propertyId === undefined || b.propertyId === null
          ? {}
          : { propertyId: v.id(b.propertyId, 'propertyId') }),
      }),
    });
  });

  // ---- recording money ------------------------------------------------------------------------
  app.post('/api/payments/cash', perm('payment.record_cash'), idem, (c) => {
    const ctx = ctxOf(c);
    const b = json(c);
    v.only(b, ['leaseId', 'amountKes', 'method', 'receivedOn', 'note']);
    const leaseId = v.id(b.leaseId, 'leaseId');
    assertLease(ctx, leaseId);
    const receivedOn = v.date(b, 'receivedOn', { optional: true });
    if (receivedOn && receivedOn > nairobiDate(now()))
      throw badRequest('The date is in the future.', 'receivedOn');
    const r = recordPayment(ctx, {
      leaseId,
      amount: v.kes(b, 'amountKes'),
      method: v.oneOf(b, 'method', ['cash', 'bank'] as const),
      sourceRef: `cash:${keyOf(c)}`,
      receivedAt: receivedOn ? startOfNairobiDay(receivedOn) + 12 * 3_600_000 : now(),
      note: v.str(b, 'note', { optional: true, max: 200 }),
    });
    return c.json(
      {
        data: {
          paymentId: r.payment.id,
          receiptNo: r.payment.receipt_no,
          alreadyRecorded: r.alreadyRecorded,
          allocations: r.allocations,
        },
      },
      r.alreadyRecorded ? 200 : 201,
    );
  });

  app.post('/api/imports/preview', perm('import.manage'), async (c) => {
    const b = json(c);
    v.only(b, ['filename', 'csv']);
    return c.json({
      data: await previewImport(ctxOf(c), v.str(b, 'csv', { max: 1_000_000 }), hashPhone),
    });
  });
  app.post('/api/imports', perm('import.manage'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['filename', 'csv']);
    const csv = v.str(b, 'csv', { max: 1_000_000 });
    return c.json(
      {
        data: await applyImport(
          ctxOf(c),
          v.str(b, 'filename', { max: 80 }),
          csv,
          await sha256Hex(csv),
          hashPhone,
        ),
      },
      201,
    );
  });
  app.get('/api/exceptions', perm('exception.resolve'), (c) =>
    c.json({ data: listExceptions(ctxOf(c), c.req.query('status') === 'all' ? 'all' : 'open') }),
  );
  app.post('/api/exceptions/:id/resolve', perm('exception.resolve'), idem, (c) => {
    const b = json(c);
    v.only(b, ['leaseId']);
    return c.json({
      data: resolveException(ctxOf(c), v.id(c.req.param('id')), v.id(b.leaseId, 'leaseId')),
    });
  });
  app.post('/api/exceptions/:id/dismiss', perm('exception.resolve'), idem, (c) => {
    const b = json(c);
    v.only(b, ['reason']);
    dismissException(ctxOf(c), v.id(c.req.param('id')), v.str(b, 'reason', { min: 3, max: 200 }));
    return c.json({ data: { ok: true } });
  });

  // ---- deposits ---------------------------------------------------------------------------------
  app.get('/api/leases/:id/deposit', perm('portfolio.view'), (c) => {
    const ctx = ctxOf(c);
    const id = v.id(c.req.param('id'));
    assertLease(ctx, id);
    return c.json({
      data: {
        summary: depositSummary(db, id),
        entries: depositEntries(db, id).map((e) => ({
          ...e,
          evidence: JSON.parse(e.evidence) as unknown,
        })),
      },
    });
  });
  app.post('/api/leases/:id/deposit/receive', perm('deposit.receive'), idem, (c) => {
    const b = json(c);
    v.only(b, ['amountKes', 'note']);
    return c.json(
      {
        data: receiveDeposit(ctxOf(c), {
          leaseId: v.id(c.req.param('id')),
          amount: v.kes(b, 'amountKes'),
          reference: keyOf(c),
          note: v.str(b, 'note', { optional: true, max: 300 }),
        }),
      },
      201,
    );
  });
  app.post('/api/leases/:id/deposit/deduct', perm('deposit.deduct'), idem, (c) => {
    const b = json(c);
    v.only(b, ['category', 'reason', 'items']);
    if (!Array.isArray(b.items)) throw badRequest('List what the money is kept for.', 'items');
    return c.json(
      {
        data: deductDeposit(ctxOf(c), {
          leaseId: v.id(c.req.param('id')),
          category: v.oneOf(b, 'category', ['arrears', 'damage', 'cleaning', 'other'] as const),
          reason: v.str(b, 'reason', { min: 3, max: 300 }),
          items: b.items.map((raw) => {
            const o = v.asObject(raw);
            return {
              description: v.str(o, 'description', { min: 3, max: 120 }),
              amount: v.kes(o, 'amount'),
            };
          }),
          reference: keyOf(c),
        }),
      },
      201,
    );
  });
  app.post('/api/leases/:id/deposit/refund', perm('deposit.refund'), idem, (c) => {
    const b = json(c);
    v.only(b, ['amountKes', 'note']);
    return c.json(
      {
        data: refundDeposit(ctxOf(c), {
          leaseId: v.id(c.req.param('id')),
          amount: v.kes(b, 'amountKes'),
          reference: keyOf(c),
          note: v.str(b, 'note', { optional: true, max: 300 }),
        }),
      },
      201,
    );
  });

  // ---- owner statement and expenses ------------------------------------------------------------
  app.get('/api/owner-statement', perm('statement.view'), (c) => {
    const propertyId = v.id(c.req.query('propertyId'), 'propertyId');
    return c.json({
      data: ownerStatement(ctxOf(c), propertyId, v.period({ p: c.req.query('period') }, 'p')),
    });
  });
  app.post('/api/owner-statement/close', perm('statement.close'), idem, (c) => {
    const b = json(c);
    v.only(b, ['propertyId', 'period']);
    return c.json(
      { data: closeStatement(ctxOf(c), v.id(b.propertyId, 'propertyId'), v.period(b, 'period')) },
      201,
    );
  });
  app.post('/api/expenses', perm('expense.record'), idem, (c) => {
    const b = json(c);
    v.only(b, ['propertyId', 'spentOn', 'category', 'description', 'receiptText', 'amountKes']);
    return c.json(
      {
        data: recordExpense(ctxOf(c), {
          propertyId: v.id(b.propertyId, 'propertyId'),
          spentOn: v.date(b, 'spentOn'),
          category: v.oneOf(b, 'category', [
            'repairs',
            'utilities',
            'security',
            'cleaning',
            'insurance',
            'other',
          ] as const),
          description: v.str(b, 'description', { min: 3, max: 160 }),
          receiptText: v.str(b, 'receiptText', { optional: true, max: 300 }),
          amountKes: v.kes(b, 'amountKes'),
          reference: keyOf(c),
        }),
      },
      201,
    );
  });

  // ---- tenant self-service and prompts ---------------------------------------------------------
  app.get('/api/me/leases', perm('tenant.self'), (c) => {
    const ctx = ctxOf(c);
    return c.json({
      data: leaseInfos(ctx)
        .filter((l) => l.status !== 'upcoming')
        .map((l) => ({ ...l, balance: tenantStatement(ctx, l.leaseId).balance })),
    });
  });
  app.get('/api/pay/options', (c) => {
    ctxOf(c);
    return c.json({
      data: { providers: Object.keys(gateways), allowScenarios: config.allowScenarios },
    });
  });
  app.get('/api/pay/requests', (c) =>
    c.json({ data: listPayRequests(ctxOf(c), optId(c, 'leaseId')) }),
  );
  app.post('/api/pay/requests', perm('tenant.self'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['leaseId', 'amountKes', 'phone', 'provider', 'scenario', 'sandboxAcknowledged']);
    const view = await createPayRequest(ctxOf(c), gateways, config.allowScenarios, {
      leaseId: v.id(b.leaseId, 'leaseId'),
      amountKes: v.kes(b, 'amountKes'),
      phone: v.str(b, 'phone', { max: 20 }),
      provider: v.oneOf(b, 'provider', ['simulator', 'gateway', 'sandbox'] as const),
      ...(b.scenario === undefined ? {} : { scenario: v.str(b, 'scenario', { max: 40 }) }),
      idempotencyKey: keyOf(c),
      sandboxAcknowledged: b.sandboxAcknowledged === true,
    });
    return c.json({ data: view }, 202);
  });
  app.get('/api/pay/requests/:id', async (c) =>
    c.json({ data: await refreshPayRequest(ctxOf(c), gateways, c.req.param('id')) }),
  );

  // ---- users ----------------------------------------------------------------------------------
  app.get('/api/users', perm('users.manage'), (c) => c.json({ data: listUsers(db) }));
  app.post('/api/users', perm('users.manage'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['username', 'name', 'role', 'pin', 'tenantId', 'propertyIds']);
    const role = v.oneOf(b, 'role', ['owner', 'agent', 'caretaker', 'tenant'] as const);
    const propertyIds = Array.isArray(b.propertyIds)
      ? b.propertyIds.map((x) => v.id(x, 'propertyIds'))
      : [];
    for (const p of propertyIds) assertProperty(ctxOf(c), p);
    const id = await createUser(ctxOf(c), config, {
      username: v.str(b, 'username', { max: 40 }).toLowerCase(),
      name: v.str(b, 'name', { max: 80 }),
      role,
      pin: typeof b.pin === 'string' ? b.pin : '',
      tenantId:
        b.tenantId === undefined || b.tenantId === null ? null : v.id(b.tenantId, 'tenantId'),
      propertyIds,
    });
    return c.json({ data: { id } }, 201);
  });
  app.post('/api/users/:id/active', perm('users.manage'), (c) => {
    const b = json(c);
    v.only(b, ['active']);
    setUserActive(ctxOf(c), v.id(c.req.param('id')), v.bool(b, 'active'));
    return c.json({ data: { ok: true } });
  });
  app.post('/api/users/:id/pin', perm('users.manage'), async (c) => {
    const b = json(c);
    v.only(b, ['pin']);
    await resetPin(
      ctxOf(c),
      config,
      v.id(c.req.param('id')),
      typeof b.pin === 'string' ? b.pin : '',
    );
    return c.json({ data: { ok: true } });
  });

  app.notFound((c) =>
    c.json({ error: { code: 'not_found', message: 'There is nothing at that address.' } }, 404),
  );

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      const retry = (err as HttpError & { retryAfterSeconds?: number }).retryAfterSeconds;
      if (retry) c.header('Retry-After', String(retry));
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.field ? { field: err.field } : {}),
          },
        },
        err.status as 400,
      );
    }
    const msg = err instanceof Error ? err.message : 'unknown';
    // Database constraint failures are our own rules refusing a write: say so without internals.
    if (/append-only|exceed|different leases|overlaps|below zero/.test(msg)) {
      return c.json(
        {
          error: {
            code: 'rule_violation',
            message: 'That change would break a money rule, so it was not made.',
          },
        },
        409,
      );
    }
    console.error(
      JSON.stringify({
        level: 'error',
        requestId: c.get('requestId'),
        path: c.req.path,
        message: msg.slice(0, 200),
      }),
    );
    return c.json(
      {
        error: {
          code: 'internal',
          message: 'Something went wrong on our side. Nothing was saved. Try again.',
        },
      },
      500,
    );
  });

  return app;
}

function publicUser(a: {
  id: number | null;
  name: string;
  role: string;
  tenantId: number | null;
  propertyIds: number[] | null;
}) {
  return { id: a.id, name: a.name, role: a.role, tenantId: a.tenantId, propertyIds: a.propertyIds };
}

export { notFound };
