import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { CsvError, parseCsv } from '../shared/csv.ts';
import {
  matchLine,
  normaliseAccount,
  withinOneEdit,
  type UnitIndexEntry,
} from '../shared/matching.ts';
import {
  mapHeaders,
  parseStatement,
  parseStatementTime,
  redactPhones,
} from '../shared/statement.ts';

describe('csv', () => {
  it('reads quotes, doubled quotes, CRLF and a BOM', () => {
    const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\n3,4');
    assert.deepEqual(rows, [
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['3', '4'],
    ]);
  });
  it('refuses an unclosed quote and oversized input', () => {
    assert.throws(() => parseCsv('a,"b'), CsvError);
    assert.throws(() => parseCsv('x'.repeat(1_000_001)), CsvError);
    assert.throws(() => parseCsv('a\n'.repeat(5_002)), CsvError);
  });
  it('never throws something other than CsvError on arbitrary text (property)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (s) => {
        try {
          parseCsv(s);
        } catch (e) {
          assert.ok(e instanceof CsvError);
        }
      }),
    );
  });
});

describe('statement parsing', () => {
  const header =
    'Receipt No,Completion Time,Details,Transaction Status,Paid In,Withdrawn,A/C No,Phone';

  it('finds columns by name, in any order', () => {
    const m = mapHeaders(['Paid In', 'Receipt No.', 'Completion Time', 'BillRefNumber']);
    assert.deepEqual(m, { amount: 0, receipt: 1, time: 2, account: 3 });
  });

  it('reads Nairobi times in both layouts and with a zone', () => {
    const expected = Date.UTC(2026, 10, 28, 11, 5, 9);
    assert.equal(parseStatementTime('2026-11-28 14:05:09'), expected);
    assert.equal(parseStatementTime('28-11-2026 14:05:09'), expected);
    assert.equal(parseStatementTime('2026-11-28T11:05:09Z'), expected);
    assert.equal(parseStatementTime('2026-11-28 14:05'), expected - 9000);
    for (const bad of ['', 'yesterday', '2026-02-30 10:00', '2026-11-28 25:00', '2026-11-28']) {
      assert.equal(parseStatementTime(bad), null, bad);
    }
  });

  it('reads good rows and explains every row it does not use', () => {
    const csv = [
      header,
      'SKA1B2C3D4,2026-11-28 09:10:00,Pay Bill from 254712000111 - JANE T,Completed,"8,000",,A101,254712000111',
      'SKA1B2C3D5,2026-11-28 09:11:00,Pay Bill,Failed,500,,A102,',
      'SKA1B2C3D6,2026-11-28 09:12:00,Payment to supplier,Completed,,1200,,',
      'SKA1B2C3D7,2026-11-28 09:13:00,Pay Bill,Completed,500.50,,A102,',
      'bad,2026-11-28 09:14:00,Pay Bill,Completed,500,,A102,',
      'SKA1B2C3D8,not a time,Pay Bill,Completed,500,,A102,',
      'SKA1B2C3D9,2026-11-28 09:16:00,Pay Bill,Completed,abc,,A102,',
      'SKA1B2C3D4,2026-11-28 09:17:00,Pay Bill,Completed,50,,A102,',
    ].join('\n');
    const r = parseStatement(csv);
    assert.equal(r.lines.length, 1);
    assert.deepEqual(
      {
        receipt: r.lines[0]?.receipt,
        amount: r.lines[0]?.amount,
        account: r.lines[0]?.account,
        phone: r.lines[0]?.phone,
      },
      { receipt: 'SKA1B2C3D4', amount: 8000, account: 'A101', phone: '254712000111' },
    );
    assert.equal(r.skipped.length, 3);
    assert.equal(r.errors.length, 4);
    assert.match(r.errors.map((e) => e.message).join('|'), /cents/);
  });

  it('says what is missing when the header is wrong or the file is empty', () => {
    assert.match(parseStatement('a,b\n1,2').errors[0]?.message ?? '', /Receipt No/);
    assert.match(parseStatement('').errors[0]?.message ?? '', /empty/);
  });
});

