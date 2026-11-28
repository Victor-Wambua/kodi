import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  allocateOldestFirst,
  settle,
  type AvailablePayment,
  type OpenCharge,
} from '../shared/allocation.ts';
import { addDays } from '../shared/time.ts';

const chargeArb = fc
  .array(
    fc.record({
      offset: fc.integer({ min: 0, max: 400 }),
      outstanding: fc.integer({ min: 1, max: 200_000 }),
    }),
    { maxLength: 12 },
  )
  .map((rows): OpenCharge[] =>
    rows.map((r, i) => ({
      id: i + 1,
      dueDate: addDays('2026-01-01', r.offset),
      outstanding: r.outstanding,
    })),
  );

const paymentArb = fc
  .array(
    fc.record({
      at: fc.integer({ min: 0, max: 1e9 }),
      available: fc.integer({ min: 1, max: 300_000 }),
    }),
    { maxLength: 8 },
  )
  .map((rows): AvailablePayment[] =>
    rows.map((r, i) => ({ id: i + 1, receivedAt: r.at, available: r.available })),
  );

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('allocation invariants (property tests)', () => {
  it('allocates exactly the smaller of money and debt; nothing is lost or invented', () => {
    fc.assert(
      fc.property(chargeArb, paymentArb, (charges, payments) => {
        const r = settle(charges, payments);
        const owed = sum(charges.map((c) => c.outstanding));
        const money = sum(payments.map((p) => p.available));
        const applied = sum(r.allocations.map((a) => a.amount));
        assert.equal(applied, Math.min(owed, money));
        assert.equal(r.owedLeft, owed - applied);
        assert.equal(r.creditLeft, money - applied);
      }),
    );
  });

  it('never over-allocates a charge or a payment, and every line is a positive integer', () => {
    fc.assert(
      fc.property(chargeArb, paymentArb, (charges, payments) => {
        const r = settle(charges, payments);
        for (const a of r.allocations) {
          assert.ok(Number.isInteger(a.amount) && a.amount > 0);
        }
        for (const c of charges) {
          const got = sum(r.allocations.filter((a) => a.chargeId === c.id).map((a) => a.amount));
          assert.ok(got <= c.outstanding);
        }
        for (const p of payments) {
          const used = sum(r.allocations.filter((a) => a.paymentId === p.id).map((a) => a.amount));
          assert.ok(used <= p.available);
        }
      }),
    );
  });

  it('credit and debt never coexist after settling', () => {
    fc.assert(
      fc.property(chargeArb, paymentArb, (charges, payments) => {
        const r = settle(charges, payments);
        assert.ok(r.creditLeft === 0 || r.owedLeft === 0);
      }),
    );
  });

  it('settles oldest first: a later charge gets money only after every earlier one is full', () => {
    fc.assert(
      fc.property(chargeArb, paymentArb, (charges, payments) => {
        const r = settle(charges, payments);
        const ordered = [...charges].sort((a, b) =>
          a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.id - b.id,
        );
        let gap = false;
        for (const c of ordered) {
          const got = sum(r.allocations.filter((a) => a.chargeId === c.id).map((a) => a.amount));
          if (gap) assert.equal(got, 0, 'money reached a charge behind an unpaid older one');
          if (got < c.outstanding) gap = true;
        }
      }),
    );
  });

  it('is deterministic and independent of the order the rows arrive in', () => {
    fc.assert(
      fc.property(chargeArb, paymentArb, (charges, payments) => {
        const a = settle(charges, payments);
        const b = settle([...charges].reverse(), [...payments].reverse());
        const key = (x: typeof a) =>
          JSON.stringify(
            [...x.allocations].sort((p, q) => p.chargeId - q.chargeId || p.paymentId - q.paymentId),
          );
        assert.equal(key(a), key(b));
      }),
    );
  });

  it('does not modify its inputs', () => {
    const charges: OpenCharge[] = [
      { id: 2, dueDate: '2026-02-05', outstanding: 5000 },
      { id: 1, dueDate: '2026-01-05', outstanding: 5000 },
    ];
    const copy = structuredClone(charges);
    settle(charges, [{ id: 1, receivedAt: 1, available: 6000 }]);
    assert.deepEqual(charges, copy);
  });
});

describe('allocation examples', () => {
  const charges: OpenCharge[] = [
    { id: 11, dueDate: '2026-11-05', outstanding: 15_000 },
    { id: 10, dueDate: '2026-10-05', outstanding: 15_000 },
  ];

  it('a partial payment of KES 8,000 goes to the oldest charge only', () => {
    const r = allocateOldestFirst(charges, 8_000);
    assert.deepEqual(r.allocations, [{ paymentId: 0, chargeId: 10, amount: 8_000 }]);
    assert.equal(r.remainder, 0);
  });

  it('a payment that clears the oldest charge spills into the next', () => {
    const r = allocateOldestFirst(charges, 20_000);
    assert.deepEqual(
      r.allocations.map((a) => [a.chargeId, a.amount]),
      [
        [10, 15_000],
        [11, 5_000],
      ],
    );
  });

  it('an overpayment leaves the extra as credit', () => {
    const r = allocateOldestFirst(charges, 31_000);
    assert.equal(r.remainder, 1_000);
  });

  it('ties on due date go to the earlier charge id', () => {
    const r = allocateOldestFirst(
      [
        { id: 2, dueDate: '2026-11-05', outstanding: 100 },
        { id: 1, dueDate: '2026-11-05', outstanding: 100 },
      ],
      100,
    );
    assert.deepEqual(
      r.allocations.map((a) => a.chargeId),
      [1],
    );
  });

  it('draws from the oldest payment first', () => {
    const r = settle(
      [{ id: 1, dueDate: '2026-11-05', outstanding: 150 }],
      [
        { id: 2, receivedAt: 200, available: 100 },
        { id: 1, receivedAt: 100, available: 100 },
      ],
    );
    assert.deepEqual(
      r.allocations.map((a) => [a.paymentId, a.amount]),
      [
        [1, 100],
        [2, 50],
      ],
    );
    assert.equal(r.creditLeft, 50);
  });

  it('ignores zero balances and no payments', () => {
    assert.deepEqual(
      settle([{ id: 1, dueDate: '2026-01-01', outstanding: 0 }], []).allocations,
      [],
    );
    assert.equal(settle([{ id: 1, dueDate: '2026-01-01', outstanding: 90 }], []).owedLeft, 90);
  });
});
