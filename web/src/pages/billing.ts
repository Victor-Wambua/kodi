import type { RunPreview, RunResult } from '../../../server/domain/billing.ts';
import type { LateFeePreview, LateFeeResult } from '../../../server/domain/lateFees.ts';
import type { LeaseInfo } from '../../../server/domain/reports.ts';
import { parseKes } from '../../../shared/money.ts';
import { addDays, currentPeriod, nairobiDate } from '../../../shared/time.ts';
import { api, keyFor } from '../lib/api.ts';
import { announce, toast } from '../lib/announce.ts';
import {
  button,
  buildForm,
  confirmDialog,
  dataTable,
  empty,
  notice,
  pageHead,
  sectionTitle,
  type PropertyOption,
} from '../lib/components.ts';
import { h, nextId, replace } from '../lib/dom.ts';
import { formatDate, formatKes, formatPeriod } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const B = S.billing;

function tabs(active: string): HTMLElement {
  const items: [string, string][] = [
    ['run', B.tabs.run],
    ['charge', B.tabs.charge],
    ['fees', B.tabs.fees],
  ];
  return h(
    'nav',
    { class: 'tabs no-print', 'aria-label': B.title },
    ...items.map(([k, label]) =>
      h(
        'a',
        { href: `#/billing?tab=${k}`, ...(k === active ? { 'aria-current': 'page' } : {}) },
        label,
      ),
    ),
  );
}

async function runTab(): Promise<HTMLElement> {
  const properties = await api.get<PropertyOption[]>('/api/properties');
  const out = h('div', { class: 'stack', 'aria-live': 'polite' });
  const keys = new Map<string, string>();
  const periodId = nextId('period');
  const propId = nextId('prop');
  const period = h('input', {
    id: periodId,
    type: 'month',
    value: currentPeriod(Date.now()),
    max: currentPeriod(Date.now()),
    'aria-describedby': 'period-hint',
  });
  const prop = h(
    'select',
    { id: propId },
    h('option', { value: '' }, S.common.all),
    ...properties.map((p) => h('option', { value: String(p.id) }, p.name)),
  );

  const look = async () => {
    replace(out, h('p', null, S.common.loading));
    try {
      const pid = prop.value;
      const p = await api.get<RunPreview>(
        `/api/billing/preview?period=${period.value}${pid ? `&propertyId=${pid}` : ''}`,
      );
      if (p.items.length === 0)
        return replace(out, empty(B.run.nothing, B.run.nothingHint(p.alreadyInvoiced)));
      const go = button(B.run.confirm(p.items.length, formatKes(p.total)), {
        kind: 'primary',
        onclick: () =>
          confirmDialog(
            B.run.confirmTitle,
            [
              h('p', null, B.run.confirmBody),
              h('p', null, h('strong', null, B.run.confirm(p.items.length, formatKes(p.total)))),
            ],
            B.run.confirm(p.items.length, formatKes(p.total)),
            async () => {
              const body = {
                period: p.period,
                expectCount: p.items.length,
                expectTotal: p.total,
                ...(pid ? { propertyId: Number(pid) } : {}),
              };
              const r = await api.post<RunResult>(
                '/api/billing/run',
                body,
                keyFor(keys, 'run', body),
              );
              announce(B.run.done(r.invoices, formatKes(r.total)));
              toast(B.run.done(r.invoices, formatKes(r.total)));
              await look();
            },
          ),
      });
      replace(
        out,
        h('p', null, B.run.already(p.alreadyInvoiced)),
        dataTable({
          wide: true,
          caption: B.run.caption,
          hideCaption: true,
          rows: p.items,
          columns: [
            { label: B.run.col.unit, rowHeader: true, cell: (r) => h('strong', null, r.unitCode) },
            { label: B.run.col.tenant, cell: (r) => r.tenantName },
            {
              label: B.run.col.lines,
              cell: (r) =>
                h(
                  'div',
                  null,
                  h(
                    'ul',
                    null,
                    ...r.lines.map((l) => h('li', null, `${l.label}: ${formatKes(l.amount)}`)),
                  ),
                  r.days < r.daysInMonth
                    ? h('small', { class: 'muted' }, B.run.prorata(r.days, r.daysInMonth))
                    : null,
                ),
            },
            { label: B.run.col.due, cell: (r) => formatDate(r.dueDate) },
            {
              label: B.run.col.total,
              num: true,
              cell: (r) => h('strong', null, formatKes(r.total)),
            },
          ],
          footer: [
            h(
              'tr',
              { role: 'row' },
              h('td', { colspan: 4 }, `${formatPeriod(p.period)}`),
              h('td', { class: 'num', 'data-label': B.run.col.total }, formatKes(p.total)),
            ),
          ],
        }),
        h('div', { class: 'cluster no-print' }, go),
      );
    } catch (e) {
      replace(out, notice('bad', S.errors.loadFailed, e instanceof Error ? e.message : String(e)));
    }
  };

  return h(
    'div',
    { class: 'stack' },
    h(
      'div',
      { class: 'form' },
      h(
        'div',
        { class: 'form-row' },
        h(
          'div',
          { class: 'field' },
          h('label', { for: periodId }, B.run.period),
          h('p', { class: 'hint', id: 'period-hint' }, B.run.periodHint),
          period,
        ),
        properties.length > 1
          ? h('div', { class: 'field' }, h('label', { for: propId }, B.run.property), prop)
          : null,
      ),
      h('div', null, button(B.run.look, { kind: 'primary', onclick: look })),
    ),
    out,
  );
}

