import { expect, signInAs, signOut, test } from './fixtures.ts';

/**
 * The money flows are completed, not just looked at, at each width and in both themes: the tenant
 * pays part by prompt, the caretaker records cash, and the owner imports a statement and applies a
 * suggestion. Layout and targets at every width are checked in responsive.spec.ts.
 */
const CASES = [
  { width: 320, scheme: 'light' },
  { width: 320, scheme: 'dark' },
  { width: 390, scheme: 'light' },
  { width: 768, scheme: 'light' },
  { width: 1024, scheme: 'dark' },
  { width: 1440, scheme: 'light' },
  { width: 1440, scheme: 'dark' },
] as const;

for (const { width, scheme } of CASES) {
  test(`core flows complete at ${width}px, ${scheme}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto('/');
    await page.getByText('Ready.', { exact: true }).waitFor();
    await page.evaluate(async () => {
      localStorage.clear();
      sessionStorage.clear();
      await new Promise<void>((resolve) => {
        const r = indexedDB.deleteDatabase('kodi-demo');
        r.onsuccess = r.onerror = r.onblocked = () => resolve();
      });
    });
    await page.goto('/');
    await page.getByText('Ready.', { exact: true }).waitFor();

    // tenant: KES 8,000 of KES 15,000 by prompt, applied to the oldest charge
    await signInAs(page, 'wanjiku');
    await page.goto('/#/pay/1');
    await page.getByLabel('Amount to pay').fill('8000');
    await page.getByLabel('M-Pesa number').fill('0700000101');
    await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
    await expect(page.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 20_000 });
    await page.goto('/#/');
    await expect(page.locator('main').getByText(/^You owe/)).toContainText('KES 7,000');
    await signOut(page);

    // caretaker: record cash
    await signInAs(page, 'caretaker');
    await page.goto('/#/money?tab=record');
    await page.getByLabel('Find a unit or tenant').fill('A102');
    await page.getByLabel('Amount received').fill('2500');
    await page.getByRole('button', { name: 'Record payment' }).click();
    await expect(page.getByText(/Receipt RCT-/).first()).toBeVisible();
    await signOut(page);

    // owner: import the sample statement and apply a suggestion
    await signInAs(page, 'owner');
    await page.goto('/#/money?tab=import');
    await page.getByRole('button', { name: 'Load the sample statement' }).click();
    await page.getByRole('button', { name: 'Import these lines' }).click();
    await expect(page.getByRole('link', { name: /Needs matching/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await page
      .getByRole('button', { name: /Apply to A103/ })
      .first()
      .click();
    await page.getByRole('button', { name: /Yes, apply it/ }).click();
    await expect(page.locator('.toast', { hasText: /Applied\. The payment is now/ })).toBeVisible();
  });
}
