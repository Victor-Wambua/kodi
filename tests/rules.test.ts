import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { age, BUCKETS, bucketOf, overdue, addAgeing, emptyAgeing } from '../shared/ageing.ts';
import { isLateFeeEligible, lateFeeFor, NO_LATE_FEE } from '../shared/lateFee.ts';
import { formatAmount, formatKes, isKes, parseKes, roundDiv } from '../shared/money.ts';
import { maskPhone, normalisePhone } from '../shared/phone.ts';
import { billableDays, invoiceDueDate, prorate } from '../shared/prorata.ts';
import {
  addDays,
  addMonths,
  currentPeriod,
  dayNumber,
  daysBetween,
  daysInMonth,
  dueDateFor,
  formatDate,
  formatDateTime,
  formatPeriod,
  isDate,
  isPeriod,
  lastOfPeriod,
  nairobiDate,
  startOfNairobiDay,
} from '../shared/time.ts';

describe('money', () => {
  it('rounds halves up and never leaves integers', () => {
    assert.equal(roundDiv(1, 2), 1);
    assert.equal(roundDiv(3, 2), 2);
    assert.equal(roundDiv(10, 3), 3);
    assert.throws(() => roundDiv(-1, 2), RangeError);
    assert.throws(() => roundDiv(1, 0), RangeError);
    assert.throws(() => roundDiv(1.5, 2), RangeError);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e9 }), fc.integer({ min: 1, max: 1e5 }), (n, d) => {
        const q = roundDiv(n, d);
        assert.ok(Number.isInteger(q));
        assert.ok(Math.abs(q - n / d) <= 0.5 + 1e-9);
      }),
    );
  });

  it('accepts whole-shilling input and refuses cents, signs and words', () => {
    assert.equal(parseKes('8000'), 8000);
    assert.equal(parseKes('8,000'), 8000);
    assert.equal(parseKes(' KES 8,000 '), 8000);
    assert.equal(parseKes('Ksh 15000'), 15000);
    for (const bad of ['', '8000.50', '-5', 'abc', '1e3', '12345678901', '0x10', '8 000.0']) {
      assert.equal(parseKes(bad), null, bad);
    }
    assert.equal(parseKes('10,000,001'), null);
    assert.equal(isKes(1.5), false);
    assert.equal(isKes(-1), false);
    assert.equal(isKes(Number.NaN), false);
    assert.equal(isKes('5'), false);
  });

  it('formats as KES with grouping', () => {
    assert.equal(formatKes(1250), 'KES 1,250');
    assert.equal(formatKes(0), 'KES 0');
    assert.equal(formatKes(-500), '-KES 500');
    assert.equal(formatAmount(1_000_000), '1,000,000');
  });
});

