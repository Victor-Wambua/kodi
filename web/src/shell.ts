import type { Role } from '../../shared/permissions.ts';
import type { Demo } from './runtime/runtime.ts';
import { S } from './strings.ts';
import { announce, mountLive } from './lib/announce.ts';
import { button, confirmDialog } from './lib/components.ts';
import { h } from './lib/dom.ts';
import { parseHash } from './lib/router.ts';
import { current, signOut } from './lib/session.ts';

interface NavItem {
  href: string;
  label: string;
  /** Shown in the phone bottom bar. The rest sit under More. */
  primary?: boolean;
  group?: 'work' | 'manage';
  match?: (path: string) => boolean;
}

const STAFF: NavItem[] = [
  { href: '/', label: S.nav.overview, primary: true, group: 'work', match: (p) => p === '/' },
  {
    href: '/collect',
    label: S.nav.collect,
    primary: true,
    group: 'work',
    match: (p) => p.startsWith('/collect') || p.startsWith('/lease/'),
  },
  {
    href: '/money',
    label: S.nav.money,
    primary: true,
    group: 'work',
    match: (p) => p.startsWith('/money'),
  },
  {
    href: '/billing',
    label: S.nav.billing,
    primary: true,
    group: 'work',
    match: (p) => p.startsWith('/billing'),
  },
  { href: '/leases', label: S.nav.leases, group: 'manage', match: (p) => p.startsWith('/leases') },
  {
    href: '/reports',
    label: S.nav.reports,
    group: 'manage',
    match: (p) => p.startsWith('/reports'),
  },
  { href: '/setup', label: S.nav.setup, group: 'manage', match: (p) => p.startsWith('/setup') },
  { href: '/audit', label: S.nav.audit, group: 'manage', match: (p) => p.startsWith('/audit') },
];

const CARETAKER: NavItem[] = [
  { href: '/', label: S.nav.overview, primary: true, group: 'work', match: (p) => p === '/' },
  {
    href: '/money',
    label: 'Record cash',
    primary: true,
    group: 'work',
    match: (p) => p.startsWith('/money'),
  },
  {
    href: '/collect',
    label: S.nav.collect,
    primary: true,
    group: 'work',
    match: (p) => p.startsWith('/collect') || p.startsWith('/lease/'),
  },
];

const TENANT: NavItem[] = [
  { href: '/', label: S.nav.home, primary: true, match: (p) => p === '/' || p.startsWith('/pay') },
  {
    href: '/statements',
    label: S.nav.statement,
    primary: true,
    match: (p) => p.startsWith('/statement'),
  },
];

export const navFor = (r: Role): NavItem[] =>
  r === 'tenant' ? TENANT : r === 'caretaker' ? CARETAKER : STAFF;

export interface Shell {
  root: HTMLElement;
  outlet: HTMLElement;
  setActive: (path: string) => void;
  mountAuthed: () => void;
}

export function buildShell(demo: Demo, onSignedOut: () => void): Shell {
  const root = h('div', { class: 'app' });
  const outlet = h('main', { id: 'main', tabindex: '-1' });
  const nav = h('nav', { class: 'nav no-print', 'aria-label': S.nav.label });
  const who = h('div', { class: 'who' });
  const frame = h('div', { class: 'frame' }, nav, outlet);

  const tryPanel = h(
    'div',
    { id: 'try-panel', class: 'try-panel', hidden: true },
    h('ol', null, ...S.demo.steps.map((s) => h('li', null, s))),
  );
  const tryToggle = h(
    'button',
    {
      type: 'button',
      class: 'btn btn--small',
      'aria-expanded': 'false',
      'aria-controls': 'try-panel',
      onclick: () => {
        const open = tryToggle.getAttribute('aria-expanded') !== 'true';
        tryToggle.setAttribute('aria-expanded', String(open));
        tryPanel.hidden = !open;
      },
    },
    S.demo.tryTitle,
  );

  const demoBar = h(
    'aside',
    { class: 'demo-bar no-print', 'aria-label': 'About this demo' },
    h(
      'div',
      { class: 'cluster' },
      h('p', null, h('strong', null, 'Demo. '), S.demo.statement),
      h(
        'div',
        { class: 'cluster' },
        tryToggle,
        button(S.demo.reset, {
          small: true,
          onclick: () =>
            confirmDialog(
              S.demo.resetConfirmTitle,
              [h('p', null, S.demo.resetConfirmBody)],
              S.demo.reset,
              () => demo.reset(),
              true,
            ),
        }),
        h('a', { href: 'https://github.com/Victor-Wambua/kodi' }, S.footer.source),
      ),
    ),
    tryPanel,
  );

  const top = h(
    'header',
    { class: 'top' },
    h('a', { class: 'wordmark', href: '#/' }, 'Kod', h('span', null, 'i')),
    who,
  );
  const foot = h(
    'footer',
    { class: 'foot' },
    h('p', null, S.footer.line),
    h('p', null, S.footer.privacy),
    h('p', { class: 'no-print' }, h('span', { id: 'persist-note' }, '')),
  );

  root.append(
    h(
      'a',
      {
        class: 'skip',
        href: '#main',
        onclick: (e: Event) => {
          e.preventDefault();
          outlet.focus();
        },
      },
      'Skip to content',
    ),
    demoBar,
    top,
    frame,
    foot,
  );
  mountLive(root);

  const note = foot.querySelector('#persist-note') as HTMLElement;
  const updateNote = () => {
    note.textContent = demo.persistence() === 'memory' ? S.demo.notSaved : '';
  };
  setInterval(updateNote, 4000);

  // The phone navigation bar can grow (large text wraps its items), so the page keeps clear of it by its real height.
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      const fixed = getComputedStyle(nav).position === 'fixed';
      document.documentElement.style.setProperty(
        '--nav-h',
        fixed ? `${nav.offsetHeight}px` : '0px',
      );
    }).observe(nav);
  }

  function mountAuthed(): void {
    const me = current();
    if (!me) return;
    who.replaceChildren(
      h('span', null, h('strong', null, me.user.name), ' · ', S.roles[me.user.role]),
      button(S.top.signOut, {
        small: true,
        onclick: async () => {
          await signOut();
          announce('Signed out.');
          onSignedOut();
        },
      }),
    );
    const items = navFor(me.user.role);
    const primary = items.filter((i) => i.primary);
    const more = items.filter((i) => !i.primary);
    const groups = me.user.role === 'owner' || me.user.role === 'agent';
    const li = (i: NavItem, cls = '') =>
      h('li', { class: cls }, h('a', { href: `#${i.href}`, 'data-path': i.href }, i.label));
    const list = h('ul', null);
    for (const i of primary) list.append(li(i));
    if (more.length) {
      list.append(li({ href: '/more', label: S.nav.more }, 'more-only'));
      if (groups)
        list.append(h('li', { class: 'nav-group', 'aria-hidden': 'true' }, S.nav.group.manage));
      for (const i of more) list.append(li(i, 'desktop-only'));
    }
    // On desktop the "More" entry is replaced by the full list; on phones the extra items live on the More page.
    nav.replaceChildren(list);
  }

  function setActive(path: string): void {
    const me = current();
    if (!me) return;
    const items = [
      ...navFor(me.user.role),
      { href: '/more', label: S.nav.more, match: (p: string) => p === '/more' } as NavItem,
    ];
    for (const a of nav.querySelectorAll('a')) {
      const href = a.getAttribute('data-path') ?? '';
      const item = items.find((i) => i.href === href);
      const active = item?.match ? item.match(path) : parseHash().path === href;
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }

  return { root, outlet, setActive, mountAuthed };
}