async function chargeTab(): Promise<HTMLElement> {
  const leases = (await api.get<LeaseInfo[]>('/api/leases')).filter((l) => l.status === 'active');
  const select = h(
    'select',
    { id: nextId('lease') },
    ...leases.map((l) =>
      h('option', { value: String(l.leaseId) }, `${l.unitCode} · ${l.tenantName}`),
    ),
  );
  const done = h('div', { 'aria-live': 'polite' });
  const form = buildForm({
    name: 'Add a charge',
    fields: [
      {
        name: 'kind',
        label: S.lease.form.chargeKind,
        kind: 'select',
        required: true,
        value: 'water',
        options: [
          { value: 'water', label: S.lease.form.water },
          { value: 'service', label: S.lease.form.service },
          { value: 'other', label: S.lease.form.other },
        ],
      },
      {
        name: 'label',
        label: S.lease.form.chargeLabel,
        required: true,
        hint: S.lease.form.chargeLabelHint,
        maxlength: 80,
      },
      { name: 'amountKes', label: 'Amount', kind: 'kes', required: true, min: 1 },
      {
        name: 'period',
        label: S.lease.form.period,
        kind: 'month',
        required: true,
        value: currentPeriod(Date.now()),
      },
      {
        name: 'dueDate',
        label: S.lease.form.dueDate,
        kind: 'date',
        required: true,
        value: addDays(nairobiDate(Date.now()), 7),
      },
    ],
    submitLabel: B.charge.submit,
    onSubmit: async (v, key) => {
      if (!select.value) throw new Error('Choose a unit first.');
      await api.post(
        '/api/charges',
        {
          leaseId: Number(select.value),
          kind: v.kind,
          label: v.label,
          period: v.period,
          amountKes: parseKes(v.amountKes as string),
          dueDate: v.dueDate,
        },
        key + select.value,
      );
      replace(done, notice('ok', S.lease.saved.charge));
      announce(S.lease.saved.charge);
    },
  });
  return h(
    'div',
    { class: 'stack' },
    h('p', { class: 'muted' }, B.charge.lead),
    h(
      'div',
      { class: 'form' },
      h('div', { class: 'field' }, h('label', { for: select.id }, B.charge.lease), select),
    ),
    form.el,
    done,
  );
}

async function feesTab(): Promise<HTMLElement> {
  const p = await api.get<LateFeePreview>('/api/latefees/preview');
  const f = B.fees;
  if (p.items.length === 0) {
    return h(
      'div',
      { class: 'stack' },
      h('p', { class: 'muted' }, f.lead),
      empty(f.none, f.noneHint),
      p.onPlan ? h('p', { class: 'muted' }, f.onPlan(p.onPlan)) : null,
    );
  }
  const boxes = new Map<number, HTMLInputElement>();
  const totalEl = h('p', { 'aria-live': 'polite', class: 'num' });
  const keys = new Map<string, string>();
  const chosen = () => p.items.filter((i) => boxes.get(i.sourceChargeId)?.checked);
  const update = () => {
    const c = chosen();
    totalEl.textContent = f.total(c.length, formatKes(c.reduce((s, i) => s + i.fee, 0)));
    submit.disabled = c.length === 0;
  };
  for (const i of p.items)
    boxes.set(
      i.sourceChargeId,
      h('input', {
        type: 'checkbox',
        checked: true,
        'aria-label': f.pickLabel(i.unitCode, `${i.label} ${i.period}`),
        onchange: update,
      }),
    );
  const submit = button(f.submit, {
    kind: 'primary',
    onclick: () => {
      const c = chosen();
      const total = c.reduce((s, i) => s + i.fee, 0);
      confirmDialog(
        f.confirmTitle,
        [h('p', null, f.confirmBody(c.length, formatKes(total)))],
        f.submit,
        async () => {
          const body = { chargeIds: c.map((i) => i.sourceChargeId), expectTotal: total };
          const r = await api.post<LateFeeResult>(
            '/api/latefees/run',
            body,
            keyFor(keys, 'fees', body),
          );
          toast(f.done(r.applied, formatKes(r.total)));
          refresh();
        },
      );
    },
  });
  const setAll = (on: boolean) => {
    for (const b of boxes.values()) b.checked = on;
    update();
  };
  const node = h(
    'div',
    { class: 'stack' },
    h('p', { class: 'muted' }, f.lead),
    p.onPlan ? notice('info', null, f.onPlan(p.onPlan)) : null,
    h(
      'div',
      { class: 'cluster no-print' },
      button(f.selectAll, { small: true, onclick: () => setAll(true) }),
      button(f.selectNone, { small: true, onclick: () => setAll(false) }),
    ),
    dataTable({
      wide: true,
      caption: f.caption,
      hideCaption: true,
      rows: p.items,
      columns: [
        {
          label: f.col.pick,
          cell: (i) => boxes.get(i.sourceChargeId) as HTMLElement,
        },
        { label: f.col.unit, rowHeader: true, cell: (i) => h('strong', null, i.unitCode) },
        { label: f.col.tenant, cell: (i) => i.tenantName },
        { label: f.col.charge, cell: (i) => `${i.label} (${i.period})` },
        { label: f.col.days, num: true, cell: (i) => String(i.daysPastDue) },
        { label: f.col.owed, num: true, cell: (i) => formatKes(i.outstanding) },
        { label: f.col.fee, num: true, cell: (i) => h('strong', null, formatKes(i.fee)) },
      ],
    }),
    totalEl,
    h('div', { class: 'cluster no-print' }, submit),
  );
  update();
  return node;
}

export async function billingPage(query: URLSearchParams): Promise<RenderResult> {
  const tab = query.get('tab') ?? 'run';
  const body =
    tab === 'charge' ? await chargeTab() : tab === 'fees' ? await feesTab() : await runTab();
  void allowed;
  void sectionTitle;
  return {
    title: B.title,
    node: h('div', { class: 'stack' }, pageHead(B.title, B.lead), tabs(tab), body),
  };
}
