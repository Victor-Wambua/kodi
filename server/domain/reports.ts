import { ACCOUNTS } from '../../shared/accounts.ts';
import { addAgeing, age, emptyAgeing, overdue, type Ageing } from '../../shared/ageing.ts';
import { roundDiv } from '../../shared/money.ts';
import {
  addDays,
  addMonths,
  currentPeriod,
  firstOfPeriod,
  nairobiDate,
  startOfNairobiDay,
  daysBetween,
} from '../../shared/time.ts';
import { all, get, insert, scalar, tx } from '../db/core.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { depositSummary, type DepositSummary } from './deposits.ts';
import { post } from './journal.ts';
import { leaseBalance, openCharges, type LeaseBalance, type OpenChargeRow } from './ledger.ts';
import { assertLease, assertProperty, propertyFilter } from './scope.ts';

export interface LeaseInfo {
  leaseId: number;
  unitId: number;
  unitCode: string;
  tenantId: number;
  tenantName: string;
  phoneMasked: string | null;
  propertyId: number;
  propertyName: string;
  startDate: string;
  endDate: string | null;
  endedOn: string | null;
  dueDay: number;
  graceDays: number;
  rentKes: number;
  depositKes: number;
  planActive: boolean;
  planNote: string;
  status: 'upcoming' | 'active' | 'ended';
}

interface LeaseInfoRow {
  lease_id: number;
  unit_id: number;
  unit_code: string;
  tenant_id: number;
  tenant_name: string;
  phone_masked: string | null;
  property_id: number;
  property_name: string;
  start_date: string;
  end_date: string | null;
  ended_on: string | null;
  due_day: number;
  grace_days: number;
  rent_kes: number;
  deposit_kes: number;
  plan_active: number;
  plan_note: string;
}

export function leaseInfos(
  ctx: Ctx,
  opts: { propertyId?: number; leaseId?: number } = {},
): LeaseInfo[] {
  const scope =
    ctx.actor.role === 'tenant'
      ? { sql: 't.id = ?', params: [ctx.actor.tenantId ?? -1] }
      : propertyFilter(ctx);
  const today = nairobiDate(ctx.now());
  const rows = all<LeaseInfoRow>(
    ctx.db,
    `SELECT l.id AS lease_id, u.id AS unit_id, u.code AS unit_code, t.id AS tenant_id, t.name AS tenant_name, t.phone_masked,
            p.id AS property_id, p.name AS property_name, l.start_date, l.end_date, l.ended_on, l.due_day, l.grace_days,
            l.rent_kes, l.deposit_kes, l.plan_active, l.plan_note
       FROM leases l JOIN units u ON u.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id JOIN properties p ON p.id = u.property_id
      WHERE ${scope.sql} AND (? IS NULL OR p.id = ?) AND (? IS NULL OR l.id = ?)
      ORDER BY p.id, u.code, l.start_date`,
    ...scope.params,
    opts.propertyId ?? null,
    opts.propertyId ?? null,
    opts.leaseId ?? null,
    opts.leaseId ?? null,
  );
  return rows.map((r) => {
    const end = r.ended_on ?? r.end_date;
    return {
      leaseId: r.lease_id,
      unitId: r.unit_id,
      unitCode: r.unit_code,
      tenantId: r.tenant_id,
      tenantName: r.tenant_name,
      phoneMasked: r.phone_masked,
      propertyId: r.property_id,
      propertyName: r.property_name,
      startDate: r.start_date,
      endDate: r.end_date,
      endedOn: r.ended_on,
      dueDay: r.due_day,
      graceDays: r.grace_days,
      rentKes: r.rent_kes,
      depositKes: r.deposit_kes,
      planActive: r.plan_active === 1,
      planNote: r.plan_note,
      status: r.start_date > today ? 'upcoming' : end !== null && end < today ? 'ended' : 'active',
    };
  });
}

export interface ArrearsRow extends LeaseInfo {
  ageing: Ageing;
  overdueKes: number;
  oldestDueDate: string | null;
  daysOverdue: number;
  lastPaymentAt: number | null;
  credit: number;
  /** Money falling due in the next three days: the earliest date and the total. */
  dueSoon: { dueDate: string; amountKes: number } | null;
  /** The part that is already past due, and its oldest date: what a reminder talks about. */
  pastDue: { oldestDueDate: string; amountKes: number } | null;
}

