import { isKes } from './money.ts';
import { parseCsv } from './csv.ts';
import { startOfNairobiDay, isDate } from './time.ts';

/**
 * Reads a paybill or till statement exported as CSV. Columns are found by header name, so column
 * order does not matter. The sample format is documented in docs/STATEMENT-FORMAT.md and is
 * modelled on the general shape of such exports; it has not been checked against a real one.
 */
export interface StatementLine {
  row: number;
  receipt: string;
  paidAt: number;
  amount: number;
  account: string;
  /** Normalised 2547XXXXXXXX when the statement carries a full number, else null. */
  phone: string | null;
  name: string;
}

export interface StatementProblem {
  row: number;
  message: string;
}

export interface ParsedStatement {
  lines: StatementLine[];
  /** Rows that were read but are not money in: withdrawals, failed or reversed transactions. */
  skipped: StatementProblem[];
  /** Rows that could not be read. Nothing is guessed. */
  errors: StatementProblem[];
}

const ALIASES = {
  receipt: [
    'receipt no',
    'receipt no.',
    'receipt number',
    'receipt',
    'code',
    'transaction code',
    'transaction id',
  ],
  time: ['completion time', 'time', 'date', 'received at', 'transaction date'],
  amount: ['paid in', 'amount', 'credit'],
  withdrawn: ['withdrawn', 'paid out', 'debit'],
  account: [
    'a/c no',
    'a/c no.',
    'account',
    'account no',
    'account number',
    'bill ref number',
    'billrefnumber',
    'ref',
    'reference',
  ],
  phone: ['phone', 'msisdn', 'sender phone', 'other party info', 'other party'],
  name: ['name', 'sender', 'sender name', 'details'],
  status: ['transaction status', 'status'],
} as const;

type Field = keyof typeof ALIASES;

const norm = (h: string) => h.trim().toLowerCase().replace(/\s+/g, ' ');

export function mapHeaders(header: string[]): Partial<Record<Field, number>> {
  const out: Partial<Record<Field, number>> = {};
  const cleaned = header.map(norm);
  for (const field of Object.keys(ALIASES) as Field[]) {
    const idx = cleaned.findIndex((h) => (ALIASES[field] as readonly string[]).includes(h));
    if (idx >= 0) out[field] = idx;
  }
  return out;
}

/** Times without a zone are Nairobi time. Accepts `2026-11-28 14:05[:09]`, `28-11-2026 14:05:09` and ISO with a zone. */
export function parseStatementTime(raw: string): number | null {
  const s = raw.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  const dmy = /^(\d{2})-(\d{2})-(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  let parts: { date: string; h: number; mi: number; se: number } | null = null;
  if (iso)
    parts = {
      date: iso[1] as string,
      h: Number(iso[2]),
      mi: Number(iso[3]),
      se: Number(iso[4] ?? 0),
    };
  else if (dmy)
    parts = {
      date: `${dmy[3]}-${dmy[2]}-${dmy[1]}`,
      h: Number(dmy[4]),
      mi: Number(dmy[5]),
      se: Number(dmy[6] ?? 0),
    };
  if (parts) {
    if (!isDate(parts.date) || parts.h > 23 || parts.mi > 59 || parts.se > 59) return null;
    return startOfNairobiDay(parts.date) + ((parts.h * 60 + parts.mi) * 60 + parts.se) * 1000;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function parseAmount(raw: string): number | 'cents' | null {
  const s = raw.trim().replace(/,/g, '');
  if (!/^\d{1,9}(\.\d+)?$/.test(s)) return null;
  const [whole, frac] = s.split('.');
  if (frac !== undefined && /[1-9]/.test(frac)) return 'cents';
  const n = Number(whole);
  return isKes(n) ? n : null;
}

/**
 * A phone number inside free text (a "Details" cell often reads `Pay Bill from 254712000111 - JANE W`) is
 * masked before the text is kept anywhere, so a full number never reaches the database or the screen.
 */
export function redactPhones(text: string): string {
  return text.replace(
    /(?:\+?254|\b0)[\s-]?([71]\d{2})[\s-]?(\d{2})\d?[\s-]?(\d{3})\b/g,
    (_m, a: string, _b: string, c: string) => `254${a.slice(0, 1)}****${c}`,
  );
}

/** First Kenyan mobile number found in a cell such as `254712000111 - JANE W`. Masked numbers give null. */
function phoneIn(raw: string): string | null {
  const m = /(?:\+?254|0)([71]\d{8})\b/.exec(raw.replace(/[\s-]/g, ''));
  return m ? `254${m[1]}` : null;
}

export function parseStatement(csv: string): ParsedStatement {
  const rows = parseCsv(csv);
  const result: ParsedStatement = { lines: [], skipped: [], errors: [] };
  const header = rows[0];
  if (!header) {
    result.errors.push({ row: 1, message: 'The file is empty.' });
    return result;
  }
  const col = mapHeaders(header);
  if (col.receipt === undefined || col.time === undefined || col.amount === undefined) {
    result.errors.push({
      row: 1,
      message:
        'The first row must name these columns: Receipt No, Completion Time and Paid In. See the sample file.',
    });
    return result;
  }
  const cell = (r: string[], f: Field): string =>
    col[f] === undefined ? '' : (r[col[f] as number] ?? '').trim();
  const seen = new Set<string>();
  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i] as string[];
    const rowNo = i + 1;
    const status = cell(r, 'status');
    if (status && !/^completed$/i.test(status)) {
      result.skipped.push({ row: rowNo, message: `Status is "${status}", not Completed.` });
      continue;
    }
    const paidIn = cell(r, 'amount');
    if (paidIn === '' || /^0+(\.0+)?$/.test(paidIn)) {
      result.skipped.push({ row: rowNo, message: 'No money was received on this row.' });
      continue;
    }
    const receipt = cell(r, 'receipt').toUpperCase();
    if (!/^[A-Z0-9]{8,12}$/.test(receipt)) {
      result.errors.push({
        row: rowNo,
        message: 'The receipt number should be 8 to 12 letters and digits.',
      });
      continue;
    }
    const amount = parseAmount(paidIn);
    if (amount === 'cents') {
      result.errors.push({
        row: rowNo,
        message: 'The amount has cents. Kodi records whole shillings only.',
      });
      continue;
    }
    if (amount === null) {
      result.errors.push({ row: rowNo, message: `"${paidIn}" is not an amount in shillings.` });
      continue;
    }
    const paidAt = parseStatementTime(cell(r, 'time'));
    if (paidAt === null) {
      result.errors.push({
        row: rowNo,
        message: `"${cell(r, 'time')}" is not a date and time. Use 2026-11-28 14:05.`,
      });
      continue;
    }
    if (seen.has(receipt)) {
      result.skipped.push({
        row: rowNo,
        message: `Receipt ${receipt} appears earlier in this file.`,
      });
      continue;
    }
    seen.add(receipt);
    const other = cell(r, 'phone');
    result.lines.push({
      row: rowNo,
      receipt,
      paidAt,
      amount,
      account: cell(r, 'account'),
      phone: phoneIn(other),
      name: redactPhones(cell(r, 'name')).slice(0, 60),
    });
  }
  return result;
}
