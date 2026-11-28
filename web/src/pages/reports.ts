import type { OwnerStatement } from '../../../server/domain/reports.ts';
import { parseKes, roundDiv } from '../../../shared/money.ts';
import { addMonths, currentPeriod, nairobiDate } from '../../../shared/time.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  button,
  buildForm,
  confirmDialog,
  dataTable,
  empty,
  notice,
  openDialog,
  pageHead,
  sectionTitle,
  type PropertyOption,
} from '../lib/components.ts';
import { h, nextId } from '../lib/dom.ts';
import { formatDate, formatKes, formatPeriod, METHOD_LABEL } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const R = S.reports;

function expenseDialog(propertyId: number): void {
  const f = R.expenseForm;
  openDialog(R.addExpense, (close) => [
    buildForm({
      name: 'Add an expense',
      fields: [
        {
          name: 'spentOn',
          label: f.date,
          kind: 'date',
          required: true,
          value: nairobiDate(Date.now()),
        },
        {
          name: 'category',
          label: f.category,
          kind: 'select',
          required: true,
          value: 'repairs',
          options: Object.entries(f.cats).map(([value, label]) => ({ value, label })),
        },
        {
          name: 'description',
          label: f.description,
          required: true,
          maxlength: 160,
          validate: (v) => (v.length < 3 ? 'Say what it was for, in at least 3 characters.' : null),
        },
        { name: 'amountKes', label: f.amount, kind: 'kes', required: true, min: 1 },
        { name: 'receiptText', label: f.receipt, hint: f.receiptHint, maxlength: 300 },
      ],
      submitLabel: R.addExpense,
      cancel: { label: S.common.cancel, onclick: close },
      onSubmit: async (v, key) => {
        await api.post(
          '/api/expenses',
          {
            propertyId,
            spentOn: v.spentOn,
            category: v.category,
            description: v.description,
            receiptText: v.receiptText,
            amountKes: parseKes(v.amountKes as string),
          },
          key,
        );
        close();
        toast(f.saved);
        refresh();
      },
    }).el,
  ]);
}

export async function reportsPage(query: URLSearchParams): Promise<RenderResult> {
  const properties = await api.get<PropertyOption[]>('/api/properties');
  if (properties.length === 0)
    return {
      title: R.title,
      node: h('div', { class: 'stack' }, pageHead(R.title, R.lead), empty('Add a property first.')),
    };
  const propertyId = Number(query.get('property') ?? properties[0]?.id);
  const period = query.get('month') ?? addMonths(currentPeriod(Date.now()), -1);
  const s = await api.get<OwnerStatement>(
    `/api/owner-statement?propertyId=${propertyId}&period=${period}`,
  );
  const ended = period < currentPeriod(Date.now());
  const pid = nextId('rp');
  const mid = nextId('rm');

  const picker = h(
    'form',
    { class: 'form-row no-print', onsubmit: (e: Event) => e.preventDefault() },
    h(
      'div',
      { class: 'field' },
      h('label', { for: pid }, R.property),
      h(
        'select',
        {
          id: pid,
          onchange: (e: Event) =>
            (location.hash = `/reports?property=${(e.target as HTMLSelectElement).value}&month=${period}`),
        },
        ...properties.map((p) =>
          h('option', { value: String(p.id), selected: p.id === propertyId }, p.name),
        ),
      ),
    ),
    h(
      'div',
      { class: 'field' },
      h('label', { for: mid }, R.month),
      h('input', {
        id: mid,
        type: 'month',
        value: period,
        max: currentPeriod(Date.now()),
        onchange: (e: Event) =>
          (e.target as HTMLInputElement).value
            ? (location.hash = `/reports?property=${propertyId}&month=${(e.target as HTMLInputElement).value}`)
            : undefined,
      }),
    ),
  );

  const closeButton =
    allowed('statement.close') && !s.closed
      ? button(R.close, {
          kind: 'primary',
          disabled: !ended,
          onclick: () =>
            confirmDialog(
              R.closeConfirmTitle,
              [h('p', null, R.closeConfirmBody(formatKes(s.netKes), formatKes(s.commissionKes)))],
              R.close,
              async () => {
                await api.post('/api/owner-statement/close', { propertyId, period });
                toast(R.closeDone);
                refresh();
              },
            ),
        })
      : null;

  const preview = roundDiv(s.collectedKes * s.commissionBp, 10_000);
  void preview;
  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      R.title,
      R.lead,
      h(
        'button',
        { class: 'btn no-print', type: 'button', onclick: () => window.print() },
        R.print,
      ),
    ),
    picker,
    h(
      'div',
      { class: 'print-only' },
      h('h2', null, R.forOwner(s.propertyName, formatPeriod(period))),
    ),
    s.closed
      ? notice('ok', R.closedTitle, R.closedBody(formatDate(s.closed.remittedOn)))
      : notice('info', R.openTitle, R.openBody),
    h(
      'section',
      { class: 'stack' },
      h('h2', { id: 'os-h' }, `${s.propertyName}, ${formatPeriod(period)}`),
      dataTable({
        caption: R.title,
        hideCaption: true,
        rows: [
          { k: R.collected, v: s.collectedKes, strong: false },
          { k: R.commission(s.commissionBp), v: -s.commissionKes, strong: false },
          { k: R.expenses, v: -s.expensesKes, strong: false },
          { k: R.net, v: s.netKes, strong: true },
        ],
        columns: [
          {
            label: 'Line',
            rowHeader: true,
            cell: (r) => (r.strong ? h('strong', null, r.k) : r.k),
          },
          {
            label: R.col.amount,
            num: true,
            cell: (r) => (r.strong ? h('strong', null, formatKes(r.v)) : formatKes(r.v)),
          },
        ],
      }),
      h(
        'p',
        { class: 'muted' },
        `${R.billed}: ${formatKes(s.billedKes)}. ${R.depositsIn}: ${formatKes(s.depositsReceivedKes)}.`,
      ),
      h('p', { class: 'hint' }, R.note),
      closeButton
        ? h(
            'div',
            { class: 'cluster no-print' },
            closeButton,
            !ended ? h('span', { class: 'muted' }, R.canCloseAfter) : null,
          )
        : null,
    ),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(R.method),
      s.collectedByMethod.length
        ? dataTable({
            caption: R.methodCaption,
            hideCaption: true,
            rows: s.collectedByMethod,
            columns: [
              {
                label: R.col.how,
                rowHeader: true,
                cell: (r) => METHOD_LABEL[r.method] ?? r.method,
              },
              { label: R.col.amount, num: true, cell: (r) => formatKes(r.amountKes) },
            ],
          })
        : empty('No money came in this month.'),
    ),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(
        R.expenses,
        allowed('expense.record') && !s.closed
          ? button(R.addExpense, { small: true, onclick: () => expenseDialog(propertyId) })
          : null,
      ),
      s.expenses.length
        ? dataTable({
            caption: R.expenseCaption,
            hideCaption: true,
            rows: s.expenses,
            columns: [
              { label: R.col.date, rowHeader: true, cell: (e) => formatDate(e.spentOn) },
              {
                label: R.col.category,
                cell: (e) =>
                  R.expenseForm.cats[e.category as keyof typeof R.expenseForm.cats] ?? e.category,
              },
              { label: R.col.what, cell: (e) => e.description },
              { label: R.col.receipt, cell: (e) => e.receiptText || '' },
              { label: R.col.amount, num: true, cell: (e) => formatKes(e.amountKes) },
            ],
          })
        : empty(R.noExpenses),
    ),
  );
  return { title: R.title, node };
}