/** Everyone who owes something, aged as at today, most overdue first. */
export function arrears(ctx: Ctx, propertyId?: number): ArrearsRow[] {
  const today = nairobiDate(ctx.now());
  const rows: ArrearsRow[] = [];
  for (const l of leaseInfos(ctx, propertyId === undefined ? {} : { propertyId })) {
    const open = openCharges(ctx.db, l.leaseId);
    if (open.length === 0) continue;
    const a = age(open, today);
    const oldest = open.reduce<string | null>(
      (m, c) => (m === null || c.dueDate < m ? c.dueDate : m),
      null,
    );
    const soon = open.filter((c) => c.dueDate >= today && daysBetween(today, c.dueDate) <= 3);
    const past = open.filter((c) => c.dueDate < today);
    rows.push({
      ...l,
      ageing: a,
      overdueKes: overdue(a),
      oldestDueDate: oldest,
      daysOverdue: oldest ? Math.max(0, daysBetween(oldest, today)) : 0,
      lastPaymentAt: scalar<number | null>(
        ctx.db,
        'SELECT MAX(received_at) FROM payments WHERE lease_id = ?',
        [l.leaseId],
        null,
      ),
      credit: leaseBalance(ctx.db, l.leaseId).credit,
      dueSoon: soon.length
        ? {
            dueDate: soon.reduce(
              (m, c) => (c.dueDate < m ? c.dueDate : m),
              soon[0]?.dueDate as string,
            ),
            amountKes: soon.reduce((a, c) => a + c.outstanding, 0),
          }
        : null,
      pastDue: past.length
        ? {
            oldestDueDate: past.reduce(
              (m, c) => (c.dueDate < m ? c.dueDate : m),
              past[0]?.dueDate as string,
            ),
            amountKes: past.reduce((a, c) => a + c.outstanding, 0),
          }
        : null,
    });
  }
  return rows.sort(
    (x, y) =>
      y.overdueKes - x.overdueKes ||
      y.daysOverdue - x.daysOverdue ||
      x.unitCode.localeCompare(y.unitCode),
  );
}

export interface PropertyAgeing {
  propertyId: number;
  propertyName: string;
  ageing: Ageing;
  tenantsInArrears: number;
}

export function ageingByProperty(rows: ArrearsRow[]): PropertyAgeing[] {
  const map = new Map<number, PropertyAgeing>();
  for (const r of rows) {
    const cur = map.get(r.propertyId) ?? {
      propertyId: r.propertyId,
      propertyName: r.propertyName,
      ageing: emptyAgeing(),
      tenantsInArrears: 0,
    };
    cur.ageing = addAgeing(cur.ageing, r.ageing);
    if (r.overdueKes > 0) cur.tenantsInArrears += 1;
    map.set(r.propertyId, cur);
  }
  return [...map.values()].sort((a, b) => a.propertyName.localeCompare(b.propertyName));
}

const monthBounds = (period: string) => ({
  from: startOfNairobiDay(firstOfPeriod(period)),
  to: startOfNairobiDay(firstOfPeriod(addMonths(period, 1))),
});

export interface Overview {
  today: string;
  period: string;
  units: { total: number; occupied: number; vacant: number };
  billedThisMonthKes: number;
  collectedThisMonthKes: number;
  ageing: Ageing;
  overdueKes: number;
  tenantsInArrears: number;
  byProperty: PropertyAgeing[];
  openExceptions: number;
  leasesToInvoice: number;
  lateFeeCandidates: number;
  expiringLeases: number;
  dueSoon: number;
  openPaymentRequests: number;
}

