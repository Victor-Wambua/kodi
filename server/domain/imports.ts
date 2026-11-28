import { maskPhone } from '../../shared/phone.ts';
import { matchLine, type Suggestion, type UnitIndexEntry } from '../../shared/matching.ts';
import {
  parseStatement,
  type StatementLine,
  type StatementProblem,
} from '../../shared/statement.ts';
import { nairobiDate } from '../../shared/time.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { paymentBySource, paymentByMpesaReceipt, recordPayment } from './ledger.ts';

/** Per line: what Kodi would do with it. Only `matched` is ever applied without a person. */
export type LineOutcome =
  | { kind: 'matched'; unitCode: string; tenantName: string; leaseId: number }
  | {
      kind: 'exception';
      reason: 'no_account' | 'unknown_account' | 'after_lease_end';
      suggestions: Suggestion[];
    }
  | { kind: 'duplicate'; receipt: string };

export interface PreviewLine {
  /** The line as read, with the phone number reduced to its mask: the full number never leaves this function. */
  line: Omit<StatementLine, 'phone'> & { phoneMasked: string | null };
  outcome: LineOutcome;
}

export interface ImportPreview {
  lines: PreviewLine[];
  skipped: StatementProblem[];
  errors: StatementProblem[];
  matched: number;
  exceptions: number;
  duplicates: number;
  totalKes: number;
}

/**
 * Which lease each unit has on a date, and who to suggest when it has none. `phoneHashes` maps a
 * normalised number to its keyed hash; it is computed by the caller (hashing is asynchronous).
 */
function unitIndexAt(ctx: Ctx, date: string): UnitIndexEntry[] {
  return all<{
    unit_id: number;
    code: string;
    lease_id: number | null;
    ended_id: number | null;
    phone_hash: string | null;
    ended_phone_hash: string | null;
  }>(
    ctx.db,
    `SELECT u.id AS unit_id, u.code,
       (SELECT l.id FROM leases l WHERE l.unit_id = u.id AND l.start_date <= ? AND COALESCE(l.ended_on, l.end_date, '9999-12-31') >= ?) AS lease_id,
       (SELECT l.id FROM leases l WHERE l.unit_id = u.id AND COALESCE(l.ended_on, l.end_date, '9999-12-31') < ? ORDER BY l.start_date DESC LIMIT 1) AS ended_id,
       (SELECT t.phone_hash FROM leases l JOIN tenants t ON t.id = l.tenant_id WHERE l.unit_id = u.id AND l.start_date <= ? AND COALESCE(l.ended_on, l.end_date, '9999-12-31') >= ?) AS phone_hash,
       (SELECT t.phone_hash FROM leases l JOIN tenants t ON t.id = l.tenant_id WHERE l.unit_id = u.id AND COALESCE(l.ended_on, l.end_date, '9999-12-31') < ? ORDER BY l.start_date DESC LIMIT 1) AS ended_phone_hash
       FROM units u WHERE u.active = 1`,
    date,
    date,
    date,
    date,
    date,
    date,
  ).map((r) => ({
    unitId: r.unit_id,
    code: r.code,
    leaseId: r.lease_id,
    endedLeaseId: r.lease_id === null ? r.ended_id : null,
    phoneHash: r.lease_id !== null ? r.phone_hash : r.ended_phone_hash,
  }));
}

const known = (ctx: Ctx, receipt: string): boolean =>
  !!paymentBySource(ctx.db, `st:${receipt}`) ||
  !!paymentByMpesaReceipt(ctx.db, receipt) ||
  !!get(ctx.db, 'SELECT id FROM exceptions WHERE source_ref = ?', `st:${receipt}`);

/** A phone-hash lookup for the lines of one file. */
export type PhoneHasher = (normalisedPhone: string) => Promise<string>;

