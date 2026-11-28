import { test as base, expect, type Page } from '@playwright/test';

/** Hosts the page may never reach in tests: the live M-Pesa gateways. CI never calls a live gateway. */
export const BLOCKED = ['workers.dev'];

export const PIN = '135790';

export const test = base.extend<{ hosts: Set<string>; errors: string[] }>({
  hosts: async ({ page }, use) => {
    const hosts = new Set<string>();
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      hosts.add(url.host);
      if (BLOCKED.some((b) => url.host.endsWith(b))) return route.abort('blockedbyclient');
      return route.continue();
    });
    await use(hosts);
  },
  errors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    await use(errors);
  },
});

export { expect };

export async function signInAs(page: Page, username: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('#page-title')).toBeVisible();
}

export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
}
