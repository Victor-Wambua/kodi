import {
  addDays,
  addMonths,
  currentPeriod,
  dueDateFor,
  firstOfPeriod,
  nairobiDate,
  startOfNairobiDay,
} from '../../shared/time.ts';
import { maskPhone } from '../../shared/phone.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/core.ts';
import { insert } from '../db/core.ts';
import { applyRun, previewRun } from '../domain/billing.ts';
import type { Ctx } from '../domain/context.ts';
import { SYSTEM_ACTOR } from '../domain/context.ts';
import { receiveDeposit } from '../domain/deposits.ts';
import { recordPayment } from '../domain/ledger.ts';
import { closeStatement, recordExpense } from '../domain/reports.ts';
import {
  createLease,
  createProperty,
  createTenant,
  createUnit,
  setPaymentPlan,
} from '../domain/setup.ts';
import { hmacHex } from '../lib/crypto.ts';

/**
 * Synthetic data for the demo and the tests. Every name, number and amount is invented. Phone numbers
 * are in the 0700 000 xxx block. The data is dated relative to `now`, so the ageing buckets are
 * filled whatever day the demo is opened.
 */
export const DEMO_PIN = '135790';

type Pattern = 'good' | 'late' | 'arrears2' | 'arrears3' | 'partial' | 'plan' | 'new' | 'ended';

interface UnitSpec {
  code: string;
  rent: number;
  deposit: number;
  tenant: string;
  phone: string;
  /** months before the current one that the lease started */
  monthsAgo: number;
  pattern: Pattern;
  charges?: { kind: 'service' | 'water' | 'other'; label: string; amount: number }[];
  dueDay?: number;
  grace?: number;
  endsInDays?: number;
  /** The lease ended on the last day of the previous month. */
  endedLastMonth?: boolean;
}

const SERVICE = [{ kind: 'service' as const, label: 'Garbage and security', amount: 1_000 }];

const JACARANDA: UnitSpec[] = [
  {
    code: 'A101',
    rent: 15_000,
    deposit: 15_000,
    tenant: 'Wanjiku Demo',
    phone: '0700000101',
    monthsAgo: 14,
    pattern: 'good',
    grace: 5,
  },
  {
    code: 'A102',
    rent: 15_000,
    deposit: 15_000,
    tenant: 'Otieno Demo',
    phone: '0700000102',
    monthsAgo: 9,
    pattern: 'good',
    grace: 5,
    dueDay: 15,
  },
  {
    code: 'A103',
    rent: 22_000,
    deposit: 22_000,
    tenant: 'Achieng Demo',
    phone: '0700000103',
    monthsAgo: 11,
    pattern: 'late',
    grace: 5,
    charges: SERVICE,
  },
  {
    code: 'A104',
    rent: 22_000,
    deposit: 22_000,
    tenant: 'Kiprop Demo',
    phone: '0700000104',
    monthsAgo: 11,
    pattern: 'good',
    grace: 5,
    charges: SERVICE,
    endsInDays: 38,
  },
  {
    code: 'A105',
    rent: 8_000,
    deposit: 8_000,
    tenant: 'Njeri Demo',
    phone: '0700000105',
    monthsAgo: 6,
    pattern: 'arrears2',
    grace: 5,
  },
  {
    code: 'A106',
    rent: 8_000,
    deposit: 8_000,
    tenant: 'Mutua Demo',
    phone: '0700000106',
    monthsAgo: 8,
    pattern: 'good',
    grace: 5,
    dueDay: 28,
  },
  {
    code: 'A107',
    rent: 15_000,
    deposit: 15_000,
    tenant: 'Naliaka Demo',
    phone: '0700000107',
    monthsAgo: 10,
    pattern: 'arrears3',
    grace: 5,
  },
  {
    code: 'A108',
    rent: 15_000,
    deposit: 15_000,
    tenant: 'Barasa Demo',
    phone: '0700000108',
    monthsAgo: 7,
    pattern: 'plan',
    grace: 5,
  },
  {
    code: 'A109',
    rent: 15_000,
    deposit: 15_000,
    tenant: 'Chebet Demo',
    phone: '0700000109',
    monthsAgo: 0,
    pattern: 'new',
    grace: 5,
  },
  {
    code: 'A110',
    rent: 15_000,
    deposit: 15_000,
    tenant: '',
    phone: '',
    monthsAgo: 0,
    pattern: 'good',
  },
];

