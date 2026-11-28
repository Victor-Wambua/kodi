import type { Overview } from '../../../server/domain/reports.ts';
import { api } from '../lib/api.ts';
import {
  ageingStrip,
  dataTable,
  empty,
  linkButton,
  notice,
  pageHead,
  propertyFilter,
  sectionTitle,
  type PropertyOption,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatKes, formatPeriod, plural } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { allowed, current } from '../lib/session.ts';
import { S } from '../strings.ts';

const O = S.overview;

export async function overviewPage(query: URLSearchParams): Promise<RenderResult> {
  const propertyId = query.get('property') ?? '';
  const properties = await api.get<PropertyOption[]>('/api/properties');
  const o = await api.get<Overview>(
    `/api/overview${propertyId ? `?propertyId=${propertyId}` : ''}`,
  );
  const me = current();
  const collectedPct =
    o.billedThisMonthKes > 0
      ? Math.round((o.collectedThisMonthKes / o.billedThisMonthKes) * 100)
      : null;
  const title = me?.user.role === 'caretaker' ? O.titleCaretaker : O.title;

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
  if (allowed('billing.run') && o.leasesToInvoice > 0) {
    add(
      `${plural(o.leasesToInvoice, 'lease')} not yet invoiced for ${formatPeriod(o.period)}.`,
      '/billing',
      O.action.runMonth,
    );
  }
  if (allowed('exception.resolve') && o.openExceptions > 0) {
    add(
      `${plural(o.openExceptions, 'payment')} waiting for a person to match.`,
      '/money?tab=exceptions',
      O.action.openQueue,
    );
  }
  if (o.dueSoon > 0)
    add(
      `${plural(o.dueSoon, 'tenant')} with rent due in the next 3 days.`,
      '/collect',
      O.action.seeWho,
    );
  if (o.expiringLeases > 0)
    add(
      `${plural(o.expiringLeases, 'lease')} ending within 60 days.`,
      '/leases',
      O.action.seeLeases,
    );
  if (o.units.vacant > 0)
    add(`${plural(o.units.vacant, 'unit')} vacant.`, '/leases', O.action.seeVacancies);

  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      title,
      `${formatDate(o.today)}. ${O.lead}`,
      propertyFilter(properties, propertyId, '/'),
    ),
    h(
      'dl',
      { class: 'glance' },
      h(
        'div',
        null,
        h('dt', null, O.billed(formatPeriod(o.period))),
        h('dd', null, formatKes(o.billedThisMonthKes)),
      ),
      h(
        'div',
        null,
        h('dt', null, O.collected),
        h(
          'dd',
          null,
          formatKes(o.collectedThisMonthKes),
          collectedPct !== null ? h('small', { class: 'muted' }, O.ofBilled(collectedPct)) : null,
        ),
      ),
      h(
        'div',
        null,
        h('dt', null, O.overdue),
        h(
          'dd',
          null,
          formatKes(o.overdueKes),
          h('small', { class: 'muted' }, plural(o.tenantsInArrears, 'tenant')),
        ),
      ),
    ),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(O.ageing, h('a', { href: '#/collect' }, O.collectionList)),
      o.ageing.total === 0 ? empty(O.nobodyOwes) : ageingStrip(o.ageing),
    ),
    o.byProperty.length > 1
      ? h(
          'section',
          { class: 'stack' },
          sectionTitle(O.byProperty),
          dataTable({
            caption: O.byProperty,
            hideCaption: true,
            wide: true,
            rows: o.byProperty,
            columns: [
              { label: O.col.property, rowHeader: true, cell: (r) => r.propertyName },
              { label: 'Not yet due', num: true, cell: (r) => formatKes(r.ageing.current) },
              { label: '1 to 30 days', num: true, cell: (r) => formatKes(r.ageing.d1_30) },
              { label: '31 to 60', num: true, cell: (r) => formatKes(r.ageing.d31_60) },
              { label: '61 to 90', num: true, cell: (r) => formatKes(r.ageing.d61_90) },
              { label: 'Over 90', num: true, cell: (r) => formatKes(r.ageing.d90_plus) },
              { label: O.col.total, num: true, cell: (r) => formatKes(r.ageing.total) },
            ],
          }),
        )
      : null,
    h(
      'section',
      { class: 'stack' },
      sectionTitle(O.needs),
      attention.length
        ? h('ul', { class: 'attention' }, ...attention)
        : notice('ok', O.nothingWaiting),
    ),
    h('p', { class: 'muted' }, O.occupied(o.units.occupied, o.units.total)),
    me?.user.role === 'caretaker'
      ? h('p', null, linkButton(O.recordCash, '#/money', 'primary'))
      : null,
  );
  return { title, node };
}
