import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, run } from '../server/db/core.ts';
import { accountNet, post, trialBalance } from '../server/domain/journal.ts';
import { ctxFor, openTestDb } from './helpers.ts';

describe('journal posting', () => {
  it('posts a balanced entry and reports a trial balance and account nets', async () => {
    const db = await openTestDb();
    const ctx = ctxFor(db);
    post(ctx, {
      kind: 't',
      refType: 't',
      refId: 1,
      lines: [
        { account: '1000', side: 'D', amount: 500 },
        { account: '2100', side: 'C', amount: 500 },
      ],
    });
    assert.deepEqual(
      trialBalance(db).map((r) => [r.account, r.debit, r.credit]),
      [
        ['1000', 500, 0],
        ['2100', 0, 500],
      ],
    );
    assert.equal(accountNet(db, '1000'), 500);
    assert.equal(accountNet(db, '2100'), -500);
  });

  it('refuses an unbalanced entry, one line, a bad amount and an unknown account, and writes nothing', async () => {
    const db = await openTestDb();
    const ctx = ctxFor(db);
    const bad = [
      [
        { account: '1000', side: 'D', amount: 500 },
        { account: '2100', side: 'C', amount: 400 },
      ],
      [{ account: '1000', side: 'D', amount: 500 }],
      [
        { account: '1000', side: 'D', amount: 0 },
        { account: '2100', side: 'C', amount: 0 },
      ],
      [
        { account: '1000', side: 'D', amount: 1.5 },
        { account: '2100', side: 'C', amount: 1.5 },
      ],
      [
        { account: '9999', side: 'D', amount: 5 },
        { account: '2100', side: 'C', amount: 5 },
      ],
    ] as const;
    for (const lines of bad) {
      assert.throws(() =>
        post(ctx, {
          kind: 't',
          refType: 't',
          refId: 1,
          lines: lines.map((l) => ({ ...l })) as never,
        }),
      );
    }
    assert.equal(all(db, 'SELECT id FROM journal_entries').length, 0);
  });

  it('the database itself refuses to rewrite history', async () => {
    const db = await openTestDb();
    const ctx = ctxFor(db);
    post(ctx, {
      kind: 't',
      refType: 't',
      refId: 1,
      lines: [
        { account: '1000', side: 'D', amount: 5 },
        { account: '2100', side: 'C', amount: 5 },
      ],
    });
    assert.throws(() => run(db, 'DELETE FROM journal_entries'), /append-only/);
    assert.throws(() => run(db, "UPDATE journal_lines SET account = '4000'"), /append-only/);
  });
});
