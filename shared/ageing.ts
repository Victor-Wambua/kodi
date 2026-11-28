import { daysBetween } from './time.ts';

export const BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
export type Bucket = (typeof BUCKETS)[number];

export const BUCKET_LABEL: Record<Bucket, string> = {
  current: 'Not yet due',
  d1_30: '1 to 30 days',
  d31_60: '31 to 60 days',
  d61_90: '61 to 90 days',
  d90_plus: 'Over 90 days',
};

/** Days past the due date; zero or negative means not yet due. */
export const daysPastDue = (dueDate: string, today: string): number => daysBetween(dueDate, today);

export function bucketOf(days: number): Bucket {
  if (days <= 0) return 'current';
  if (days <= 30) return 'd1_30';
  if (days <= 60) return 'd31_60';
  if (days <= 90) return 'd61_90';
  return 'd90_plus';
}

export type Ageing = Record<Bucket, number> & { total: number };

export const emptyAgeing = (): Ageing => ({
  current: 0,
  d1_30: 0,
  d31_60: 0,
  d61_90: 0,
  d90_plus: 0,
  total: 0,
});

export interface AgeableCharge {
  dueDate: string;
  outstanding: number;
}

/** Sum what is owed into buckets as at `today`. The buckets always add up to `total`. */
export function age(charges: readonly AgeableCharge[], today: string): Ageing {
  const out = emptyAgeing();
  for (const c of charges) {
    if (c.outstanding <= 0) continue;
    out[bucketOf(daysPastDue(c.dueDate, today))] += c.outstanding;
    out.total += c.outstanding;
  }
  return out;
}

export function addAgeing(a: Ageing, b: Ageing): Ageing {
  const out = emptyAgeing();
  for (const k of BUCKETS) out[k] = a[k] + b[k];
  out.total = a.total + b.total;
  return out;
}

/** What is past its due date (everything except `current`). */
export const overdue = (a: Ageing): number => a.total - a.current;