/** Classify every line of a statement without writing anything. */
export async function previewImport(
  ctx: Ctx,
  csv: string,
  hashPhone: PhoneHasher,
): Promise<ImportPreview> {
  const parsed = parseStatement(csv);
  const lines: PreviewLine[] = [];
  const hashes = new Map<string, string>();
  for (const l of parsed.lines)
    if (l.phone && !hashes.has(l.phone)) hashes.set(l.phone, await hashPhone(l.phone));
  const indexByDate = new Map<string, UnitIndexEntry[]>();
  const names = new Map<number, string>(
    all<{ id: number; name: string }>(
      ctx.db,
      `SELECT l.id, t.name FROM leases l JOIN tenants t ON t.id = l.tenant_id`,
    ).map((r) => [r.id, r.name]),
  );
  let matched = 0;
  let exceptions = 0;
  let duplicates = 0;
  let totalKes = 0;
  for (const l of parsed.lines) {
    const date = nairobiDate(l.paidAt);
    let index = indexByDate.get(date);
    if (!index) indexByDate.set(date, (index = unitIndexAt(ctx, date)));
    const { phone: _phone, ...rest } = l;
    const withMask = { ...rest, phoneMasked: l.phone ? maskPhone(l.phone) : null };
    if (known(ctx, l.receipt)) {
      duplicates += 1;
      lines.push({ line: withMask, outcome: { kind: 'duplicate', receipt: l.receipt } });
      continue;
    }
    const m = matchLine(
      { account: l.account, phoneHash: l.phone ? (hashes.get(l.phone) ?? null) : null },
      index,
    );
    if (m.kind === 'matched') {
      matched += 1;
      totalKes += l.amount;
      const unit = index.find((u) => u.unitId === m.unitId);
      lines.push({
        line: withMask,
        outcome: {
          kind: 'matched',
          unitCode: unit?.code ?? '',
          tenantName: names.get(m.leaseId) ?? '',
          leaseId: m.leaseId,
        },
      });
    } else {
      exceptions += 1;
      lines.push({
        line: withMask,
        outcome: { kind: 'exception', reason: m.reason, suggestions: m.suggestions },
      });
    }
  }
  return {
    lines,
    skipped: parsed.skipped,
    errors: parsed.errors,
    matched,
    exceptions,
    duplicates,
    totalKes,
  };
}

export interface ImportResult {
  importId: number;
  matched: number;
  exceptions: number;
  duplicates: number;
  skipped: number;
  errors: number;
}

/**
 * Apply a statement: matched lines become payments (idempotent by receipt), everything else is
 * queued as an exception with suggestions. Importing the same file again records nothing new.
 */
export async function applyImport(
  ctx: Ctx,
  filename: string,
  csv: string,
  fileHash: string,
  hashPhone: PhoneHasher,
): Promise<ImportResult> {
  const preview = await previewImport(ctx, csv, hashPhone);
  if (preview.lines.length === 0 && preview.errors.length > 0)
    throw badRequest(preview.errors[0]?.message ?? 'The file could not be read.', 'csv');
  return tx(ctx.db, () => {
    let matched = 0;
    let exceptions = 0;
    let duplicates = 0;
    const importId = insert(
      ctx.db,
      `INSERT INTO imports (filename, file_hash, uploaded_by, at, line_count, matched, exceptions, duplicates, skipped)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      filename.slice(0, 80),
      fileHash,
      ctx.actor.id,
      ctx.now(),
      preview.lines.length,
      preview.matched,
      preview.exceptions,
      preview.duplicates,
      preview.skipped.length,
    );
    for (const { line, outcome } of preview.lines) {
      if (outcome.kind === 'duplicate') {
        duplicates += 1;
      } else if (outcome.kind === 'matched') {
        const r = recordPayment(ctx, {
          leaseId: outcome.leaseId,
          amount: line.amount,
          method: 'mpesa_statement',
          sourceRef: `st:${line.receipt}`,
          mpesaReceipt: line.receipt,
          payerMasked: line.phoneMasked,
          receivedAt: line.paidAt,
          note: `Statement ${filename.slice(0, 40)}`,
        });
        if (r.alreadyRecorded) duplicates += 1;
        else matched += 1;
      } else {
        insert(
          ctx.db,
          `INSERT INTO exceptions (kind, import_id, source_ref, mpesa_receipt, amount_kes, paid_at, account_text, phone_masked, phone_hash,
                                  details, suggestions, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          outcome.reason,
          importId,
          `st:${line.receipt}`,
          line.receipt,
          line.amount,
          line.paidAt,
          line.account.slice(0, 40),
          line.phoneMasked,
          null,
          line.name,
          JSON.stringify(outcome.suggestions),
          ctx.now(),
        );
        exceptions += 1;
      }
    }
    audit(ctx, 'import.apply', 'import', importId, {
      filename,
      matched,
      exceptions,
      duplicates,
      skipped: preview.skipped.length,
    });
    return {
      importId,
      matched,
      exceptions,
      duplicates,
      skipped: preview.skipped.length,
      errors: preview.errors.length,
    };
  });
}

