import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/print.css';
import { startDemo, type Demo } from './runtime/runtime.ts';
import { DEMO_PIN } from '../../server/seed/seed.ts';
import { buildShell } from './shell.ts';
import { signInPage } from './pages/signin.ts';
import { overviewPage } from './pages/overview.ts';
import { collectPage } from './pages/collect.ts';
import { leasePage } from './pages/lease.ts';
import { moneyPage } from './pages/money.ts';
import { billingPage } from './pages/billing.ts';
import { reportsPage } from './pages/reports.ts';
import { leasesPage } from './pages/leases.ts';
import { setupPage } from './pages/setup.ts';
import { recordsPage } from './pages/records.ts';
import { morePage } from './pages/more.ts';
import { receiptPage } from './pages/receipt.ts';
import { payPage } from './pages/pay.ts';
import { statementPage, statementsPage, tenantHome } from './pages/tenant.ts';
import { ApiError, onSessionEnd } from './lib/api.ts';
import { h } from './lib/dom.ts';
import { route, start, type RenderResult } from './lib/router.ts';
import { clearLocal, current, restore } from './lib/session.ts';
import { showUpdateBanner, watchForUpdate } from './lib/swUpdate.ts';
import { S } from './strings.ts';
import { notice } from './lib/components.ts';
import { announce, clearToasts } from './lib/announce.ts';

const boot = document.getElementById('boot');
const mount = document.getElementById('app') as HTMLElement;

const SESSION_KEY = 'kodi-demo:session';
const hadSession = (): boolean => {
  try {
    return sessionStorage.getItem(SESSION_KEY) !== null;
  } catch {
    return false;
  }
};