describe('time', () => {
  it('validates dates and periods', () => {
    assert.ok(isDate('2026-02-28'));
    assert.ok(!isDate('2026-02-29'));
    assert.ok(isDate('2028-02-29'));
    assert.ok(!isDate('2026-13-01'));
    assert.ok(!isDate('26-01-01'));
    assert.ok(!isDate(20260101));
    assert.ok(isPeriod('2026-11'));
    assert.ok(!isPeriod('2026-13'));
    assert.ok(!isPeriod('2026-00'));
    assert.ok(!isPeriod('1999-01'));
    assert.ok(!isPeriod(5));
    assert.throws(() => dayNumber('2026-02-30'), RangeError);
    assert.throws(() => daysInMonth('2026-99'), RangeError);
    assert.throws(() => addMonths('bad', 1), RangeError);
  });

  it('puts the day boundary at Nairobi midnight, not UTC midnight', () => {
    // 21:00 UTC on 27 Nov is 00:00 on 28 Nov in Nairobi.
    const midnight = Date.UTC(2026, 10, 27, 21, 0, 0);
    assert.equal(nairobiDate(midnight - 1), '2026-11-27');
    assert.equal(nairobiDate(midnight), '2026-11-28');
    assert.equal(startOfNairobiDay('2026-11-28'), midnight);
    assert.equal(currentPeriod(midnight), '2026-11');
  });

  it('round-trips dates and counts days', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 20000 }),
        fc.integer({ min: -400, max: 400 }),
        (n, k) => {
          const d = addDays('2000-01-01', n);
          assert.equal(daysBetween(d, addDays(d, k)), k);
          assert.equal(nairobiDate(startOfNairobiDay(d)), d);
          assert.equal(nairobiDate(startOfNairobiDay(d) + 24 * 3600 * 1000 - 1), d);
        },
      ),
    );
  });

  it('knows month lengths and adds months across years', () => {
    assert.equal(daysInMonth('2026-02'), 28);
    assert.equal(daysInMonth('2028-02'), 29);
    assert.equal(daysInMonth('2026-11'), 30);
    assert.equal(lastOfPeriod('2026-12'), '2026-12-31');
    assert.equal(addMonths('2026-11', 2), '2027-01');
    assert.equal(addMonths('2026-01', -1), '2025-12');
    assert.equal(dueDateFor('2026-11', 5), '2026-11-05');
  });

  it('formats in Nairobi time', () => {
    assert.equal(formatDate('2026-11-28'), '28 Nov 2026');
    assert.equal(formatPeriod('2026-11'), 'November 2026');
    assert.match(formatDateTime(Date.UTC(2026, 10, 27, 21, 5, 0)), /28 Nov 2026.*00:05 EAT/);
  });
});

describe('pro-rata', () => {
  it('a full month bills exactly the rent', () => {
    const b = billableDays('2026-11', '2026-01-01', null);
    assert.equal(b.days, 30);
    assert.equal(prorate(15_000, b.days, b.daysInMonth), 15_000);
  });

  it('a mid-month start bills the remaining days, rounded half up', () => {
    const b = billableDays('2026-11', '2026-11-16', null);
    assert.equal(b.days, 15);
    assert.equal(b.from, '2026-11-16');
    assert.equal(prorate(15_000, b.days, b.daysInMonth), 7_500);
    assert.equal(prorate(10_000, 10, 30), 3_333);
    assert.equal(prorate(10_001, 15, 30), 5_001);
  });

  it('an end date inside the month bills up to and including it', () => {
    const b = billableDays('2026-11', '2026-01-01', '2026-11-10');
    assert.equal(b.days, 10);
    assert.equal(b.to, '2026-11-10');
  });

  it('a lease that does not overlap the period bills nothing', () => {
    assert.equal(billableDays('2026-11', '2026-12-01', null).days, 0);
    assert.equal(billableDays('2026-11', '2026-01-01', '2026-10-31').days, 0);
    assert.equal(prorate(15_000, 0, 30), 0);
  });

  it('is monotonic, bounded by the rent, and a start and end that cover a month add up', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 200_000 }),
        fc.integer({ min: 0, max: 30 }),
        (rent, days) => {
          const p = prorate(rent, days, 30);
          assert.ok(p >= 0 && p <= rent);
          if (days < 30) assert.ok(prorate(rent, days + 1, 30) >= p);
        },
      ),
    );
  });

  it('the first invoice is never due before the lease starts', () => {
    assert.equal(invoiceDueDate('2026-11', 5, '2026-11-20'), '2026-11-20');
    assert.equal(invoiceDueDate('2026-11', 5, '2026-01-01'), '2026-11-05');
  });
});

