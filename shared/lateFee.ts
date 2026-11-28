import { roundDiv } from './money.ts';
import { daysBetween } from './time.ts';

export type LateFeeMode = 'none' | 'flat' | 'percent';

export interface LateFeePolicy {
  mode: LateFeeMode;
  /** KES, used when mode is flat. */
  flatKes: number;
  /** Basis points of the overdue amount (500 = 5%), used when mode is percent. */
  percentBp: number;
  /** Largest fee for one overdue charge in KES; 0 means no cap. */
  capKes: number;
}

export const NO_LATE_FEE: LateFeePolicy = { mode: 'none', flatKes: 0, percentBp: 0, capKes: 0 };

/** Fee for one overdue amount. Whole shillings, never more than the cap, never negative. */
export function lateFeeFor(policy: LateFeePolicy, outstanding: number): number {
  if (outstanding <= 0 || policy.mode === 'none') return 0;
  const raw =
    policy.mode === 'flat' ? policy.flatKes : roundDiv(outstanding * policy.percentBp, 10_000);
  const capped = policy.capKes > 0 ? Math.min(raw, policy.capKes) : raw;
  return Math.max(0, capped);
}

/**
 * A charge attracts a fee only when it is still owed, is not itself a fee, and is more than the
 * lease's grace days past its due date on the day of the run.
 */
export function isLateFeeEligible(
  c: { dueDate: string; outstanding: number; kind: string },
  graceDays: number,
  runDate: string,
): boolean {
  if (c.kind === 'late_fee' || c.outstanding <= 0) return false;
  return daysBetween(c.dueDate, runDate) > graceDays;
}
