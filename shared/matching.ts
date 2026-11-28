/**
 * Matching a statement line to a unit. The rule that matters: only an exact unit code is applied
 * without a person. Anything fuzzy (a typo, a phone number only, a payment after the lease ended) is
 * a suggestion that a person has to accept. Pure functions; the database layer supplies the index.
 */
export interface UnitIndexEntry {
  unitId: number;
  code: string;
  /** The lease covering the payment date, if any. */
  leaseId: number | null;
  /** The most recent lease that ended before the payment date, if there is no current one. */
  endedLeaseId: number | null;
  /** Keyed hash of the phone number of the tenant on that lease. */
  phoneHash: string | null;
}

export interface Suggestion {
  unitId: number;
  leaseId: number;
  code: string;
  reasons: ('phone' | 'close_code' | 'lease_ended')[];
}

export type MatchResult =
  | { kind: 'matched'; unitId: number; leaseId: number }
  | {
      kind: 'exception';
      reason: 'no_account' | 'unknown_account' | 'after_lease_end';
      suggestions: Suggestion[];
    };

/** "a-101", " A 101 ", "a_101." all read as A101. This is normalisation, not guessing. */
export const normaliseAccount = (raw: string): string =>
  raw.toUpperCase().replace(/[\s\-_.#/]/g, '');

/** True when `a` and `b` differ by at most one insertion, deletion, substitution or swap of neighbours. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diffs: number[] = [];
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diffs.push(i);
    if (diffs.length === 1) return true;
    if (diffs.length === 2) {
      const [i, j] = diffs as [number, number];
      return j === i + 1 && a[i] === b[j] && a[j] === b[i];
    }
    return false;
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && long[i] === short[i]) i += 1;
  return long.slice(i + 1) === short.slice(i);
}

export function matchLine(
  line: { account: string; phoneHash: string | null },
  index: readonly UnitIndexEntry[],
): MatchResult {
  const account = normaliseAccount(line.account);
  const leaseOf = (u: UnitIndexEntry) => u.leaseId ?? u.endedLeaseId;
  const byUnit = new Map<number, Suggestion>();
  const suggest = (u: UnitIndexEntry, reason: Suggestion['reasons'][number]) => {
    const leaseId = leaseOf(u);
    if (leaseId === null) return;
    const s = byUnit.get(u.unitId) ?? { unitId: u.unitId, leaseId, code: u.code, reasons: [] };
    if (!s.reasons.includes(reason)) s.reasons.push(reason);
    byUnit.set(u.unitId, s);
  };

  if (account !== '') {
    const exact = index.find((u) => u.code === account);
    if (exact && exact.leaseId !== null)
      return { kind: 'matched', unitId: exact.unitId, leaseId: exact.leaseId };
    if (exact && exact.endedLeaseId !== null) {
      suggest(exact, 'lease_ended');
      return { kind: 'exception', reason: 'after_lease_end', suggestions: rank(byUnit) };
    }
    for (const u of index) if (withinOneEdit(account, u.code)) suggest(u, 'close_code');
  }
  if (line.phoneHash)
    for (const u of index) if (u.phoneHash === line.phoneHash) suggest(u, 'phone');
  return {
    kind: 'exception',
    reason: account === '' ? 'no_account' : 'unknown_account',
    suggestions: rank(byUnit),
  };
}

const score = (s: Suggestion) =>
  (s.reasons.includes('phone') ? 2 : 0) +
  (s.reasons.includes('close_code') ? 2 : 0) +
  (s.reasons.includes('lease_ended') ? 1 : 0);

function rank(map: Map<number, Suggestion>): Suggestion[] {
  return [...map.values()]
    .sort((a, b) => score(b) - score(a) || a.code.localeCompare(b.code))
    .slice(0, 5);
}
