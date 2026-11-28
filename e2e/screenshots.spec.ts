import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { PIN } from './fixtures.ts';

const SIZES = [
  { w: 320, h: 640 },
  { w: 360, h: 740 },
  { w: 390, h: 844 },
  { w: 412, h: 915 },
  { w: 768, h: 1024 },
  { w: 1024, h: 768 },
  { w: 1280, h: 800 },
  { w: 1440, h: 900 },
  { w: 1920, h: 1080 },
] as const;

const SCHEMES = ['light', 'dark'] as const;
const OUT = 'docs/screenshots';
mkdirSync(`${OUT}/states`, { recursive: true });

async function fresh(page: Page): Promise<void> {
  await page.goto('/');
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase('kodi-demo');
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
}

async function signIn(page: Page, user: string): Promise<void> {
  await page.getByLabel('Username').fill(user);
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.who strong')).toBeVisible();
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${name}.png`, animations: 'disabled' });
}

for (const { w, h } of SIZES) {
  for (const scheme of SCHEMES) {
    test(`matrix ${w}px ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const base = `${OUT}/${w}-${scheme}`;
      await fresh(page);
      await signIn(page, 'owner');
      await page.goto('/#/');
      await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
      await shot(page, `${base}-overview`);
      await page.goto('/#/collect');
      await expect(page.getByRole('heading', { name: 'Collect' })).toBeVisible();
      await shot(page, `${base}-collect`);
      await page.goto('/#/money?tab=import');
      await page.getByRole('button', { name: 'Load the sample statement' }).click();
      await page.getByRole('button', { name: 'Import these lines' }).click();
      await expect(page.getByRole('link', { name: /Needs matching/ })).toHaveAttribute(
        'aria-current',
        'page',
      );
      await shot(page, `${base}-exceptions`);
      await page.goto('/#/reports');
      await expect(page.getByRole('heading', { name: 'Owner statement' })).toBeVisible();
      await shot(page, `${base}-owner-statement`);
      await page.getByRole('button', { name: 'Sign out' }).click();
      await signIn(page, 'wanjiku');
      await page.goto('/#/pay/1');
      await page.getByLabel('Amount to pay').fill('8000');
      await page.getByLabel('M-Pesa number').fill('0700 000 101');
      await shot(page, `${base}-tenant-pay`);
      await page.getByRole('button', { name: 'Sign out' }).click();
      await signIn(page, 'caretaker');
      await page.goto('/#/money?tab=record');
      await page.getByLabel('Find a unit or tenant').fill('A102');
      await page.getByLabel('Amount received').fill('5000');
      await shot(page, `${base}-caretaker-cash`);
    });
  }
}

