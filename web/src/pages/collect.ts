import type { ArrearsRow } from '../../../server/domain/reports.ts';
import { dueSoonDraft, overdueDraft } from '../../../shared/reminder.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  ageingStrip,
  button,
  copyText,
  dataTable,
  empty,
  notice,
  openDialog,
  pageHead,
  propertyFilter,
  sectionTitle,
  status,
  type PropertyOption,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatKes, relativeDays } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { current } from '../lib/session.ts';
import { S } from '../strings.ts';
import { emptyAgeing, addAgeing } from '../../../shared/ageing.ts';
import { nairobiDate } from '../../../shared/time.ts';

export function reminderDialog(r: ArrearsRow, kind: 'due' | 'overdue'): void {
  const me = current();
  const input = {
    tenantName: r.tenantName,
    unitCode: r.unitCode,
    propertyName: r.propertyName,
    amountKes:
      kind === 'due'
        ? (r.dueSoon?.amountKes ?? r.ageing.total)
        : (r.pastDue?.amountKes ?? r.ageing.total),
    dueDate:
      kind === 'due'
        ? (r.dueSoon?.dueDate ?? r.oldestDueDate ?? '')
        : (r.pastDue?.oldestDueDate ?? r.oldestDueDate ?? ''),
    payHow: S.collect.payHow(r.unitCode),
    senderName: me?.user.name.replace(/ \(demo\)$/, '') ?? S.collect.sender,
  };
  const text = kind === 'due' ? dueSoonDraft(input) : overdueDraft(input);
  openDialog(S.collect.reminderTitle(`${r.unitCode}, ${r.tenantName}`), (close) => {
    const area = h('textarea', { 'aria-label': 'Reminder text', rows: 11 });
    area.value = text;
    return [
      h('p', { class: 'muted' }, S.collect.reminderIntro),
      area,
      notice('info', null, S.common.notSent),
      h(
        'div',
        { class: 'dialog-actions' },
        button(S.common.close, { onclick: close }),
        'share' in navigator
          ? button(S.common.share, {
              onclick: () => void navigator.share({ text: area.value }).catch(() => undefined),
            })
          : null,
        button(S.common.copy, {
          kind: 'primary',
          onclick: async () =>
            toast(
              (await copyText(area.value))
                ? S.common.copied
                : 'Select the text and copy it by hand.',
            ),
        }),
      ),
    ];
  });
}

export async function collectPage(query: URLSearchParams): Promise<RenderResult> {
  const propertyId = query.get('property') ?? '';
  const [properties, rows] = await Promise.all([
    api.get<PropertyOption[]>('/api/properties'),
    api.get<ArrearsRow[]>(`/api/arrears${propertyId ? `?propertyId=${propertyId}` : ''}`),
  ]);
  const total = rows.reduce((a, r) => addAgeing(a, r.ageing), emptyAgeing());
  const overdue = rows.filter((r) => r.overdueKes > 0);
  const soon = rows.filter((r) => r.dueSoon !== null);
  const canOpen = true;

  const rowActions = (r: ArrearsRow, kind: 'due' | 'overdue') =>
    h(
      'div',
      { class: 'cluster' },
      canOpen
        ? h(
            'a',
            {
              class: 'btn btn--small',
              href: `#/lease/${r.leaseId}`,
              'aria-label': `${S.collect.openLease} ${r.unitCode}`,
            },
            S.collect.openLease,
          )
        : null,
      current()?.user.role === 'caretaker'
        ? null
        : button(S.collect.reminder, {
            small: true,
            ariaLabel: `${S.collect.reminder}: ${r.unitCode}`,
            onclick: () => reminderDialog(r, kind),
          }),
    );

  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(S.collect.title, S.collect.lead, propertyFilter(properties, propertyId, '/collect')),
    rows.length ? ageingStrip(total) : null,
    h(
      'section',
      { class: 'stack' },
      sectionTitle(S.collect.owesTitle),
      overdue.length === 0
        ? empty(S.collect.none, S.collect.noneHint)
        : dataTable({
            wide: true,
            caption: S.collect.caption,
            hideCaption: true,
            rows: overdue,
            columns: [
              {
                label: S.collect.col.unit,
                rowHeader: true,
                cell: (r) => h('strong', null, r.unitCode),
              },
              {
                label: S.collect.col.tenant,
                cell: (r) =>
                  h(
                    'span',
                    null,
                    r.tenantName,
                    r.planActive ? h('br') : null,
                    r.planActive ? status('info', S.collect.plan) : null,
                  ),
              },
              { label: S.collect.col.overdue, num: true, cell: (r) => formatKes(r.overdueKes) },
              { label: S.collect.col.owed, num: true, cell: (r) => formatKes(r.ageing.total) },
              {
                label: S.collect.col.oldest,
                cell: (r) =>
                  r.oldestDueDate
                    ? h(
                        'span',
                        null,
                        formatDate(r.oldestDueDate),
                        h('br'),
                        h('small', { class: 'muted' }, relativeDays(r.daysOverdue)),
                      )
                    : '',
              },
              {
                label: S.collect.col.lastPaid,
                cell: (r) =>
                  r.lastPaymentAt ? formatDate(nairobiDate(r.lastPaymentAt)) : S.collect.never,
              },
              {
                label: S.collect.col.actions,
                cardLabel: '',
                cell: (r) => rowActions(r, 'overdue'),
              },
            ],
          }),
    ),
    soon.length
      ? h(
          'section',
          { class: 'stack' },
          sectionTitle(S.collect.dueSoonTitle),
          dataTable({
            caption: S.collect.dueSoonTitle,
            hideCaption: true,
            rows: soon,
            columns: [
              {
                label: S.collect.col.unit,
                rowHeader: true,
                cell: (r) => h('strong', null, r.unitCode),
              },
              { label: S.collect.col.tenant, cell: (r) => r.tenantName },
              {
                label: S.collect.col.owed,
                num: true,
                cell: (r) => formatKes(r.dueSoon?.amountKes ?? 0),
              },
              {
                label: S.collect.col.oldest,
                cell: (r) => S.collect.dueIn(formatDate(r.dueSoon?.dueDate ?? '')),
              },
              { label: S.collect.col.actions, cardLabel: '', cell: (r) => rowActions(r, 'due') },
            ],
          }),
        )
      : null,
  );
  return { title: S.collect.title, node };
}
