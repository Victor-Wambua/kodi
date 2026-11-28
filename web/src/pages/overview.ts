import type { Overview } from '../../../server/domain/reports.ts';
import { api } from '../lib/api.ts';
import {
  ageingStrip,
  dataTable,
  empty,
  linkButton,
  notice,
  pageHead,
  sectionTitle,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatKes, formatPeriod, formatDate, plural } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { allowed, current } from '../lib/session.ts';

interface PropertyRow {
  id: number;
  name: string;
}

export async function overviewPage(query: URLSearchParams): Promise<RenderResult> {
  const propertyId = query.get('property') ?? '';
  const properties = await api.get<PropertyRow[]>('/api/properties');
  const o = await api.get<Overview>(
    `/api/overview${propertyId ? `?propertyId=${propertyId}` : ''}`,
  );
  const me = current();
  const collectedPct =
    o.billedThisMonthKes > 0
      ? Math.round((o.collectedThisMonthKes / o.billedThisMonthKes) * 100)
      : null;

  const filter =
    properties.length > 1
      ? h(
          'form',
          {
            class: 'cluster no-print',
            onchange: (e: Event) => {
              const v = (e.target as HTMLSelectElement).value;
              location.hash = v ? `/?property=${v}` : '/';
            },
          },
          h('label', { for: 'property-filter' }, 'Property'),
          h(
            'select',
            { id: 'property-filter', style: undefined },
            h('option', { value: '' }, 'All properties'),
            ...properties.map((p) =>
              h('option', { value: String(p.id), selected: String(p.id) === propertyId }, p.name),
            ),
          ),
        )
      : null;

  const attention: HTMLElement[] = [];
  const add = (text: string, href: string, label: string) =>
    attention.push(
      h(
        'li',
        null,
        h('span', null, text),
        h('a', { href: `#${href}`, class: 'btn btn--small' }, label),
      ),
    );
  if (allowed('billing.run') && o.leasesToInvoice > 0)
    add(
      `${plural(o.leasesToInvoice, 'lease')} not yet invoiced for ${formatPeriod(o.period)}.`,
      '/billing',
      'Run the month',
    );
  if (allowed('exception.resolve') && o.openExceptions > 0)
    add(
      `${plural(o.openExceptions, 'payment')} waiting for a person to match.`,
      '/money?tab=exceptions',
      'Open the queue',
    );
  if (o.dueSoon > 0)
    add(`${plural(o.dueSoon, 'tenant')} with rent due in the next 3 days.`, '/collect', 'See who');
  if (o.expiringLeases > 0)
    add(`${plural(o.expiringLeases, 'lease')} ending within 60 days.`, '/leases', 'See leases');
  if (o.units.vacant > 0)
    add(`${plural(o.units.vacant, 'unit')} vacant.`, '/leases', 'See vacancies');

  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      me?.user.role === 'caretaker' ? 'Your properties' : 'Overview',
      `${formatDate(o.today)}. Figures are in Kenyan shillings.`,
      filter,
    ),
    h(
      'dl',
      { class: 'glance' },
      h(
        'div',
        null,
        h('dt', null, `Billed for ${formatPeriod(o.period)}`),
        h('dd', null, formatKes(o.billedThisMonthKes)),
      ),
      h(
        'div',
        null,
        h('dt', null, 'Collected this month'),
        h(
          'dd',
          null,
          formatKes(o.collectedThisMonthKes),
          collectedPct !== null
            ? h('small', { class: 'muted' }, ` ${collectedPct}% of billed`)
            : null,
        ),
      ),
      h(
        'div',
        null,
        h('dt', null, 'Overdue now'),
        h(
          'dd',
          null,
          formatKes(o.overdueKes),
          h('small', { class: 'muted' }, ` ${plural(o.tenantsInArrears, 'tenant')}`),
        ),
      ),
    ),
    h(
      'section',
      { class: 'stack' },
      sectionTitle('Arrears ageing', h('a', { href: '#/collect' }, 'Collection list')),
      o.ageing.total === 0 ? empty('Nobody owes anything right now.') : ageingStrip(o.ageing),
    ),
    o.byProperty.length > 1
      ? h(
          'section',
          { class: 'stack' },
          sectionTitle('By property'),
          dataTable({
            caption: 'Money owed by property and how late it is',
            hideCaption: true,
            rows: o.byProperty,
            columns: [
              { label: 'Property', rowHeader: true, cell: (r) => r.propertyName },
              { label: 'Not yet due', num: true, cell: (r) => formatKes(r.ageing.current) },
              { label: '1 to 30 days', num: true, cell: (r) => formatKes(r.ageing.d1_30) },
              { label: '31 to 60', num: true, cell: (r) => formatKes(r.ageing.d31_60) },
              { label: '61 to 90', num: true, cell: (r) => formatKes(r.ageing.d61_90) },
              { label: 'Over 90', num: true, cell: (r) => formatKes(r.ageing.d90_plus) },
              { label: 'Total owed', num: true, cell: (r) => formatKes(r.ageing.total) },
            ],
          }),
        )
      : null,
    h(
      'section',
      { class: 'stack' },
      sectionTitle('Needs you'),
      attention.length
        ? h('ul', { class: 'attention' }, ...attention)
        : notice('ok', 'Nothing is waiting.'),
    ),
    h('p', { class: 'muted' }, `${o.units.occupied} of ${o.units.total} units occupied.`),
    me?.user.role === 'caretaker'
      ? h('p', null, linkButton('Record cash received', '#/money', 'primary'))
      : null,
  );
  return { title: 'Overview', node };
}
