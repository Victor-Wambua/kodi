import {
  describeFlags,
  MOCK_GATEWAY_CAP_KES,
  reviewAdvice,
  SANDBOX_CHARGE_KES,
  type GatewayPayment,
  type GatewayStatus,
  type ProviderId,
} from '../../shared/gateway.ts';
import { normalisePhone, maskPhone } from '../../shared/phone.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { GatewayError, type Gateway } from '../gateway/client.ts';
import { SCENARIOS } from '../gateway/simulator.ts';
import { conflict, forbidden, notFound, tooMany, unprocessable } from '../lib/errors.ts';
import { randomHex } from '../lib/crypto.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { leaseBalance, recordPayment } from './ledger.ts';
import { assertLease } from './scope.ts';

export type Gateways = Partial<Record<ProviderId, Gateway>>;

export type RequestStatus = 'creating' | GatewayStatus;

export interface PayRequestRow {
  id: string;
  lease_id: number;
  amount_kes: number;
  provider: ProviderId;
  idem_key: string;
  gateway_payment_id: string | null;
  status: RequestStatus;
  flags: string;
  result_desc: string;
  receipt: string | null;
  payment_id: number | null;
  phone_masked: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  last_polled_at: number;
}

export interface PayRequestView {
  id: string;
  leaseId: number;
  provider: ProviderId;
  /** What the person asked to pay, and what the gateway was actually asked to charge. */
  amountKes: number;
  chargedKes: number;
  status: RequestStatus;
  phoneMasked: string | null;
  flags: string[];
  /** One sentence for a person: what is happening and what to do next. */
  message: string;
  paymentId: number | null;
  receiptNo: string | null;
  mpesaReceipt: string | null;
  expiresAt: number;
  /** True once a late or unclear result means a person has to look at it. */
  needsPerson: boolean;
  /** Seconds to wait before asking again, when the gateway asked us to slow down. */
  retryAfterSeconds?: number;
}

/** How long after the gateway's deadline we keep asking, in case a late success moves it to review. */
export const LATE_WATCH_MS = 45_000;
const MIN_POLL_GAP_MS = 800;

const FAIL_COPY: Record<'failed' | 'cancelled' | 'timed_out', string> = {
  failed: 'M-Pesa did not complete this payment, so nothing was charged. You can try again.',
  cancelled: 'The prompt was cancelled on the phone, so nothing was charged. You can try again.',
  timed_out:
    'No answer came before the deadline, so nothing was recorded. If money left your M-Pesa, tell the landlord with the M-Pesa message; do not pay twice.',
};

const shortId = (): string => `KD${randomHex(5).toUpperCase().slice(0, 8)}`;

function chargeFor(provider: ProviderId, amount: number): number {
  return provider === 'sandbox' ? SANDBOX_CHARGE_KES : amount;
}

function messageFor(r: PayRequestRow, flags: string[]): string {
  switch (r.status) {
    case 'creating':
      return 'Sending the request. If this stays here, press Try again: you will not be charged twice.';
    case 'pending':
      return 'Check your phone for the M-Pesa prompt and enter your PIN. After you approve, we confirm it with M-Pesa. That can take up to 30 seconds, and nothing is marked paid until then.';
    case 'succeeded':
      return 'Paid. The payment has been recorded and applied to what you owe.';
    case 'needs_review':
      return `A person needs to look at this. ${reviewAdvice(flags).why} Nothing has been applied yet.`;
    default:
      return FAIL_COPY[r.status];
  }
}

function view(
  db: Db,
  r: PayRequestRow,
  extra: { retryAfterSeconds?: number } = {},
): PayRequestView {
  const flags = JSON.parse(r.flags) as string[];
  const pay =
    r.payment_id === null
      ? null
      : get<{ receipt_no: string; mpesa_receipt: string | null }>(
          db,
          'SELECT receipt_no, mpesa_receipt FROM payments WHERE id = ?',
          r.payment_id,
        );
  return {
    id: r.id,
    leaseId: r.lease_id,
    provider: r.provider,
    amountKes: r.amount_kes,
    chargedKes: chargeFor(r.provider, r.amount_kes),
    status: r.status,
    phoneMasked: r.phone_masked,
    flags,
    message:
      messageFor(r, flags) +
      (describeFlags(flags).length && r.status !== 'needs_review'
        ? ` ${describeFlags(flags).join(' ')}`
        : ''),
    paymentId: r.payment_id,
    receiptNo: pay?.receipt_no ?? null,
    mpesaReceipt: pay?.mpesa_receipt ?? r.receipt,
    expiresAt: r.expires_at,
    needsPerson: r.status === 'needs_review',
    ...extra,
  };
}