test('states at 390px', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const S = `${OUT}/states`;

  // loading: the page shows what it is doing while the database starts
  await page.route('**/*.wasm', async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue().catch(() => undefined);
  });
  await page.goto('/');
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase('kodi-demo');
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  });
  await page.goto('/', { waitUntil: 'commit' });
  await expect(page.getByText('Preparing sample data')).toBeVisible();
  await shot(page, `${S}-loading`);
  await page.unroute('**/*.wasm');
  await fresh(page);

  // first use and form errors
  await shot(page, `${S}-first-use-signin`);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('This field is required.').first()).toBeVisible();
  await shot(page, `${S}-error-form`);
  await page.getByLabel('Username').fill('owner');
  await page.getByLabel('PIN').fill('000000');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('That username and PIN do not match.')).toBeVisible();
  await shot(page, `${S}-error-wrong-pin`);

  // owner: empty queue, zero results, very many items, errors on a money form
  await signIn(page, 'owner');
  await page.goto('/#/money?tab=exceptions');
  await expect(page.getByText('Nothing is waiting.').first()).toBeVisible();
  await shot(page, `${S}-empty-exceptions`);
  await page.goto('/#/money?tab=record');
  await page.getByLabel('Find a unit or tenant').fill('zzz');
  await expect(page.locator('p.field-error', { hasText: 'No unit matches that.' })).toBeVisible();
  await shot(page, `${S}-zero-results`);
  await page.getByLabel('Find a unit or tenant').fill('A101');
  await page.getByLabel('Amount received').fill('8000.50');
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText(/No cents/)).toBeVisible();
  await shot(page, `${S}-error-amount-input-kept`);
  await page.goto('/#/money?tab=payments');
  await expect(page.getByRole('heading', { name: 'Money in' })).toBeVisible();
  await shot(page, `${S}-many-items-payments`);
  await page.goto('/#/billing?tab=run');
  await page.getByRole('button', { name: 'Preview the run' }).click();
  await expect(page.getByText(/Part month|15 of 30|days/).first()).toBeVisible();
  await shot(page, `${S}-monthly-run-preview`);
  await page.goto('/#/lease/1');
  await page.getByRole('button', { name: 'Add a charge' }).click();
  await page
    .getByLabel('What it is for')
    .fill(
      'Water, October, including the repair to the shared meter and the standing charge for the quarter',
    );
  await page.getByLabel('Amount').fill('450');
  await page.getByRole('dialog').getByRole('button', { name: 'Add a charge' }).click();
  await expect(page.locator('.toast', { hasText: 'Charge added.' })).toBeVisible();
  await page
    .getByText(/Water, October, including the repair/)
    .first()
    .scrollIntoViewIfNeeded();
  await shot(page, `${S}-long-text-lease`);
  await page.getByRole('button', { name: 'Sign out' }).click();

  // tenant: partial payment, waiting, success, receipt, statement
  await signIn(page, 'wanjiku');
  await shot(page, `${S}-tenant-home`);
  await page.goto('/#/pay/1');
  await page.getByLabel('Amount to pay').fill('8000');
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByRole('heading', { name: /Confirming with M-Pesa/ })).toBeVisible();
  await shot(page, `${S}-pay-confirming`);
  await expect(page.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 20_000 });
  await shot(page, `${S}-pay-success`);
  await page.getByRole('link', { name: 'View the receipt' }).click();
  await expect(page.getByRole('heading', { name: /Receipt RCT-/ })).toBeVisible();
  await shot(page, `${S}-receipt`);
  await page.goto('/#/statement/1');
  await expect(page.getByRole('heading', { name: /Statement for A101/ })).toBeVisible();
  await shot(page, `${S}-statement-partial`);
  await page.goto('/#/pay/1');
  await page.getByLabel('Amount to pay').fill('3000');
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByLabel('Pretend the customer…').selectOption('wrong_pin');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByRole('heading', { name: 'This payment did not go through' })).toBeVisible({
    timeout: 20_000,
  });
  await shot(page, `${S}-pay-failed`);
  await page.goto('/#/');
  await page.goto('/#/pay/1');
  await page.getByLabel(/Safaricom sandbox/).check();
  await page.getByLabel('M-Pesa number').fill('0700000101');
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).click();
  await expect(page.getByText('Tick the box to continue.')).toBeVisible();
  await shot(page, `${S}-sandbox-gate`);

  // offline: the service worker has the app, so it opens with no network
  await page.waitForFunction(
    async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated',
  );
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.who strong')).toBeVisible({ timeout: 20_000 });
  await page.goto('/#/pay/1');
  await expect(page.getByText(/You are offline/)).toBeVisible();
  await shot(page, `${S}-offline`);
  await context.setOffline(false);
});

test('session expiry shows why', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await fresh(page);
  await signIn(page, 'owner');
  await page.clock.fastForward('25:00');
  await page.goto('/#/collect');
  await expect(
    page.getByText(/signed out after a few minutes of no activity/).first(),
  ).toBeVisible();
  await shot(page, `${OUT}/states-session-expired`);
});

test('user preferences: print, forced colours, more contrast', async ({ page }) => {
  await page.setViewportSize({ width: 794, height: 1123 });
  await fresh(page);
  await signIn(page, 'owner');
  await page.goto('/#/reports');
  await expect(page.getByRole('heading', { name: 'Owner statement', level: 1 })).toBeVisible();
  await page.emulateMedia({ media: 'print', colorScheme: 'light' });
  await shot(page, `${OUT}/prefs-print-owner-statement`);
  await page.emulateMedia({ media: 'screen' });
  await page.getByRole('button', { name: 'Sign out' }).click();
  await signIn(page, 'wanjiku');
  await page.goto('/#/statement/1');
  await expect(page.getByRole('heading', { name: /Statement for A101/, level: 1 })).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await shot(page, `${OUT}/prefs-print-tenant-statement`);
  await page.emulateMedia({ media: 'screen' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/');
  await page.emulateMedia({ forcedColors: 'active' });
  await shot(page, `${OUT}/prefs-forced-colors-tenant-home`);
  await page.emulateMedia({ forcedColors: 'none', contrast: 'more' });
  await shot(page, `${OUT}/prefs-more-contrast-tenant-home`);
});