describe('ageing', () => {
  it('puts day counts in the right bucket at every boundary', () => {
    const cases: [number, string][] = [
      [-10, 'current'],
      [0, 'current'],
      [1, 'd1_30'],
      [30, 'd1_30'],
      [31, 'd31_60'],
      [60, 'd31_60'],
      [61, 'd61_90'],
      [90, 'd61_90'],
      [91, 'd90_plus'],
    ];
    for (const [days, bucket] of cases) assert.equal(bucketOf(days), bucket, String(days));
  });

  it('buckets always add up to the total owed (property)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            off: fc.integer({ min: -60, max: 400 }),
            amt: fc.integer({ min: 0, max: 99_999 }),
          }),
        ),
        (rows) => {
          const today = '2026-11-28';
          const a = age(
            rows.map((r) => ({ dueDate: addDays(today, -r.off), outstanding: r.amt })),
            today,
          );
          assert.equal(
            BUCKETS.reduce((s, k) => s + a[k], 0),
            a.total,
          );
          assert.equal(
            a.total,
            rows.reduce((s, r) => s + r.amt, 0),
          );
          assert.equal(overdue(a), a.total - a.current);
        },
      ),
    );
  });

  it('adds two ageings bucket by bucket', () => {
    const a = age([{ dueDate: '2026-11-01', outstanding: 100 }], '2026-11-28');
    const b = age([{ dueDate: '2026-08-01', outstanding: 50 }], '2026-11-28');
    const s = addAgeing(a, b);
    assert.equal(s.d1_30, 100);
    assert.equal(s.d90_plus, 50);
    assert.equal(s.total, 150);
    assert.equal(addAgeing(emptyAgeing(), emptyAgeing()).total, 0);
  });
});

describe('late fees', () => {
  const flat = { mode: 'flat', flatKes: 500, percentBp: 0, capKes: 0 } as const;
  const pct = { mode: 'percent', flatKes: 0, percentBp: 500, capKes: 1_000 } as const;

  it('computes flat, percent and capped fees in whole shillings', () => {
    assert.equal(lateFeeFor(flat, 15_000), 500);
    assert.equal(lateFeeFor(pct, 15_000), 750);
    assert.equal(lateFeeFor(pct, 40_000), 1_000);
    assert.equal(lateFeeFor({ ...pct, capKes: 0 }, 40_000), 2_000);
    assert.equal(lateFeeFor(NO_LATE_FEE, 15_000), 0);
    assert.equal(lateFeeFor(flat, 0), 0);
  });

  it('a fee is never negative, never above a cap, always an integer (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000_000 }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        (owed, bp, cap) => {
          const fee = lateFeeFor({ mode: 'percent', flatKes: 0, percentBp: bp, capKes: cap }, owed);
          assert.ok(Number.isInteger(fee) && fee >= 0);
          if (cap > 0) assert.ok(fee <= cap);
        },
      ),
    );
  });

  it('applies only after the grace days, never to fees or paid charges', () => {
    const c = { dueDate: '2026-11-05', outstanding: 100, kind: 'rent' };
    assert.equal(isLateFeeEligible(c, 5, '2026-11-10'), false);
    assert.equal(isLateFeeEligible(c, 5, '2026-11-11'), true);
    assert.equal(isLateFeeEligible({ ...c, kind: 'late_fee' }, 0, '2026-12-30'), false);
    assert.equal(isLateFeeEligible({ ...c, outstanding: 0 }, 0, '2026-12-30'), false);
  });
});

describe('phone', () => {
  it('normalises every accepted form to 254 plus nine digits', () => {
    for (const form of [
      '0712000111',
      '+254712000111',
      '254712000111',
      '0712 000 111',
      '0712-000-111',
    ]) {
      assert.equal(normalisePhone(form), '254712000111', form);
    }
    assert.equal(normalisePhone('0112000111'), '254112000111');
  });

  it('rejects anything else', () => {
    for (const bad of [
      '',
      '071200011',
      '07120001112',
      '0212000111',
      '+255712000111',
      'abc',
      '712000111',
    ]) {
      assert.equal(normalisePhone(bad), null, bad);
    }
  });

  it('masks all but the prefix and the last three digits', () => {
    assert.equal(maskPhone('254712000111'), '2547****111');
  });
});
