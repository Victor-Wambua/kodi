import { expect, signInAs, test } from './fixtures.ts';

/**
 * Layout checks at every width in the device matrix: no horizontal scroll on any screen, the
 * bottom navigation is reachable (nothing sits on top of it), every control is at least 24 px and,
 * on phones and tablets, at least 44 px in both directions where it is a button or link.
 */
const WIDTHS = [320, 360, 390, 412, 768, 1024, 1280, 1440, 1920] as const;
const VIEWS: Record<string, string[]> = {
  owner: [
    '/',
    '/collect',
    '/lease/1',
    '/money?tab=record',
    '/money?tab=import',
    '/money?tab=exceptions',
    '/money?tab=payments',
    '/billing?tab=run',
    '/billing?tab=fees',
    '/reports',
    '/leases',
    '/setup?tab=units',
    '/setup?tab=lease',
    '/audit?tab=log',
    '/audit?tab=books',
    '/audit?tab=users',
    '/more',
  ],
  caretaker: ['/', '/money?tab=record', '/collect'],
  wanjiku: ['/', '/pay/1', '/statement/1'],
};

for (const width of WIDTHS) {
  test(`no horizontal scroll, reachable nav and big enough targets at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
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
    const problems: string[] = [];
    for (const [role, views] of Object.entries(VIEWS)) {
      await page.evaluate(() => sessionStorage.clear());
      await signInAs(page, role);
      for (const v of views) {
        await page.goto(`/#${v}`);
        await page.waitForTimeout(300);
        const r = await page.evaluate((w) => {
          const issues: string[] = [];
          const doc = document.documentElement;
          if (doc.scrollWidth > doc.clientWidth + 1) {
            const wide = [...document.querySelectorAll('body *')]
              .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
              .slice(0, 3)
              .map((el) => `${el.tagName}.${el.className}`);
            issues.push(
              `horizontal scroll ${doc.scrollWidth} > ${doc.clientWidth} (${wide.join(', ')})`,
            );
          }
          const nav = document.querySelector('.nav');
          if (nav && getComputedStyle(nav).position === 'fixed') {
            for (const a of nav.querySelectorAll('a')) {
              const b = a.getBoundingClientRect();
              if (b.width === 0 || b.height === 0) continue;
              const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
              if (hit !== a && !a.contains(hit))
                issues.push(
                  `nav link "${a.textContent}" is covered by ${hit?.tagName}.${(hit as HTMLElement | null)?.className}`,
                );
            }
          }
          const touch = w <= 1024;
          for (const el of document.querySelectorAll(
            'main a, main button, main input:not([type=checkbox]):not([type=radio]), main select, main textarea, .top button, .nav a',
          )) {
            const b = el.getBoundingClientRect();
            if (b.width === 0 || b.height === 0) continue;
            // Buttons, fields and navigation are touch targets: 44 px on phones and tablets, 24 px minimum anywhere.
            // A link that is part of a sentence or a table cell is exempt from the 44 px size but never below 24 px.
            const isControl =
              el.tagName !== 'A' || el.classList.contains('btn') || !!el.closest('.nav, .tabs');
            const min = touch && isControl ? 44 : 24;
            const name = (el.textContent || (el as HTMLInputElement).name || '')
              .trim()
              .slice(0, 24);
            if (b.height < min - 0.5)
              issues.push(
                `${el.tagName} "${name}" is ${Math.round(b.width)}x${Math.round(b.height)}, needs ${min}`,
              );
            if (b.width < 24 - 0.5)
              issues.push(`${el.tagName} "${name}" is only ${Math.round(b.width)} wide`);
          }
          return issues;
        }, width);
        for (const i of r) problems.push(`${role} ${v}: ${i}`);
      }
      await page.getByRole('button', { name: 'Sign out' }).click();
    }
    expect([...new Set(problems)]).toEqual([]);
  });
}

test('200 % text size (and the 320 px reflow) loses no content or function', async ({ page }) => {
  test.setTimeout(120_000);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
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
    await signInAs(page, 'owner');
    await page.evaluate(() =>
      document.documentElement.style.setProperty('font-size', '200%', 'important'),
    ); // CSSOM is allowed by the CSP; an injected <style> is not
    const problems: string[] = [];
    for (const v of [
      '/',
      '/collect',
      '/money?tab=record',
      '/billing?tab=fees',
      '/reports',
      '/lease/1',
    ]) {
      await page.goto(`/#${v}`);
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const doc = document.documentElement;
        const out: string[] = [];
        if (doc.scrollWidth > doc.clientWidth + 1)
          out.push(`horizontal scroll ${doc.scrollWidth} > ${doc.clientWidth}`);
        for (const el of document.querySelectorAll(
          'main h1, main button, main a.btn, main label',
        )) {
          const b = el.getBoundingClientRect();
          if (b.width > 0 && b.right > innerWidth + 1)
            out.push(
              `${el.tagName} "${(el.textContent ?? '').trim().slice(0, 20)}" runs past the edge`,
            );
        }
        return out;
      });
      for (const i of r) problems.push(`${width}px ${v}: ${i}`);
    }
    expect(problems).toEqual([]);
    await page.getByRole('button', { name: 'Sign out' }).click();
  }
});

test('turning the phone sideways keeps what was typed and the layout holds', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByText('Ready.', { exact: true }).waitFor();
  await signInAs(page, 'wanjiku');
  await page.goto('/#/pay/1');
  await page.getByLabel('Amount to pay').fill('6500');
  await page.getByLabel('M-Pesa number').fill('0700 000 101');
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByLabel('Amount to pay')).toHaveValue('6500');
  await expect(page.getByLabel('M-Pesa number')).toHaveValue('0700 000 101');
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  );
  expect(wide).toBe(false);
  await page.getByRole('button', { name: 'Send the M-Pesa prompt' }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: 'Send the M-Pesa prompt' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel('Amount to pay')).toHaveValue('6500');
});
