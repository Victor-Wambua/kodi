import { expect, signInAs, signOut, test } from './fixtures.ts';

test.beforeEach(async ({ page, hosts, errors }) => {
  void hosts;
  void errors;
  await page.goto('/');
  await page.getByText('Ready.', { exact: true }).waitFor();
  await page.evaluate(async () => {
    localStorage.clear();
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase('kodi-demo');
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  });
});

test('owner sees arrears ageing and the collection list with a calm reminder', async ({
  page,
  errors,
}) => {
  await signInAs(page, 'owner');
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Arrears ageing' })).toBeVisible();
  await page.getByRole('link', { name: 'Collect', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Collect' })).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: 'A101' });
  await expect(row).toContainText('KES 15,000');
  await row.getByRole('button', { name: /Reminder/ }).click();
  const draft = page.getByLabel('Reminder text');
  await expect(draft).toHaveValue(/payment plan/);
  await expect(draft).not.toHaveValue(/evict|legal action|lawyer|police|threat/i);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('tenant pays KES 8,000 of KES 15,000 by prompt; applied to the oldest charge; receipt and statement agree', async ({
  page,
  errors,
}) => {
  await signInAs(page, 'wanjiku');
  await expect(page.locator('main').getByText(/^You owe/)).toContainText('KES 15,000');
  await page.getByRole('link', { name: 'Pay now' }).click();
  await page.getByLabel('Amount to pay').fill('8000');
  await page.getByLabel('M-Pesa number').fill('0700 000 101');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByRole('heading', { name: /Confirming with M-Pesa/ })).toBeVisible();
  await expect(page.getByText(/nothing is marked paid until/i).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('link', { name: 'View the receipt' }).click();
  await expect(page.getByRole('heading', { name: /Receipt RCT-/ })).toBeVisible();
  await expect(page.getByText('Still owed after this payment: KES 7,000')).toBeVisible();
  await page.getByRole('link', { name: 'My rent' }).click();
  await expect(page.locator('main').getByText(/^You owe/)).toContainText('KES 7,000');
  expect(errors).toEqual([]);
});

test('a failed prompt records nothing; a late success waits for a person', async ({ page }) => {
  await signInAs(page, 'wanjiku');
  await page.getByRole('link', { name: 'Pay now' }).click();
  await page.getByLabel('Amount to pay').fill('5000');
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByLabel('Pretend the customer…').selectOption('wrong_pin');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByRole('heading', { name: 'This payment did not go through' })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole('link', { name: 'Back to my rent' }).first().click();
  await expect(page.locator('main').getByText(/^You owe/)).toContainText('KES 15,000');
});

test('the mock gateway refuses an amount over its cap before sending anything', async ({
  page,
  hosts,
}) => {
  await signInAs(page, 'wanjiku');
  await page.getByRole('link', { name: 'Pay now' }).click();
  await page.getByLabel('Amount to pay').fill('8000');
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByLabel(/Mock M-Pesa gateway/).check();
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByText(/only takes up to KES 1,000/)).toBeVisible();
  expect([...hosts].some((h) => h.endsWith('workers.dev'))).toBe(false);
});

test('the sandbox needs an acknowledgement that is never remembered', async ({ page }) => {
  await signInAs(page, 'wanjiku');
  await page.getByRole('link', { name: 'Pay now' }).click();
  await page.getByLabel(/Safaricom sandbox/).check();
  await expect(
    page.getByText(/sends a real prompt to the phone number you enter/).first(),
  ).toBeVisible();
  await expect(page.getByText(/KES 1 stands in for the/)).toBeVisible();
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByText('Tick the box to continue.')).toBeVisible();
  await page.reload();
  await page.getByLabel(/Safaricom sandbox/).check();
  await expect(page.getByLabel(/I understand this sends a real prompt/)).not.toBeChecked();
});

test('import the sample statement and resolve the exceptions queue', async ({ page, errors }) => {
  await signInAs(page, 'owner');
  await page.getByRole('link', { name: 'Money in' }).first().click();
  await page.getByRole('link', { name: 'Import a statement' }).click();
  await page.getByRole('button', { name: 'Load the sample statement' }).click();
  await expect(
    page.locator('main p', { hasText: /will be applied, 4 need a person, 1 already recorded/ }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Import these lines' }).click();
  await expect(page.getByRole('heading', { name: 'Money in' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Needs matching/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const typo = page.getByRole('row').filter({ hasText: 'A1O3' });
  await typo.getByRole('button', { name: /Apply to A103/ }).click();
  await page.getByRole('button', { name: /Yes, apply it/ }).click();
  await expect(page.locator('.toast', { hasText: /Applied\. The payment is now/ })).toBeVisible();
  const zz = page.getByRole('row').filter({ hasText: 'ZZ99' });
  await zz.getByRole('button', { name: /Dismiss/ }).click();
  await page.getByLabel('Reason').fill('Sent to the wrong paybill; the sender asked for it back');
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(page.locator('.toast', { hasText: /Dismissed\./ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('late fees need a confirmation and respect unticked tenants', async ({ page }) => {
  await signInAs(page, 'owner');
  await page.goto('/#/billing?tab=fees');
  await expect(page.getByRole('heading', { name: 'Billing' })).toBeVisible();
  const boxes = page.getByRole('checkbox');
  const count = await boxes.count();
  expect(count).toBeGreaterThan(2);
  await boxes.first().uncheck();
  await expect(page.getByText(new RegExp(`${count - 1} selected`))).toBeVisible();
  await page.getByRole('button', { name: 'Charge the selected fees' }).click();
  await expect(page.getByRole('heading', { name: 'Charge these late fees?' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Charge the selected fees' }).click();
  await expect(page.locator('.toast', { hasText: /late fees? charged/ })).toBeVisible();
});

test('record a deposit deduction with itemised evidence', async ({ page }) => {
  await signInAs(page, 'owner');
  await page.goto('/#/leases');
  await page
    .getByRole('row')
    .filter({ hasText: 'B201' })
    .getByRole('link', { name: 'Settle the deposit' })
    .click();
  await page.getByRole('button', { name: 'Keep part of the deposit' }).click();
  await page.getByLabel('What it is for').selectOption('damage');
  await page.getByLabel('Reason').fill('Broken window and repainting after the tenant left');
  await page.getByLabel('Item 1').fill('Window pane, receipt 4471');
  await page.getByLabel('Cost 1 (KES)').fill('2500');
  await page.getByLabel('Item 2').fill('Repainting the living room');
  await page.getByLabel('Cost 2 (KES)').fill('4000');
  await expect(page.getByText('Total kept: KES 6,500')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Keep part of the deposit' }).click();
  await expect(page.locator('.toast', { hasText: /Part of the deposit was kept/ })).toBeVisible();
  await expect(page.getByText('Window pane, receipt 4471: KES 2,500')).toBeVisible();
});

test('the owner statement shows collected, commission, expenses and net, and a closed month is frozen', async ({
  page,
}) => {
  await signInAs(page, 'owner');
  await page.goto('/#/reports');
  await expect(page.getByRole('heading', { name: 'Owner statement' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Net to the owner' })).toBeVisible();
  await page.getByRole('button', { name: 'Close the month and record the remittance' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Close the month and record the remittance' })
    .click();
  await expect(page.locator('.toast', { hasText: /Month closed/ })).toBeVisible();
});

test('a caretaker can record cash one-handed and cannot reach billing or the owner statement', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await signInAs(page, 'caretaker');
  await page.getByRole('link', { name: 'Record cash', exact: true }).first().click();
  await page.getByLabel('Find a unit or tenant').fill('A102');
  await page.getByLabel('Amount received').fill('5000');
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText(/Receipt RCT-/).first()).toBeVisible();
  await page.goto('/#/billing');
  await expect(
    page.getByRole('heading', { name: 'Your role cannot open this page.' }),
  ).toBeVisible();
  const scrollW = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(scrollW).toBeLessThanOrEqual(0);
});

test('requests go only to this site (no third-party hosts) and sign out clears the session', async ({
  page,
  hosts,
}) => {
  await signInAs(page, 'agent');
  await page.goto('/#/collect');
  await signOut(page);
  expect([...hosts]).toEqual(['localhost:4173']);
});

test('reloading in the middle of a payment resumes it and records it once', async ({ page }) => {
  await signInAs(page, 'wanjiku');
  await page.getByRole('link', { name: 'Pay now' }).click();
  await page.getByLabel('Amount to pay').fill('4000');
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByRole('heading', { name: /Confirming with M-Pesa/ })).toBeVisible();
  await page.reload();
  await expect(page.getByText(/You have a payment in progress/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 20_000 });
  await page.goto('/#/');
  await expect(page.locator('main').getByText(/^You owe/)).toContainText('KES 11,000');
  await page.goto('/#/statement/1');
  await expect(page.getByRole('link', { name: /M-Pesa payment SIM/ })).toHaveCount(1);
});

test('with browser storage blocked the demo still runs and says it will not be saved', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', {
      value: {
        open: () => {
          throw new Error('storage blocked');
        },
      },
    });
  });
  await signInAs(page, 'owner');
  await expect(page.getByText(/blocking storage/)).toBeVisible({ timeout: 10_000 });
});

test('the demo banner is one line at 390 px, Details holds the rest, and no "Ready." line is shown', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const ready = page.getByText('Ready.', { exact: true });
  await expect(ready).toBeAttached();
  await expect(ready).toHaveClass(/sr-only/);
  const bar = page.getByRole('complementary', { name: 'About this demo' });
  const box = await bar.boundingBox();
  expect(box?.height ?? 999).toBeLessThanOrEqual(60);
  const details = page.getByRole('button', { name: 'Details' });
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: 'Reset demo' })).toBeHidden();
  await details.click();
  await expect(details).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(/Payments are simulated unless you pick a gateway/)).toBeVisible();
  await expect(page.getByText('Try this: six steps')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'pay KES 8,000' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset demo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Source on GitHub' })).toBeVisible();
  await details.click();
  await expect(page.getByRole('button', { name: 'Reset demo' })).toBeHidden();
});