export function overview(ctx: Ctx, propertyId?: number): Overview {
  const today = nairobiDate(ctx.now());
  const period = currentPeriod(ctx.now());
  const scope = propertyFilter(ctx);
  const rows = arrears(ctx, propertyId);
  const total = rows.reduce((a, r) => addAgeing(a, r.ageing), emptyAgeing());
  const pid = propertyId ?? null;
  const { from, to } = monthBounds(period);
  const unitCount = (extra: string) =>
    scalar<number>(
      ctx.db,
      `SELECT COUNT(*) FROM units u WHERE u.active = 1 AND ${scope.sql} AND (? IS NULL OR u.property_id = ?) ${extra}`,
      [...scope.params, pid, pid, ...(extra ? [today, today] : [])],
      0,
    );
  const occupied = unitCount(
    `AND EXISTS (SELECT 1 FROM leases l WHERE l.unit_id = u.id AND l.start_date <= ? AND COALESCE(l.ended_on, l.end_date, '9999-12-31') >= ?)`,
  );
  const unitsTotal = unitCount('');
  const infos = leaseInfos(ctx, propertyId === undefined ? {} : { propertyId });
  const leasesToInvoice = infos.filter((l) => {
    if (l.status !== 'active') return false;
    return !get(
      ctx.db,
      'SELECT id FROM invoices WHERE lease_id = ? AND period = ?',
      l.leaseId,
      period,
    );
  }).length;
  const expiring = infos.filter((l) => {
    const end = l.endedOn ?? l.endDate;
    return l.status === 'active' && end !== null && daysBetween(today, end) <= 60;
  }).length;
  const dueSoon = rows.filter(
    (r) =>
      r.ageing.current > 0 &&
      openCharges(ctx.db, r.leaseId).some(
        (c) => c.dueDate >= today && daysBetween(today, c.dueDate) <= 3,
      ),
  ).length;
  return {
    today,
    period,
    units: { total: unitsTotal, occupied, vacant: unitsTotal - occupied },
    billedThisMonthKes: scalar<number>(
      ctx.db,
      `SELECT COALESCE(SUM(c.amount_kes),0) FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id
        WHERE c.period = ? AND c.kind <> 'late_fee' AND ${scope.sql} AND (? IS NULL OR u.property_id = ?)`,
      [period, ...scope.params, pid, pid],
      0,
    ),
    collectedThisMonthKes: scalar<number>(
      ctx.db,
      `SELECT COALESCE(SUM(p.amount_kes),0) FROM payments p JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id
        WHERE p.method <> 'deposit_offset' AND p.received_at >= ? AND p.received_at < ? AND ${scope.sql} AND (? IS NULL OR u.property_id = ?)`,
      [from, to, ...scope.params, pid, pid],
      0,
    ),
    ageing: total,
    overdueKes: overdue(total),
    tenantsInArrears: rows.filter((r) => r.overdueKes > 0).length,
    byProperty: ageingByProperty(rows),
    openExceptions: scalar<number>(
      ctx.db,
      `SELECT COUNT(*) FROM exceptions WHERE status = 'open'`,
      [],
      0,
    ),
    leasesToInvoice,
    lateFeeCandidates: 0,
    expiringLeases: expiring,
    dueSoon,
    openPaymentRequests: scalar<number>(
      ctx.db,
      `SELECT COUNT(*) FROM payment_requests WHERE status IN ('creating','pending')`,
      [],
      0,
    ),
  };
}

export interface StatementLine {
  date: string;
  kind: 'charge' | 'payment' | 'waiver';
  description: string;
  chargeKes: number;
  paymentKes: number;
  balanceKes: number;
  receiptNo?: string;
  paymentId?: number;
  appliedTo?: { label: string; amountKes: number }[];
}

export interface TenantStatement {
  lease: LeaseInfo;
  asAt: string;
  lines: StatementLine[];
  balance: LeaseBalance;
  open: OpenChargeRow[];
  ageing: Ageing;
  deposit: DepositSummary;
}

