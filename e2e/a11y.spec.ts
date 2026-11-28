import AxeBuilder from '@axe-core/playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { expect, signInAs, test } from './fixtures.ts';

/**
 * Runs axe (WCAG 2.2 A and AA rules plus best practice) on every view at 320 and 1440 CSS px, in light
 * and dark. Zero serious or critical violations are allowed; minor and moderate ones are listed in
 * the results file that docs/ACCEPTANCE.md quotes.
 */
const WIDTHS = [320, 1440] as const;
const SCHEMES = ['light', 'dark'] as const;

const VIEWS: Record<string, string[]> = {
  owner: [
    '/',
    '/collect',
    '/lease/1',
    '/lease/9',
    '/money?tab=record',
    '/money?tab=import',
    '/money?tab=exceptions',
    '/money?tab=payments',
    '/billing?tab=run',
    '/billing?tab=charge',
    '/billing?tab=fees',
    '/reports',
    '/leases',
    '/setup?tab=properties',
    '/setup?tab=units',
    '/setup?tab=tenants',
    '/setup?tab=lease',
    '/audit?tab=log',
    '/audit?tab=books',
    '/audit?tab=users',
    '/more',
  ],
  caretaker: ['/', '/money?tab=record', '/collect'],
  wanjiku: ['/', '/pay/1', '/statements', '/statement/1'],
};

const results: {
  role: string;
  view: string;
  width: number;
  scheme: string;
  violations: { id: string; impact: string; nodes: number; help: string }[];
}[] = [];

for (const width of WIDTHS) {
  for (const scheme of SCHEMES) {
    test(`axe: every view at ${width}px, ${scheme}`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.goto('/');
      await page.evaluate(async () => {
        localStorage.clear();
        sessionStorage.clear();
        await new Promise<void>((resolve) => {
          const r = indexedDB.deleteDatabase('kodi-demo');
          r.onsuccess = r.onerror = r.onblocked = () => resolve();
        });
      });
      // sign-in page first
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      const scan = async (role: string, view: string) => {
        const r = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
          .analyze();
        results.push({
          role,
          view,
          width,
          scheme,
          violations: r.violations.map((v) => ({
            id: v.id,
            impact: v.impact ?? 'minor',
            nodes: v.nodes.length,
            help: v.help,
          })),
        });
        const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(
          bad.map(
            (v) =>
              `${v.id} (${v.impact}) at ${role}${view}: ${v.nodes
                .map((n) => n.target.join(' '))
                .slice(0, 3)
                .join(' | ')}`,
          ),
        ).toEqual([]);
      };
      await scan('anonymous', '/signin');
      for (const [role, views] of Object.entries(VIEWS)) {
        await page.evaluate(() => sessionStorage.clear());
        await signInAs(page, role);
        for (const v of views) {
          await page.goto(`/#${v}`);
          await page.waitForTimeout(350);
          await expect(page.locator('main')).not.toBeEmpty();
          await scan(role, v);
        }
        // a dialog is part of the view too
        if (role === 'owner') {
          await page.goto('/#/lease/1');
          await page.getByRole('button', { name: 'Record a payment' }).first().click();
          await expect(page.getByRole('dialog')).toBeVisible();
          await scan(role, '/lease/1 (dialog)');
          await page.keyboard.press('Escape');
        }
        await page.getByRole('button', { name: 'Sign out' }).click();
        await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      }
    });
  }
}

test.afterAll(() => {
  mkdirSync('docs/evidence', { recursive: true });
  const minor = results.flatMap((r) =>
    r.violations.map((v) => ({ ...v, where: `${r.role}${r.view} ${r.width}px ${r.scheme}` })),
  );
  writeFileSync(
    'docs/evidence/axe-results.json',
    JSON.stringify({ runs: results.length, violations: minor }, null, 2),
  );
});