const MTAANI: UnitSpec[] = [
  {
    code: 'B201',
    rent: 9_000,
    deposit: 9_000,
    tenant: 'Kamau Demo',
    phone: '0700000201',
    monthsAgo: 12,
    pattern: 'ended',
    grace: 3,
    endedLastMonth: true,
  },
  {
    code: 'B202',
    rent: 9_000,
    deposit: 9_000,
    tenant: 'Wairimu Demo',
    phone: '0700000202',
    monthsAgo: 12,
    pattern: 'good',
    grace: 3,
  },
  {
    code: 'B203',
    rent: 12_000,
    deposit: 12_000,
    tenant: 'Odero Demo',
    phone: '0700000203',
    monthsAgo: 5,
    pattern: 'partial',
    grace: 3,
    charges: [{ kind: 'water', label: 'Water (fixed)', amount: 500 }],
  },
  {
    code: 'B204',
    rent: 12_000,
    deposit: 12_000,
    tenant: 'Akinyi Demo',
    phone: '0700000204',
    monthsAgo: 8,
    pattern: 'good',
    grace: 3,
    dueDay: 28,
    charges: [{ kind: 'water', label: 'Water (fixed)', amount: 500 }],
  },
  {
    code: 'B205',
    rent: 9_000,
    deposit: 9_000,
    tenant: 'Muriuki Demo',
    phone: '0700000205',
    monthsAgo: 4,
    pattern: 'good',
    grace: 3,
  },
  {
    code: 'B206',
    rent: 12_000,
    deposit: 12_000,
    tenant: '',
    phone: '',
    monthsAgo: 0,
    pattern: 'good',
  },
];

/** A tiny deterministic generator so the demo looks the same every time it is seeded. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export interface SeedResult {
  ownerId: number;
  propertyIds: { jacaranda: number; mtaani: number };
  /** Receipt of a payment already recorded, for the sample statement's duplicate line. */
  knownReceipt: string;
  leaseByUnit: Record<string, number>;
  tenantByUnit: Record<string, number>;
}

export interface SeedOptions {
  now: number;
  config: Config;
  /** Called between phases so a browser can paint and respond while the demo data is built. */
  yieldToMain?: () => Promise<void>;
  /** A precomputed hash of DEMO_PIN, so seeding costs one key derivation, not one per account. */
  pinHash: string;
}

