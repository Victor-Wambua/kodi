import { roundDiv } from './money.ts';
import { daysBetween, daysInMonth, firstOfPeriod, lastOfPeriod } from './time.ts';

export interface Billable {
  /** Days of the period the lease covers (0 when it does not overlap). */
  days: number;
  daysInMonth: number;
  /** First and last covered date, or null when none. */
  from: string | null;
  to: string | null;
}

/** The part of a period a lease covers: from its start date to its end date (null = open ended). */
export function billableDays(
  period: string,
  leaseStart: string,
  leaseEnd: string | null,
): Billable {
  const dim = daysInMonth(period);
  const first = firstOfPeriod(period);
  const last = lastOfPeriod(period);
  const from = leaseStart > first ? leaseStart : first;
  const to = leaseEnd !== null && leaseEnd < last ? leaseEnd : last;
  if (from > to) return { days: 0, daysInMonth: dim, from: null, to: null };
  return { days: daysBetween(from, to) + 1, daysInMonth: dim, from, to };
}

/** `amount` for a covered fraction of the month. A full month is exactly `amount`. */
export function prorate(amount: number, days: number, dim: number): number {
  if (days <= 0) return 0;
  if (days >= dim) return amount;
  return roundDiv(amount * days, dim);
}

/** Due date for a period's invoice: the due day, but never before the lease actually starts. */
export function invoiceDueDate(period: string, dueDay: number, leaseStart: string): string {
  const due = `${period}-${String(dueDay).padStart(2, '0')}`;
  return leaseStart > due ? leaseStart : due;
}