const rowById = (db: Db, id: string): PayRequestRow | undefined =>
  get<PayRequestRow>(db, 'SELECT * FROM payment_requests WHERE id = ?', id);

export interface CreateInput {
  leaseId: number;
  amountKes: number;
  phone: string;
  provider: ProviderId;
  scenario?: string;
  idempotencyKey: string;
  /** The person ticked "this sends a real prompt". Never stored. */
  sandboxAcknowledged?: boolean;
}

const sourceRefFor = (provider: ProviderId, gatewayId: string) => `gw:${provider}:${gatewayId}`;

/**
 * Start a payment. The request row, with its idempotency key, is written and committed BEFORE the
 * gateway is called, so a reload, a double tap or a dropped connection can only ever retry the same
 * payment, never create a second one. Nothing is recorded as paid here: only `refresh` does that, and
 * only when the gateway itself says `succeeded`.
 */
export async function createPayRequest(
  ctx: Ctx,
  gateways: Gateways,
  allowScenarios: boolean,
  input: CreateInput,
): Promise<PayRequestView> {
  if (ctx.actor.role !== 'tenant') throw forbidden('Only the tenant can pay from this screen.');
  assertLease(ctx, input.leaseId);
  const gw = gateways[input.provider];
  if (!gw) throw unprocessable('That way of paying is not available here.', 'provider');

  const existing = get<PayRequestRow>(
    ctx.db,
    'SELECT * FROM payment_requests WHERE idem_key = ?',
    input.idempotencyKey,
  );
  let row: PayRequestRow;
  if (existing) {
    if (
      existing.lease_id !== input.leaseId ||
      existing.amount_kes !== input.amountKes ||
      existing.provider !== input.provider
    ) {
      throw conflict(
        'That idempotency key was already used for a different payment.',
        'idempotency_conflict',
      );
    }
    row = existing;
    if (row.status !== 'creating') return view(ctx.db, row);
  } else {
    const phone = normalisePhone(input.phone);
    if (!phone) throw unprocessable('Enter a Safaricom number like 0712 345 678.', 'phone');
    if (input.provider === 'sandbox' && input.sandboxAcknowledged !== true) {
      throw unprocessable(
        'Tick the box to confirm you understand this sends a real prompt.',
        'sandboxAcknowledged',
        'acknowledgement_required',
      );
    }
    if (
      input.scenario !== undefined &&
      (!allowScenarios ||
        input.provider === 'sandbox' ||
        !(SCENARIOS as readonly string[]).includes(input.scenario))
    ) {
      throw unprocessable('That test outcome is not available.', 'scenario');
    }
    const owed = leaseBalance(ctx.db, input.leaseId).outstanding;
    if (owed <= 0) throw conflict('Nothing is owed on this lease right now.', 'nothing_owed');
    if (input.amountKes < 1 || input.amountKes > owed) {
      throw unprocessable(
        `Enter an amount from KES 1 up to KES ${owed.toLocaleString('en-KE')}, which is what you owe.`,
        'amount',
      );
    }
    if (input.provider === 'gateway' && input.amountKes > MOCK_GATEWAY_CAP_KES) {
      throw unprocessable(
        `The mock gateway accepts up to KES ${MOCK_GATEWAY_CAP_KES.toLocaleString('en-KE')} a payment. Use the in-browser simulator for a larger amount, or pay part now.`,
        'amount',
        'over_cap',
      );
    }
    const open = get<{ id: string }>(
      ctx.db,
      `SELECT id FROM payment_requests WHERE lease_id = ? AND status IN ('creating','pending')`,
      input.leaseId,
    );
    if (open)
      throw conflict(
        'A payment for this lease is already waiting for an answer. Wait for it to finish first.',
        'request_in_flight',
      );
    const now = ctx.now();
    const id = shortId();
    tx(ctx.db, () => {
      insert(
        ctx.db,
        `INSERT INTO payment_requests (id, lease_id, amount_kes, provider, idem_key, status, phone_masked, requested_by, created_at, updated_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        input.leaseId,
        input.amountKes,
        input.provider,
        input.idempotencyKey,
        'creating',
        maskPhone(phone),
        ctx.actor.id,
        now,
        now,
        now + 150_000,
      );
      audit(ctx, 'pay.request', 'payment_request', id, {
        leaseId: input.leaseId,
        amount: input.amountKes,
        provider: input.provider,
      });
    });
    row = rowById(ctx.db, id) as PayRequestRow;
    // The phone is held only in this call; it is sent to the gateway and not stored.
    return send(ctx, gw, row, phone, input.scenario);
  }
  // A retry of a request that never got an answer: same row, same key, so the gateway cannot create a second payment.
  const phone = normalisePhone(input.phone);
  if (!phone) throw unprocessable('Enter the number again to retry.', 'phone');
  return send(ctx, gw, row, phone, input.scenario);
}

async function send(
  ctx: Ctx,
  gw: Gateway,
  row: PayRequestRow,
  phone: string,
  scenario: string | undefined,
): Promise<PayRequestView> {
  try {
    const { payment } = await gw.createPayment(
      {
        amount: chargeFor(row.provider, row.amount_kes),
        phone,
        reference: row.id,
        description: 'Rent',
        ...(scenario && row.provider !== 'sandbox' ? { scenario } : {}),
      },
      row.idem_key,
    );
    return apply(ctx, row, payment);
  } catch (err) {
    if (!(err instanceof GatewayError)) throw err;
    if (err.unknownOutcome) {
      // We do not know whether the payment exists. Keep the row as `creating`; a retry reuses the key.
      return view(ctx.db, rowById(ctx.db, row.id) as PayRequestRow);
    }
    const status: GatewayStatus = 'failed';
    run(
      ctx.db,
      `UPDATE payment_requests SET status = ?, result_desc = ?, updated_at = ? WHERE id = ?`,
      status,
      err.message.slice(0, 200),
      ctx.now(),
      row.id,
    );
    if (err.status === 429)
      throw tooMany(
        'The gateway is limiting requests right now. Nothing was charged. Wait a moment and try again.',
        err.retryAfterSeconds ?? 30,
      );
    if (err.code === 'amount_exceeds_key_cap')
      throw unprocessable(
        'That amount is over this gateway’s limit for the demo. Nothing was charged.',
        'amount',
        'over_cap',
      );
    if (err.code === 'phone_not_approved')
      throw unprocessable(
        'This gateway only accepts approved phone numbers. Nothing was charged.',
        'phone',
        'phone_not_approved',
      );
    throw unprocessable(
      `The gateway did not accept the request, so nothing was charged. ${err.message}`,
      err.field,
      'rejected',
    );
  }
}

/** Update our row from the gateway's payment and, only when the gateway says succeeded, record the money. */
function apply(ctx: Ctx, row: PayRequestRow, p: GatewayPayment): PayRequestView {
  return tx(ctx.db, () => {
    const fresh = rowById(ctx.db, row.id) as PayRequestRow;
    let status: RequestStatus = p.status;
    let flags = [...p.flags];
    let paymentId = fresh.payment_id;
    const expected = chargeFor(fresh.provider, fresh.amount_kes);
    if (p.status === 'succeeded') {
      if (p.amount !== expected || p.reference !== fresh.id) {
        // The success does not describe this request. Never apply it; hand it to a person.
        status = 'needs_review';
        flags = [...flags, 'amount_mismatch'];
      } else if (paymentId === null) {
        const r = recordPayment(ctx, {
          leaseId: fresh.lease_id,
          amount: expected,
          method: 'mpesa_prompt',
          sourceRef: sourceRefFor(fresh.provider, p.id),
          mpesaReceipt: p.mpesa_receipt ?? null,
          payerMasked: p.phone_masked,
          receivedAt: Date.parse(p.updated_at) || ctx.now(),
          note:
            fresh.provider === 'sandbox'
              ? 'Safaricom sandbox KES 1 test charge'
              : `Prompt ${fresh.id}`,
        });
        paymentId = r.payment.id;
      }
    }
    run(
      ctx.db,
      `UPDATE payment_requests SET gateway_payment_id = ?, status = ?, flags = ?, result_desc = ?, receipt = ?, payment_id = ?, updated_at = ?, last_polled_at = ?, expires_at = ? WHERE id = ?`,
      p.id,
      status,
      JSON.stringify(flags),
      (p.result_desc ?? '').slice(0, 200),
      p.mpesa_receipt ?? null,
      paymentId,
      ctx.now(),
      ctx.now(),
      Date.parse(p.expires_at) || fresh.expires_at,
      fresh.id,
    );
    if (
      status === 'needs_review' &&
      !get(
        ctx.db,
        'SELECT id FROM exceptions WHERE source_ref = ?',
        `gwx:${fresh.provider}:${p.id}`,
      )
    ) {
      insert(
        ctx.db,
        `INSERT INTO exceptions (kind, source_ref, mpesa_receipt, amount_kes, paid_at, account_text, phone_masked, details, suggestions, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        'gateway_review',
        `gwx:${fresh.provider}:${p.id}`,
        p.mpesa_receipt ?? null,
        expected,
        Date.parse(p.updated_at) || ctx.now(),
        fresh.id,
        fresh.phone_masked,
        `Prompt ${fresh.id}. ${describeFlags(flags).join(' ')}`,
        JSON.stringify(
          (() => {
            const l = get<{ code: string }>(
              ctx.db,
              'SELECT u.code FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?',
              fresh.lease_id,
            );
            return l
              ? [{ unitId: 0, leaseId: fresh.lease_id, code: l.code, reasons: ['phone'] }]
              : [];
          })(),
        ),
        ctx.now(),
      );
      audit(ctx, 'pay.needs_review', 'payment_request', fresh.id, { flags });
    }
    return view(ctx.db, rowById(ctx.db, fresh.id) as PayRequestRow);
  });
}

/**
 * Ask the gateway where a payment stands. Safe to call as often as a poll loop likes: calls closer
 * than a second return the stored state, a settled payment is never asked about again, and a
 * repeat of a success records nothing twice.
 */
export async function refreshPayRequest(
  ctx: Ctx,
  gateways: Gateways,
  id: string,
): Promise<PayRequestView> {
  const row = rowById(ctx.db, id);
  if (!row) throw notFound('We could not find that payment.');
  assertLease(ctx, row.lease_id);
  const settled =
    row.status === 'succeeded' || row.status === 'failed' || row.status === 'cancelled';
  const lateWatch = row.status === 'timed_out' && ctx.now() < row.expires_at + LATE_WATCH_MS;
  if (
    settled ||
    (row.status === 'timed_out' && !lateWatch) ||
    row.status === 'needs_review' ||
    row.status === 'creating' ||
    !row.gateway_payment_id
  ) {
    return view(ctx.db, row);
  }
  if (ctx.now() - row.last_polled_at < MIN_POLL_GAP_MS) return view(ctx.db, row);
  const gw = gateways[row.provider];
  if (!gw) return view(ctx.db, row);
  try {
    const p = await gw.getPayment(row.gateway_payment_id);
    return apply(ctx, row, p);
  } catch (err) {
    if (err instanceof GatewayError) {
      run(ctx.db, 'UPDATE payment_requests SET last_polled_at = ? WHERE id = ?', ctx.now(), id);
      return view(
        ctx.db,
        rowById(ctx.db, id) as PayRequestRow,
        err.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: err.retryAfterSeconds },
      );
    }
    throw err;
  }
}

/** The tenant's own requests, newest first, so a reload can resume a payment in flight. */
export function listPayRequests(ctx: Ctx, leaseId?: number): PayRequestView[] {
  if (leaseId !== undefined) assertLease(ctx, leaseId);
  const rows =
    ctx.actor.role === 'tenant'
      ? all<PayRequestRow>(
          ctx.db,
          `SELECT r.* FROM payment_requests r JOIN leases l ON l.id = r.lease_id WHERE l.tenant_id = ? AND (? IS NULL OR r.lease_id = ?) ORDER BY r.created_at DESC LIMIT 20`,
          ctx.actor.tenantId ?? -1,
          leaseId ?? null,
          leaseId ?? null,
        )
      : all<PayRequestRow>(
          ctx.db,
          `SELECT * FROM payment_requests WHERE (? IS NULL OR lease_id = ?) ORDER BY created_at DESC LIMIT 50`,
          leaseId ?? null,
          leaseId ?? null,
        );
  return rows.map((r) => view(ctx.db, r));
}