/** A tenant's own statement: what was billed, what was paid and what each payment covered, with a running balance. */
export function tenantStatement(ctx: Ctx, leaseId: number): TenantStatement {
  assertLease(ctx, leaseId);
  const lease = leaseInfos(ctx, { leaseId })[0];
  if (!lease) throw notFound('That lease does not exist.');
  const events: (Omit<StatementLine, 'balanceKes'> & { sort: number; order: number })[] = [];
  for (const c of all<{
    id: number;
    label: string;
    period: string;
    amount_kes: number;
    due_date: string;
    kind: string;
  }>(
    ctx.db,
    'SELECT id, label, period, amount_kes, due_date, kind FROM charges WHERE lease_id = ?',
    leaseId,
  )) {
    events.push({
      date: c.due_date,
      kind: 'charge',
      description: `${c.label} (${c.period})`,
      chargeKes: c.amount_kes,
      paymentKes: 0,
      sort: c.id,
      order: 0,
    });
  }
  for (const p of all<{
    id: number;
    receipt_no: string;
    amount_kes: number;
    method: string;
    received_at: number;
    mpesa_receipt: string | null;
  }>(
    ctx.db,
    'SELECT id, receipt_no, amount_kes, method, received_at, mpesa_receipt FROM payments WHERE lease_id = ?',
    leaseId,
  )) {
    const applied = all<{ label: string; period: string; amount_kes: number }>(
      ctx.db,
      `SELECT c.label, c.period, a.amount_kes FROM allocations a JOIN charges c ON c.id = a.charge_id WHERE a.payment_id = ? ORDER BY c.due_date, c.id`,
      p.id,
    ).map((a) => ({ label: `${a.label} (${a.period})`, amountKes: a.amount_kes }));
    const how =
      p.method === 'cash'
        ? 'Cash'
        : p.method === 'deposit_offset'
          ? 'Deposit kept'
          : p.method === 'bank'
            ? 'Bank'
            : 'M-Pesa';
    events.push({
      date: nairobiDate(p.received_at),
      kind: 'payment',
      description: `${how} payment${p.mpesa_receipt ? ` ${p.mpesa_receipt}` : ''}`,
      chargeKes: 0,
      paymentKes: p.amount_kes,
      receiptNo: p.receipt_no,
      paymentId: p.id,
      appliedTo: applied,
      sort: p.id,
      order: 1,
    });
  }
  for (const w of all<{
    id: number;
    amount_kes: number;
    reason: string;
    created_at: number;
    label: string;
  }>(
    ctx.db,
    `SELECT w.id, w.amount_kes, w.reason, w.created_at, c.label FROM waivers w JOIN charges c ON c.id = w.charge_id WHERE c.lease_id = ?`,
    leaseId,
  )) {
    events.push({
      date: nairobiDate(w.created_at),
      kind: 'waiver',
      description: `Waived: ${w.label}. ${w.reason}`,
      chargeKes: 0,
      paymentKes: w.amount_kes,
      sort: w.id,
      order: 2,
    });
  }
  events.sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order || a.sort - b.sort,
  );
  let running = 0;
  const lines: StatementLine[] = events.map(({ sort: _s, order: _o, ...e }) => {
    running += e.chargeKes - e.paymentKes;
    return { ...e, balanceKes: running };
  });
  const open = openCharges(ctx.db, leaseId);
  return {
    lease,
    asAt: nairobiDate(ctx.now()),
    lines,
    balance: leaseBalance(ctx.db, leaseId),
    open,
    ageing: age(open, nairobiDate(ctx.now())),
    deposit: depositSummary(ctx.db, leaseId),
  };
}

export interface PaymentListRow {
  id: number;
  receiptNo: string;
  amountKes: number;
  method: string;
  receivedAt: number;
  unitCode: string;
  tenantName: string;
  mpesaReceipt: string | null;
  leaseId: number;
}

export function listPayments(
  ctx: Ctx,
  opts: { propertyId?: number; leaseId?: number; limit?: number } = {},
): PaymentListRow[] {
  const scope = propertyFilter(ctx);
  if (opts.leaseId !== undefined) assertLease(ctx, opts.leaseId);
  return all<{
    id: number;
    receipt_no: string;
    amount_kes: number;
    method: string;
    received_at: number;
    unit_code: string;
    tenant_name: string;
    mpesa_receipt: string | null;
    lease_id: number;
  }>(
    ctx.db,
    `SELECT p.id, p.receipt_no, p.amount_kes, p.method, p.received_at, p.mpesa_receipt, p.lease_id, u.code AS unit_code, t.name AS tenant_name
       FROM payments p JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id
      WHERE ${scope.sql} AND (? IS NULL OR u.property_id = ?) AND (? IS NULL OR p.lease_id = ?)
      ORDER BY p.received_at DESC, p.id DESC LIMIT ?`,
    ...scope.params,
    opts.propertyId ?? null,
    opts.propertyId ?? null,
    opts.leaseId ?? null,
    opts.leaseId ?? null,
    Math.min(opts.limit ?? 50, 200),
  ).map((r) => ({
    id: r.id,
    receiptNo: r.receipt_no,
    amountKes: r.amount_kes,
    method: r.method,
    receivedAt: r.received_at,
    unitCode: r.unit_code,
    tenantName: r.tenant_name,
    mpesaReceipt: r.mpesa_receipt,
    leaseId: r.lease_id,
  }));
}

export interface Receipt {
  receiptNo: string;
  amountKes: number;
  method: string;
  receivedAt: number;
  mpesaReceipt: string | null;
  payerMasked: string | null;
  unitCode: string;
  tenantName: string;
  propertyName: string;
  appliedTo: { label: string; amountKes: number }[];
  creditKes: number;
  balanceAfterKes: number;
}