export async function seedDemo(db: Db, opts: SeedOptions): Promise<SeedResult> {
  const clock = { t: opts.now };
  const breathe = async () => {
    if (opts.yieldToMain) await opts.yieldToMain();
  };
  const ctx: Ctx = { db, now: () => clock.t, actor: SYSTEM_ACTOR, requestId: 'seed' };
  const at = (date: string, hour = 9) => {
    clock.t = startOfNairobiDay(date) + hour * 3_600_000;
  };
  const today = nairobiDate(opts.now);
  const thisPeriod = currentPeriod(opts.now);
  const rand = rng(2026);
  let receiptSeq = 0;
  const mpesaCode = () => {
    receiptSeq += 1;
    return `SKD${(1_000_000 + receiptSeq * 7919).toString(36).toUpperCase().padStart(7, '0')}`.slice(
      0,
      10,
    );
  };
  let knownReceipt = '';

  at(addDays(firstOfPeriod(addMonths(thisPeriod, -14)), 0));
  const jacaranda = createProperty(ctx, {
    name: 'Jacaranda Court',
    address: 'Demo Road, Nairobi',
    commissionBp: 800,
    lateFeeMode: 'percent',
    lateFeeFlatKes: 0,
    lateFeePercentBp: 500,
    lateFeeCapKes: 1_000,
  });
  const mtaani = createProperty(ctx, {
    name: 'Mtaani Flats',
    address: 'Sample Lane, Nairobi',
    commissionBp: 1000,
    lateFeeMode: 'flat',
    lateFeeFlatKes: 500,
    lateFeePercentBp: 0,
    lateFeeCapKes: 0,
  });

  // users: one shared demo PIN, hashed once (the hash carries its own salt)
  const user = (username: string, name: string, role: string, tenantId: number | null) =>
    insert(
      db,
      'INSERT INTO users (username, name, role, pin_hash, tenant_id, created_at) VALUES (?,?,?,?,?,?)',
      username,
      name,
      role,
      opts.pinHash,
      tenantId,
      clock.t,
    );
  const ownerId = user('owner', 'Olive Owner (demo)', 'owner', null);
  user('agent', 'Asha Agent (demo)', 'agent', null);
  const caretakerId = user('caretaker', 'Chege Caretaker (demo)', 'caretaker', null);
  insert(
    db,
    'INSERT INTO user_properties (user_id, property_id) VALUES (?,?)',
    caretakerId,
    jacaranda,
  );

  const leaseByUnit: Record<string, number> = {};
  const tenantByUnit: Record<string, number> = {};
  const specs = [
    ...JACARANDA.map((s) => ({ s, p: jacaranda })),
    ...MTAANI.map((s) => ({ s, p: mtaani })),
  ];
  const leases: { spec: UnitSpec; leaseId: number; start: string; dueDay: number }[] = [];
  const newcomers: { spec: UnitSpec; unitId: number; tenantId: number; dueDay: number }[] = [];

  for (const { s, p } of specs) {
    await breathe();
    const startPeriod = addMonths(thisPeriod, -s.monthsAgo);
    const unitId = createUnit(ctx, {
      propertyId: p,
      code: s.code,
      rentKes: s.rent,
      depositKes: s.deposit,
      charges: (s.charges ?? []).map((c) => ({
        kind: c.kind,
        label: c.label,
        amountKes: c.amount,
      })),
    });
    if (!s.tenant) continue;
    const dueDay = s.dueDay ?? 5;
    const hash = await hmacHex(opts.config.phoneHashKey, `254${s.phone.slice(1)}`);
    const tenantId = createTenant(ctx, {
      name: s.tenant,
      phoneHash: hash,
      phoneMasked: maskPhone(`254${s.phone.slice(1)}`),
    });
    tenantByUnit[s.code] = tenantId;
    if (s.code === 'A101') user('wanjiku', 'Wanjiku Demo (tenant)', 'tenant', tenantId);
    if (s.pattern === 'new') {
      newcomers.push({ spec: s, unitId, tenantId, dueDay });
      continue;
    }
    const start = firstOfPeriod(startPeriod);
    const end = s.endedLastMonth
      ? addDays(firstOfPeriod(thisPeriod), -1)
      : s.endsInDays
        ? addDays(today, s.endsInDays)
        : null;
    at(start);
    const leaseId = createLease(ctx, {
      unitId,
      tenantId,
      startDate: start,
      endDate: end,
      dueDay,
      graceDays: s.grace ?? 0,
      rentKes: null,
      depositKes: null,
    });
    leaseByUnit[s.code] = leaseId;
    leases.push({ spec: s, leaseId, start, dueDay });
    // deposit received at move in (A106 only half: a deposit still being paid off)
    receiveDeposit(ctx, {
      leaseId,
      amount: s.code === 'A106' ? s.deposit / 2 : s.deposit,
      reference: `seed-dep-${s.code}`,
      note: 'Received at move in',
    });
  }

  // Month by month, oldest first: invoice the month, then the payments that month's tenants make.
  const firstPeriod = addMonths(thisPeriod, -7);
  for (let i = -7; i <= 0; i += 1) {
    await breathe();
    const period = addMonths(thisPeriod, i);
    const k = -i; // months ago
    at(firstOfPeriod(period), 8);
    const live = previewRun(ctx, period);
    if (live.items.length > 0)
      applyRun(ctx, period, { count: live.items.length, total: live.total });
    for (const { spec, leaseId, start, dueDay } of leases) {
      if (period < start.slice(0, 7) || period < firstPeriod) continue;
      const due = dueDateFor(period, dueDay);
      const monthly = spec.rent + (spec.charges ?? []).reduce((a, c) => a + c.amount, 0);
      const pay = (fraction: number, onDay: string) => {
        if (onDay > today || fraction <= 0) return;
        at(onDay, 10 + Math.floor(rand() * 6));
        const amount = Math.round((monthly * fraction) / 100) * 100;
        const method = rand() < 0.7 ? 'mpesa_statement' : 'cash';
        const code = method === 'mpesa_statement' ? mpesaCode() : null;
        recordPayment(ctx, {
          leaseId,
          amount,
          method,
          sourceRef: code ? `st:${code}` : `seed:${spec.code}:${period}:${onDay}`,
          mpesaReceipt: code,
          payerMasked: code ? maskPhone(`254${spec.phone.slice(1)}`) : null,
          receivedAt: clock.t,
          note: method === 'cash' ? 'Cash handed to the caretaker' : 'Paybill',
        });
        if (code && !knownReceipt && spec.code === 'A102') knownReceipt = code;
      };
      switch (spec.pattern) {
        case 'good':
          if (spec.code === 'A101' && k === 0) break; // the demo tenant owes this month
          pay(1, addDays(due, Math.floor(rand() * 3)));
          break;
        case 'late':
          if (k >= 2) pay(1, addDays(due, 1));
          else if (k === 1) pay(1, addDays(due, 12));
          break;
        case 'arrears2':
          if (k >= 3) pay(1, addDays(due, 2));
          break;
        case 'arrears3':
          if (k >= 6) pay(1, addDays(due, 3));
          else if (k === 5) pay(0.5, addDays(due, 9));
          break;
        case 'partial':
          if (k >= 2) pay(1, addDays(due, 1));
          else if (k === 1) pay(0.7, addDays(due, 4));
          break;
        case 'plan':
          if (k >= 3) pay(1, addDays(due, 2));
          else if (k === 2) pay(0.33, addDays(due, 6));
          break;
        case 'ended':
          if (k >= 1) pay(1, addDays(due, 1));
          break;
      }
    }
  }

  // The newest tenant moves in part-way through a month. Their lease is created last and left
  // un-invoiced, so the demo's monthly run has something to pro-rate.
  for (const n of newcomers) {
    const day = Number(today.slice(8, 10));
    const start = day >= 16 ? `${thisPeriod}-16` : `${addMonths(thisPeriod, -1)}-16`;
    at(start);
    const leaseId = createLease(ctx, {
      unitId: n.unitId,
      tenantId: n.tenantId,
      startDate: start,
      endDate: null,
      dueDay: n.dueDay,
      graceDays: n.spec.grace ?? 0,
      rentKes: null,
      depositKes: null,
    });
    leaseByUnit[n.spec.code] = leaseId;
    receiveDeposit(ctx, {
      leaseId,
      amount: n.spec.deposit,
      reference: `seed-dep-${n.spec.code}`,
      note: 'Received at move in',
    });
  }
  // An agreed payment plan.
  const a108 = leaseByUnit.A108;
  if (a108) {
    at(addDays(today, -20));
    setPaymentPlan(
      ctx,
      a108,
      true,
      'Agreed in person: KES 5,000 each week until the balance is clear.',
    );
  }

  // Expenses, and a closed month for the agent's history.
  for (let i = -6; i <= 0; i += 1) {
    const period = addMonths(thisPeriod, i);
    const day = `${period}-${i === 0 ? '02' : '18'}`;
    if (day > today) continue;
    at(day, 11);
    recordExpense(ctx, {
      propertyId: jacaranda,
      spentOn: day,
      category: 'repairs',
      description: 'Plumber: shared tap and gate lock',
      receiptText: `Receipt ${3000 + i * 7}, plumber and hardware`,
      amountKes: 2_400 + (i + 5) * 100,
      reference: `seed-exp-j-${period}`,
    });
    recordExpense(ctx, {
      propertyId: jacaranda,
      spentOn: day,
      category: 'security',
      description: 'Night guard, one month',
      receiptText: 'Paid by M-Pesa to the guard company',
      amountKes: 6_000,
      reference: `seed-exp-g-${period}`,
    });
    recordExpense(ctx, {
      propertyId: mtaani,
      spentOn: day,
      category: 'cleaning',
      description: 'Compound cleaning',
      receiptText: '',
      amountKes: 1_800,
      reference: `seed-exp-m-${period}`,
    });
  }
  for (const i of [-7, -6, -5, -4, -3, -2]) {
    const period = addMonths(thisPeriod, i);
    at(`${addMonths(period, 1)}-04`, 12);
    closeStatement(ctx, jacaranda, period);
    closeStatement(ctx, mtaani, period);
  }

  clock.t = opts.now;
  return { ownerId, propertyIds: { jacaranda, mtaani }, knownReceipt, leaseByUnit, tenantByUnit };
}
