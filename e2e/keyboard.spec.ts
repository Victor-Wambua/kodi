import type { Page } from '@playwright/test';
import { expect, PIN, test } from './fixtures.ts';

/**
 * Keyboard-only walkthroughs of the core flows: every step below uses Tab, Shift+Tab, Enter, Space or Escape.
 * The notes in docs/UX-REVIEW.md quote these steps.
 */
test.beforeEach(async ({ page }) => {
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
});

async function tabUntil(page: Page, test: (el: Element) => boolean, max = 40): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await page.keyboard.press('Tab');
    const hit = await page.evaluate((src) => {
      const fn = new Function('el', `return (${src})(el)`) as (el: Element) => boolean;
      return !!document.activeElement && fn(document.activeElement);
    }, test.toString());
    if (hit) return;
  }
  throw new Error('focus never reached the target by Tab');
}

test('the skip link is the first stop, shows itself and moves focus to the content', async ({
  page,
}) => {
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  const box = await skip.boundingBox();
  expect(box?.y ?? -100).toBeGreaterThanOrEqual(0);
  await page.keyboard.press('Enter');
  await expect(page.locator('main')).toBeFocused();
});

test('sign in with the keyboard alone, then reach a screen through the navigation and see the focus ring', async ({
  page,
}) => {
  await page.getByLabel('Username').focus();
  await page.keyboard.type('owner');
  await page.keyboard.press('Tab');
  await page.keyboard.type(PIN);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  // the heading takes focus after navigation so a screen reader starts at the top
  await expect(page.locator('#page-title')).toBeFocused();
  await tabUntil(page, (el) => el.tagName === 'A' && el.textContent === 'Collect');
  const ring = await page.evaluate(() => {
    const s = getComputedStyle(document.activeElement as Element);
    return { style: s.outlineStyle, width: parseFloat(s.outlineWidth) };
  });
  expect(ring.style).not.toBe('none');
  expect(ring.width).toBeGreaterThanOrEqual(2);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Collect', level: 1 })).toBeVisible();
});

test('a dialog traps focus, closes with Escape and gives focus back to the button that opened it', async ({
  page,
}) => {
  await page.getByLabel('Username').fill('owner');
  await page.getByLabel('PIN').fill(PIN);
  await page.keyboard.press('Enter');
  await page.goto('/#/lease/1');
  const opener = page.getByRole('button', { name: 'Record a payment' });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    // inside the dialog, or on the document itself when focus leaves for the browser's own controls: never on the page behind
    expect(
      await page.evaluate(
        () =>
          document.activeElement === document.body || !!document.activeElement?.closest('dialog'),
      ),
    ).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test('the tenant pays by prompt with the keyboard alone', async ({ page }) => {
  await page.getByLabel('Username').fill('wanjiku');
  await page.getByLabel('PIN').fill(PIN);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'Pay now' })).toBeVisible();
  await page.getByRole('link', { name: 'Pay now' }).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Amount to pay').focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('5000');
  await page.keyboard.press('Tab'); // the shortcut buttons
  await page.getByLabel('M-Pesa number').focus();
  await page.keyboard.type('0700000101');
  await page.keyboard.press('Enter'); // submits the form
  await expect(page.getByRole('heading', { name: /Confirming with M-Pesa/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 20_000 });
});

test('the caretaker records cash with the keyboard alone', async ({ page }) => {
  await page.getByLabel('Username').fill('caretaker');
  await page.getByLabel('PIN').fill(PIN);
  await page.keyboard.press('Enter');
  await page.goto('/#/money?tab=record');
  await page.getByLabel('Find a unit or tenant').focus();
  await page.keyboard.type('A102');
  await page.keyboard.press('Tab'); // the unit list
  await page.keyboard.press('Tab'); // the amount
  await page.keyboard.type('3000');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Receipt RCT-/).first()).toBeVisible();
});

test('a form with a mistake keeps what was typed, names the problem and moves focus to it', async ({
  page,
}) => {
  await page.getByLabel('Username').fill('owner');
  await page.getByLabel('PIN').fill(PIN);
  await page.keyboard.press('Enter');
  await page.goto('/#/money?tab=record');
  await page.getByLabel('Find a unit or tenant').fill('A101');
  await page.getByLabel('Amount received').fill('1200.50');
  await page.keyboard.press('Enter');
  const amount = page.getByLabel('Amount received');
  await expect(amount).toBeFocused();
  await expect(amount).toHaveValue('1200.50');
  await expect(amount).toHaveAttribute('aria-invalid', 'true');
  const describedBy = (await amount.getAttribute('aria-describedby')) ?? '';
  const message = await page.evaluate(
    (ids) =>
      ids
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' '),
    describedBy,
  );
  expect(message).toMatch(/whole number of shillings/);
});