export function receipt(ctx: Ctx, paymentId: number): Receipt {
  const p = get<{
    id: number;
    lease_id: number;
    receipt_no: string;
    amount_kes: number;
    method: string;
    received_at: number;
    mpesa_receipt: string | null;
    payer_masked: string | null;
  }>(
    ctx.db,
    'SELECT id, lease_id, receipt_no, amount_kes, method, received_at, mpesa_receipt, payer_masked FROM payments WHERE id = ?',
    paymentId,
  );
  if (!p) throw notFound('That receipt does not exist.');
  assertLease(ctx, p.lease_id);
  const info = leaseInfos(ctx, { leaseId: p.lease_id })[0];
  if (!info) throw notFound('That receipt does not exist.');
  const applied = all<{ label: string; period: string; amount_kes: number }>(
    ctx.db,
    `SELECT c.label, c.period, a.amount_kes FROM allocations a JOIN charges c ON c.id = a.charge_id WHERE a.payment_id = ? ORDER BY c.due_date, c.id`,
    p.id,
  );
  const allocated = applied.reduce((s, a) => s + a.amount_kes, 0);
  const bal = leaseBalance(ctx.db, p.lease_id);
  return {
    receiptNo: p.receipt_no,
    amountKes: p.amount_kes,
    method: p.method,
    receivedAt: p.received_at,
    mpesaReceipt: p.mpesa_receipt,
    payerMasked: p.payer_masked,
    unitCode: info.unitCode,
    tenantName: info.tenantName,
    propertyName: info.propertyName,
    appliedTo: applied.map((a) => ({ label: `${a.label} (${a.period})`, amountKes: a.amount_kes })),
    creditKes: p.amount_kes - allocated,
    balanceAfterKes: bal.outstanding,
  };
}

export interface LeaseEvents {
  expiring: (LeaseInfo & { daysLeft: number })[];
  vacant: {
    unitId: number;
    unitCode: string;
    propertyName: string;
    rentKes: number;
    lastTenant: string | null;
    vacantSince: string | null;
  }[];
  endedWithDeposit: (LeaseInfo & { heldKes: number })[];
}

export function leaseEvents(ctx: Ctx): LeaseEvents {
  const today = nairobiDate(ctx.now());
  const infos = leaseInfos(ctx);
  const expiring = infos
    .filter(
      (l) =>
        l.status === 'active' &&
        (l.endedOn ?? l.endDate) !== null &&
        daysBetween(today, (l.endedOn ?? l.endDate) as string) <= 60,
    )
    .map((l) => ({ ...l, daysLeft: daysBetween(today, (l.endedOn ?? l.endDate) as string) }))
    .sort((a, b) => a.daysLeft - b.daysLeft);
  const scope = propertyFilter(ctx);
  const vacant = all<{ id: number; code: string; property_name: string; rent_kes: number }>(
    ctx.db,
    `SELECT u.id, u.code, p.name AS property_name, u.rent_kes FROM units u JOIN properties p ON p.id = u.property_id
      WHERE u.active = 1 AND ${scope.sql}
        AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.unit_id = u.id AND l.start_date <= ? AND COALESCE(l.ended_on, l.end_date, '9999-12-31') >= ?)
      ORDER BY p.id, u.code`,
    ...scope.params,
    today,
    today,
  ).map((u) => {
    const last = infos
      .filter((l) => l.unitId === u.id && l.status === 'ended')
      .sort((a, b) =>
        (a.endedOn ?? a.endDate ?? '') < (b.endedOn ?? b.endDate ?? '') ? 1 : -1,
      )[0];
    const end = last ? (last.endedOn ?? last.endDate) : null;
    return {
      unitId: u.id,
      unitCode: u.code,
      propertyName: u.property_name,
      rentKes: u.rent_kes,
      lastTenant: last?.tenantName ?? null,
      vacantSince: end ? addDays(end, 1) : null,
    };
  });
  const endedWithDeposit = infos
    .filter((l) => l.status === 'ended')
    .map((l) => ({ ...l, heldKes: depositSummary(ctx.db, l.leaseId).heldKes }))
    .filter((l) => l.heldKes > 0);
  return { expiring, vacant, endedWithDeposit };
}

// ---------------------------------------------------------------------------------------------
// Owner statement, expenses and closing a month
// ---------------------------------------------------------------------------------------------