async function main(): Promise<void> {
  // The sign-in page is painted at once. The demo's database finishes starting behind it, and signing in waits for that.
  const demoReady = startDemo();
  demoReady.catch(() => undefined);
  let real: Demo | null = null;
  const demo: Demo = {
    persistence: () => real?.persistence() ?? 'saved',
    seededOn: '',
    pin: DEMO_PIN,
    sampleStatement: () => (real as Demo).sampleStatement(),
    reset: async () => (await demoReady).reset(),
  };
  let signedOutReason: 'locked' | 'signed_out' | null = null;
  let sessionLive = false;
  const shell = buildShell(demo, () => showSignIn(null));
  mount.replaceChildren(shell.root);
  if (!hadSession()) {
    boot?.remove();
    showSignIn(null, false);
  }

  function showSignIn(reason: 'locked' | 'signed_out' | null, moveFocus = true): void {
    sessionLive = false;
    clearToasts();
    clearLocal();
    shell.root.querySelector('.frame')?.classList.add('no-nav');
    const nav = shell.root.querySelector('.nav');
    nav?.replaceChildren();
    shell.root.querySelector('.who')?.replaceChildren();
    shell.outlet.replaceChildren(signInPage(demo, () => void begin(), reason, demoReady));
    document.title = `${S.signin.title} · Kodi`;
    // Not on the first paint: focus there would put the skip link behind the reader's starting point.
    if (moveFocus) (document.getElementById('page-title') as HTMLElement | null)?.focus();
  }

  onSessionEnd((reason) => {
    // Several requests can fail together when a session ends. The first one names the reason; the rest are ignored.
    if (!sessionLive) return;
    sessionLive = false;
    signedOutReason = reason;
    showSignIn(reason);
    announce(reason === 'locked' ? S.signin.locked : S.signin.signedOut);
  });

  async function begin(): Promise<void> {
    const me = await restore();
    if (!me) return showSignIn(signedOutReason);
    signedOutReason = null;
    sessionLive = true;
    shell.root.querySelector('.frame')?.classList.remove('no-nav');
    shell.mountAuthed();
    registerRoutes();
    location.hash = location.hash && location.hash !== '#/signin' ? location.hash : '#/';
    start(shell.outlet, {
      notFound: () => ({
        title: 'Not found',
        node: h(
          'div',
          { class: 'stack' },
          h('h1', { id: 'page-title', tabindex: '-1' }, S.errors.notFound),
          h('a', { href: '#/' }, 'Go to the start'),
        ),
      }),
      after: (path) => {
        shell.setActive(path);
        const heading = document.getElementById('page-title');
        (heading ?? shell.outlet).focus();
        window.scrollTo(0, 0);
      },
    });
  }

  const wrap =
    (fn: (q: URLSearchParams, p: Record<string, string>) => Promise<RenderResult>) =>
    async (c: {
      query: URLSearchParams;
      params: Record<string, string>;
    }): Promise<RenderResult | null> => {
      try {
        return await fn(c.query, c.params);
      } catch (e) {
        // The session ended while loading: the sign-in page is already showing, so leave it alone.
        if (e instanceof ApiError && e.status === 401) return null;
        return {
          title: 'Problem',
          node: h(
            'div',
            { class: 'stack' },
            h('h1', { id: 'page-title', tabindex: '-1' }, S.errors.loadFailed),
            notice('bad', null, e instanceof Error ? e.message : S.errors.loadFailedHint),
            h(
              'button',
              { class: 'btn', type: 'button', onclick: () => location.reload() },
              S.common.retry,
            ),
          ),
        };
      }
    };

  let registered = false;
  const isTenant = () => current()?.user.role === 'tenant';
  const denied = (): RenderResult => ({
    title: 'Not allowed',
    node: h(
      'div',
      { class: 'stack' },
      h('h1', { id: 'page-title', tabindex: '-1' }, S.errors.forbidden),
      h('a', { href: '#/' }, 'Go to the start'),
    ),
  });
  function registerRoutes(): void {
    if (registered) return;
    registered = true;
    const staff = (
      fn: (q: URLSearchParams, p: Record<string, string>) => Promise<RenderResult> | RenderResult,
    ) => wrap(async (q, p) => (isTenant() ? denied() : await fn(q, p)));
    const tenantOnly = (
      fn: (q: URLSearchParams, p: Record<string, string>) => Promise<RenderResult>,
    ) => wrap(async (q, p) => (isTenant() ? await fn(q, p) : denied()));
    const manager = (
      fn: (q: URLSearchParams, p: Record<string, string>) => Promise<RenderResult> | RenderResult,
    ) =>
      wrap(async (q, p) =>
        current()?.user.role === 'owner' || current()?.user.role === 'agent'
          ? await fn(q, p)
          : denied(),
      );
    route(
      '/',
      wrap((q) => (isTenant() ? tenantHome() : overviewPage(q))),
    );
    route(
      '/collect',
      staff((q) => collectPage(q)),
    );
    route(
      '/lease/:id',
      wrap((_q, p) => leasePage(Number(p.id))),
    );
    route(
      '/money',
      staff((q) => moneyPage(q, demo)),
    );
    route(
      '/billing',
      manager((q) => billingPage(q)),
    );
    route(
      '/reports',
      manager((q) => reportsPage(q)),
    );
    route(
      '/leases',
      manager(() => leasesPage()),
    );
    route(
      '/setup',
      manager((q) => setupPage(q)),
    );
    route(
      '/audit',
      manager((q) => recordsPage(q)),
    );
    route(
      '/more',
      staff(() => morePage()),
    );
    route(
      '/receipt/:id',
      wrap((_q, p) => receiptPage(Number(p.id))),
    );
    route(
      '/pay/:id',
      tenantOnly((_q, p) => payPage(Number(p.id))),
    );
    route(
      '/statements',
      tenantOnly(() => statementsPage()),
    );
    route(
      '/statement/:id',
      wrap((_q, p) => statementPage(Number(p.id))),
    );
  }

  real = await demoReady;
  if (await restore()) {
    boot?.remove();
    await begin();
  } else if (boot?.isConnected) {
    boot.remove();
    showSignIn(null, false);
  }

  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    // The page may have finished loading while the demo database was starting, so do not wait for a `load` that already happened.
    const register = () =>
      navigator.serviceWorker
        .register(`${import.meta.env.BASE_URL}sw.js`)
        .then((registration) =>
          watchForUpdate(navigator.serviceWorker, registration, () => showUpdateBanner(document)),
        )
        .catch(() => undefined);
    if (document.readyState === 'complete') void register();
    else window.addEventListener('load', () => void register());
  }
}

main().catch((err: unknown) => {
  console.error(err);
  const message = `The demo could not start in this browser (${err instanceof Error ? err.message : 'unknown error'}). It needs a recent browser with WebAssembly. Try a private window if storage is blocked.`;
  const box = h(
    'div',
    { class: 'boot', role: 'alert' },
    h('h1', null, 'Kodi'),
    h('p', null, message),
  );
  mount.replaceChildren(box);
  boot?.remove();
});
