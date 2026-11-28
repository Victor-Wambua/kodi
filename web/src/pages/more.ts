import { h } from '../lib/dom.ts';
import { pageHead } from '../lib/components.ts';
import type { RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

/** On a phone only the four main sections fit in the bottom bar; the rest are reached from here. */
export function morePage(): RenderResult {
  const items: [string, string, string][] = [
    ['/leases', S.nav.leases, 'Leases ending, vacant units, deposits held.'],
    ['/reports', S.nav.reports, 'Collected, commission, expenses and net, per property and month.'],
    ['/setup', S.nav.setup, 'Properties, units, tenants and new leases.'],
    ['/audit', S.nav.audit, 'Activity log, books check and people.'],
  ];
  return {
    title: S.more.title,
    node: h(
      'div',
      { class: 'stack' },
      pageHead(S.more.title, S.more.lead),
      h(
        'ul',
        { class: 'attention' },
        ...items.map(([href, label, hint]) =>
          h(
            'li',
            null,
            h('div', null, h('strong', null, label), h('p', { class: 'muted' }, hint)),
            h('a', { class: 'btn btn--small', href: `#${href}` }, S.common.open),
          ),
        ),
      ),
    ),
  };
}