export interface ExpenseRow {
  id: number;
  spentOn: string;
  category: string;
  description: string;
  receiptText: string;
  amountKes: number;
}

export interface OwnerStatement {
  propertyId: number;
  propertyName: string;
  period: string;
  commissionBp: number;
  collectedKes: number;
  collectedByMethod: { method: string; amountKes: number }[];
  commissionKes: number;
  expensesKes: number;
  expenses: ExpenseRow[];
  netKes: number;
  depositsReceivedKes: number;
  billedKes: number;
  closed: { remittedOn: string; createdAt: number } | null;
}

/**
 * What the owner of a property is owed for a month. Collected is cash that arrived in the month
 * (a late callback lands in the month it arrives). A closed month shows the figures stored when it
 * was closed; they never change afterwards.
 */
export function ownerStatement(ctx: Ctx, propertyId: number, period: string): OwnerStatement {
  assertProperty(ctx, propertyId);
  const prop = get<{ name: string; commission_bp: number }>(
    ctx.db,
    'SELECT name, commission_bp FROM properties WHERE id = ?',
    propertyId,
  );
  if (!prop) throw notFound('That property does not exist.');
  const { from, to } = monthBounds(period);
  const expenses = all<{
    id: number;
    spent_on: string;
    category: string;
    description: string;
    receipt_text: string;
    amount_kes: number;
  }>(
    ctx.db,
    `SELECT id, spent_on, category, description, receipt_text, amount_kes FROM expenses
      WHERE property_id = ? AND spent_on >= ? AND spent_on < ? ORDER BY spent_on, id`,
    propertyId,
    firstOfPeriod(period),
    firstOfPeriod(addMonths(period, 1)),
  ).map((e) => ({
    id: e.id,
    spentOn: e.spent_on,
    category: e.category,
    description: e.description,
    receiptText: e.receipt_text,
    amountKes: e.amount_kes,
  }));
  const byMethod = all<{ method: string; total: number }>(
    ctx.db,
    `SELECT p.method, SUM(p.amount_kes) AS total FROM payments p JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id
      WHERE u.property_id = ? AND p.method <> 'deposit_offset' AND p.received_at >= ? AND p.received_at < ? GROUP BY p.method ORDER BY p.method`,
    propertyId,
    from,
    to,
  ).map((r) => ({ method: r.method, amountKes: r.total }));
  const live = {
    collectedKes: byMethod.reduce((s, r) => s + r.amountKes, 0),
    expensesKes: expenses.reduce((s, e) => s + e.amountKes, 0),
  };
  const closed = get<{
    collected_kes: number;
    commission_kes: number;
    expenses_kes: number;
    net_kes: number;
    commission_bp: number;
    remitted_on: string;
    created_at: number;
  }>(
    ctx.db,
    'SELECT collected_kes, commission_kes, expenses_kes, net_kes, commission_bp, remitted_on, created_at FROM remittances WHERE property_id = ? AND period = ?',
    propertyId,
    period,
  );
  const collectedKes = closed ? closed.collected_kes : live.collectedKes;
  const commissionBp = closed ? closed.commission_bp : prop.commission_bp;
  const commissionKes = closed
    ? closed.commission_kes
    : roundDiv(live.collectedKes * commissionBp, 10_000);
  const expensesKes = closed ? closed.expenses_kes : live.expensesKes;
  return {
    propertyId,
    propertyName: prop.name,
    period,
    commissionBp,
    collectedKes,
    collectedByMethod: byMethod,
    commissionKes,
    expensesKes,
    expenses,
    netKes: collectedKes - commissionKes - expensesKes,
    depositsReceivedKes: scalar<number>(
      ctx.db,
      `SELECT COALESCE(SUM(d.amount_kes),0) FROM deposits d JOIN leases l ON l.id = d.lease_id JOIN units u ON u.id = l.unit_id
        WHERE u.property_id = ? AND d.kind = 'receipt' AND d.at >= ? AND d.at < ?`,
      [propertyId, from, to],
      0,
    ),
    billedKes: scalar<number>(
      ctx.db,
      `SELECT COALESCE(SUM(c.amount_kes),0) FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id WHERE u.property_id = ? AND c.period = ?`,
      [propertyId, period],
      0,
    ),
    closed: closed ? { remittedOn: closed.remitted_on, createdAt: closed.created_at } : null,
  };
}