describe('matching', () => {
  const index: UnitIndexEntry[] = [
    { unitId: 1, code: 'A101', leaseId: 11, endedLeaseId: null, phoneHash: 'h-wanjiku' },
    { unitId: 2, code: 'A102', leaseId: 12, endedLeaseId: null, phoneHash: 'h-otieno' },
    { unitId: 3, code: 'B201', leaseId: null, endedLeaseId: 33, phoneHash: 'h-former' },
    { unitId: 4, code: 'B202', leaseId: null, endedLeaseId: null, phoneHash: null },
  ];
  const line = (account: string, phoneHash: string | null = null) => ({ account, phoneHash });

  it('applies only an exact unit code, ignoring case, spaces and dashes', () => {
    for (const a of ['A101', 'a101', ' a-101 ', 'A 101', 'a_101.']) {
      assert.deepEqual(matchLine(line(a), index), { kind: 'matched', unitId: 1, leaseId: 11 }, a);
    }
    assert.equal(normaliseAccount('a-101'), 'A101');
  });

  it('a typo is a suggestion, never a match', () => {
    const r = matchLine(line('A1O1'), index);
    assert.equal(r.kind, 'exception');
    if (r.kind === 'exception') {
      assert.equal(r.reason, 'unknown_account');
      assert.deepEqual(
        r.suggestions.map((s) => [s.code, s.reasons]),
        [['A101', ['close_code']]],
      );
    }
  });

  it('a phone number alone is a suggestion, and a phone plus a close code ranks first', () => {
    const phoneOnly = matchLine(line('', 'h-otieno'), index);
    assert.equal(phoneOnly.kind, 'exception');
    if (phoneOnly.kind === 'exception') {
      assert.equal(phoneOnly.reason, 'no_account');
      assert.deepEqual(
        phoneOnly.suggestions.map((s) => s.code),
        ['A102'],
      );
    }
    const both = matchLine(line('A10', 'h-otieno'), index);
    if (both.kind === 'exception') {
      assert.deepEqual(
        both.suggestions.map((s) => s.code),
        ['A102', 'A101'],
      );
      assert.deepEqual(both.suggestions[0]?.reasons.sort(), ['close_code', 'phone']);
    }
  });

  it('an exact code with an ended lease is held for a person', () => {
    const r = matchLine(line('B201'), index);
    assert.deepEqual(r, {
      kind: 'exception',
      reason: 'after_lease_end',
      suggestions: [{ unitId: 3, leaseId: 33, code: 'B201', reasons: ['lease_ended'] }],
    });
  });

  it('a vacant unit that never had a lease cannot take a payment; a near miss still gets a suggestion', () => {
    const r = matchLine(line('B202'), index);
    assert.equal(r.kind, 'exception');
    if (r.kind === 'exception')
      assert.deepEqual(
        r.suggestions.map((s) => s.code),
        ['B201'],
      );
    assert.deepEqual(
      matchLine(
        line('B202'),
        index.filter((u) => u.unitId !== 3),
      ),
      {
        kind: 'exception',
        reason: 'unknown_account',
        suggestions: [],
      },
    );
    assert.deepEqual(matchLine(line('ZZZ999'), index), {
      kind: 'exception',
      reason: 'unknown_account',
      suggestions: [],
    });
  });

  it('never applies anything fuzzy (property): a matched result always has the exact code', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 8 }),
        fc.option(fc.constantFrom('h-wanjiku', 'h-otieno', 'x'), { nil: null }),
        (account, hash) => {
          const r = matchLine({ account, phoneHash: hash }, index);
          if (r.kind === 'matched') {
            const unit = index.find((u) => u.unitId === r.unitId);
            assert.equal(unit?.code, normaliseAccount(account));
          }
        },
      ),
    );
  });

  it('counts one edit: insertion, deletion, substitution and a neighbour swap', () => {
    assert.ok(withinOneEdit('A101', 'A1O1'));
    assert.ok(withinOneEdit('A101', 'A10'));
    assert.ok(withinOneEdit('A101', 'A1011'));
    assert.ok(withinOneEdit('A101', 'A110'));
    assert.ok(!withinOneEdit('A101', 'B202'));
    assert.ok(!withinOneEdit('A101', 'A1'));
    assert.ok(!withinOneEdit('A101', 'AB01X'));
  });
});

describe('privacy: a full phone number is never kept', () => {
  it('masks numbers inside free text, in every accepted form', () => {
    assert.equal(
      redactPhones('Pay Bill from 254712000111 - JANE W'),
      'Pay Bill from 2547****111 - JANE W',
    );
    assert.equal(redactPhones('from +254 712 000 111 JANE'), 'from 2547****111 JANE');
    assert.equal(redactPhones('from 0712-000-111 JANE'), 'from 2547****111 JANE');
    assert.equal(redactPhones('no number here, KES 15000'), 'no number here, KES 15000');
  });

  it('the parsed line keeps the sender text with the number masked', () => {
    const csv =
      'Receipt No,Completion Time,Details,Paid In,A/C No\nSKX1000001,2026-11-27 08:12,Pay Bill from 254712000111 - JANE W,500,A101\n';
    const line = parseStatement(csv).lines[0];
    assert.equal(line?.name, 'Pay Bill from 2547****111 - JANE W');
    assert.equal(line?.phone, null);
  });
});