export interface ExceptionRow {
  id: number;
  kind: string;
  mpesa_receipt: string | null;
  amount_kes: number;
  paid_at: number;
  account_text: string;
  phone_masked: string | null;
  details: string;
  suggestions: Suggestion[];
  status: string;
  resolution: string;
  created_at: number;
}

export function listExceptions(ctx: Ctx, status: 'open' | 'all' = 'open'): ExceptionRow[] {
  return all<Omit<ExceptionRow, 'suggestions'> & { suggestions: string }>(
    ctx.db,
    `SELECT id, kind, mpesa_receipt, amount_kes, paid_at, account_text, phone_masked, details, suggestions, status, resolution, created_at
       FROM exceptions WHERE (? = 'all' OR status = 'open') ORDER BY created_at DESC, id DESC LIMIT 200`,
    status,
  ).map((r) => ({ ...r, suggestions: JSON.parse(r.suggestions) as Suggestion[] }));
}

/**
 * A person decides which lease an exception belongs to. The payment is recorded exactly once (by
 * its receipt), and the exception is closed with who decided and when.
 */
export function resolveException(
  ctx: Ctx,
  id: number,
  leaseId: number,
): { paymentId: number; alreadyRecorded: boolean } {
  return tx(ctx.db, () => {
    const ex = get<{
      id: number;
      kind: string;
      status: string;
      source_ref: string;
      mpesa_receipt: string | null;
      amount_kes: number;
      paid_at: number;
      phone_masked: string | null;
    }>(
      ctx.db,
      'SELECT id, kind, status, source_ref, mpesa_receipt, amount_kes, paid_at, phone_masked FROM exceptions WHERE id = ?',
      id,
    );
    if (!ex) throw notFound('That exception does not exist.');
    if (ex.status !== 'open')
      throw conflict('That exception has already been dealt with.', 'already_resolved');
    const lease = get<{ unit_code: string; tenant: string }>(
      ctx.db,
      `SELECT u.code AS unit_code, t.name AS tenant FROM leases l JOIN units u ON u.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id WHERE l.id = ?`,
      leaseId,
    );
    if (!lease) throw unprocessable('Choose a lease to apply this payment to.', 'leaseId');
    const gateway = ex.kind === 'gateway_review';
    const r = recordPayment(ctx, {
      leaseId,
      amount: ex.amount_kes,
      method: gateway ? 'mpesa_prompt' : 'mpesa_statement',
      sourceRef: gateway ? ex.source_ref.replace(/^gwx:/, 'gw:') : ex.source_ref,
      mpesaReceipt: ex.mpesa_receipt,
      payerMasked: ex.phone_masked,
      receivedAt: ex.paid_at,
      note: 'Applied by a person from the exceptions queue',
    });
    run(
      ctx.db,
      `UPDATE exceptions SET status = 'resolved', resolution = ?, payment_id = ?, resolved_by = ?, resolved_at = ? WHERE id = ?`,
      `Applied to ${lease.unit_code} (${lease.tenant})`,
      r.payment.id,
      ctx.actor.id,
      ctx.now(),
      id,
    );
    audit(ctx, 'exception.resolve', 'exception', id, {
      leaseId,
      paymentId: r.payment.id,
      alreadyRecorded: r.alreadyRecorded,
    });
    return { paymentId: r.payment.id, alreadyRecorded: r.alreadyRecorded };
  });
}

/** Close an exception without recording money (the person says why, for example "refunded to the sender"). */
export function dismissException(ctx: Ctx, id: number, reason: string): void {
  tx(ctx.db, () => {
    const ex = get<{ status: string }>(ctx.db, 'SELECT status FROM exceptions WHERE id = ?', id);
    if (!ex) throw notFound('That exception does not exist.');
    if (ex.status !== 'open')
      throw conflict('That exception has already been dealt with.', 'already_resolved');
    run(
      ctx.db,
      `UPDATE exceptions SET status = 'dismissed', resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?`,
      reason,
      ctx.actor.id,
      ctx.now(),
      id,
    );
    audit(ctx, 'exception.dismiss', 'exception', id, { reason });
  });
}