export interface ExpenseInput {
  propertyId: number;
  spentOn: string;
  category: 'repairs' | 'utilities' | 'security' | 'cleaning' | 'insurance' | 'other';
  description: string;
  receiptText: string;
  amountKes: number;
  reference: string;
}

export function recordExpense(ctx: Ctx, e: ExpenseInput): { id: number; alreadyRecorded: boolean } {
  return tx(ctx.db, () => {
    assertProperty(ctx, e.propertyId);
    const ref = `exp:${e.reference}`;
    const existing = get<{ id: number }>(
      ctx.db,
      'SELECT id FROM expenses WHERE source_ref = ?',
      ref,
    );
    if (existing) return { id: existing.id, alreadyRecorded: true };
    if (!get(ctx.db, 'SELECT id FROM properties WHERE id = ?', e.propertyId))
      throw notFound('That property does not exist.');
    if (
      get(
        ctx.db,
        'SELECT id FROM remittances WHERE property_id = ? AND period = ?',
        e.propertyId,
        e.spentOn.slice(0, 7),
      )
    ) {
      throw conflict(
        'That month is already closed. Date the expense in the current month instead.',
        'period_closed',
      );
    }
    if (e.spentOn > nairobiDate(ctx.now()))
      throw unprocessable('The expense date is in the future.', 'spentOn');
    const id = insert(
      ctx.db,
      `INSERT INTO expenses (property_id, spent_on, category, description, receipt_text, amount_kes, source_ref, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      e.propertyId,
      e.spentOn,
      e.category,
      e.description,
      e.receiptText,
      e.amountKes,
      ref,
      ctx.actor.id,
      ctx.now(),
    );
    post(ctx, {
      kind: 'expense',
      refType: 'expense',
      refId: id,
      memo: e.description,
      lines: [
        { account: ACCOUNTS.expenses, side: 'D', amount: e.amountKes, propertyId: e.propertyId },
        { account: ACCOUNTS.cash, side: 'C', amount: e.amountKes, propertyId: e.propertyId },
      ],
    });
    audit(ctx, 'expense.record', 'expense', id, {
      propertyId: e.propertyId,
      amount: e.amountKes,
      category: e.category,
    });
    return { id, alreadyRecorded: false };
  });
}

/**
 * Close a month for a property and record the remittance: the commission kept and the net sent to
 * the owner are posted to the journal and the figures are stored, so the statement for that month
 * can never change. Money that arrives later is counted in the month it arrives.
 */
export function closeStatement(
  ctx: Ctx,
  propertyId: number,
  period: string,
): { remittanceId: number; netKes: number; commissionKes: number } {
  return tx(ctx.db, () => {
    if (period >= currentPeriod(ctx.now()))
      throw unprocessable('A month can be closed once it has ended.', 'period');
    const s = ownerStatement(ctx, propertyId, period);
    if (s.closed) throw conflict('That month is already closed.', 'already_closed');
    if (s.netKes < 0)
      throw conflict(
        'Expenses are higher than what was collected, so there is nothing to remit. Move the extra expenses to next month or ask the owner to cover them.',
        'negative_net',
      );
    const id = insert(
      ctx.db,
      `INSERT INTO remittances (property_id, period, collected_kes, commission_kes, expenses_kes, net_kes, commission_bp, remitted_on, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      propertyId,
      period,
      s.collectedKes,
      s.commissionKes,
      s.expensesKes,
      s.netKes,
      s.commissionBp,
      nairobiDate(ctx.now()),
      ctx.actor.id,
      ctx.now(),
    );
    const lines = [
      ...(s.netKes > 0
        ? [{ account: ACCOUNTS.ownerRemittances, side: 'D' as const, amount: s.netKes, propertyId }]
        : []),
      ...(s.commissionKes > 0
        ? [
            {
              account: ACCOUNTS.commission,
              side: 'D' as const,
              amount: s.commissionKes,
              propertyId,
            },
          ]
        : []),
    ];
    const out = s.netKes + s.commissionKes;
    if (out > 0)
      post(ctx, {
        kind: 'remittance',
        refType: 'remittance',
        refId: id,
        memo: period,
        lines: [...lines, { account: ACCOUNTS.cash, side: 'C', amount: out, propertyId }],
      });
    audit(ctx, 'statement.close', 'remittance', id, {
      propertyId,
      period,
      net: s.netKes,
      commission: s.commissionKes,
    });
    return { remittanceId: id, netKes: s.netKes, commissionKes: s.commissionKes };
  });
}
