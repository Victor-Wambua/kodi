import type { DepositEntryRow, DepositSummary } from '../../../server/domain/deposits.ts';
import type { TenantStatement } from '../../../server/domain/reports.ts';
import { parseKes } from '../../../shared/money.ts';
import { addDays, currentPeriod, nairobiDate } from '../../../shared/time.ts';
import { api, keyFor } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  ageingStrip,
  button,
  buildForm,
  confirmDialog,
  dataTable,
  empty,
  kv,
  openDialog,
  pageHead,
  sectionTitle,
  status,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatDateTime, formatKes } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

interface DepositData {
  summary: DepositSummary;
  entries: (Omit<DepositEntryRow, 'evidence'> & {
    evidence: { description: string; amount: number }[];
  })[];
}

const L = S.lease;

function formDialog(
  title: string,
  fields: Parameters<typeof buildForm>[0]['fields'],
  submitLabel: string,
  onSubmit: (v: Record<string, string>, key: string) => Promise<string>,
  name: string,
): void {
  openDialog(title, (close) => {
    const form = buildForm({
      name,
      fields,
      submitLabel,
      cancel: { label: S.common.cancel, onclick: close },
      onSubmit: async (v, key) => {
        const msg = await onSubmit(v, key);
        close();
        toast(msg);
        refresh();
      },
    });
    return [form.el];
  });
}

export function recordPaymentDialog(leaseId: number): void {
  formDialog(
    L.recordPayment,
    [
      {
        name: 'amountKes',
        label: L.form.amount,
        kind: 'kes',
        required: true,
        min: 1,
        enterkeyhint: 'next',
      },
      {
        name: 'method',
        label: L.form.method,
        kind: 'select',
        required: true,
        value: 'cash',
        options: [
          { value: 'cash', label: L.form.cash },
          { value: 'bank', label: L.form.bank },
        ],
      },
      {
        name: 'receivedOn',
        label: L.form.date,
        kind: 'date',
        required: true,
        value: nairobiDate(Date.now()),
        hint: L.form.dateHint,
        max: undefined,
      },
      { name: 'note', label: L.form.note, hint: L.form.noteHint, maxlength: 200 },
    ],
    S.lease.recordPayment,
    async (v, key) => {
      const r = await api.post<{ receiptNo: string }>(
        '/api/payments/cash',
        {
          leaseId,
          amountKes: parseKes(v.amountKes as string),
          method: v.method,
          receivedOn: v.receivedOn,
          note: v.note,
        },
        key,
      );
      return L.saved.payment(r.receiptNo);
    },
    'Record a payment',
  );
}

function chargeDialog(leaseId: number): void {
  const today = nairobiDate(Date.now());
  formDialog(
    L.addCharge,
    [
      {
        name: 'kind',
        label: L.form.chargeKind,
        kind: 'select',
        required: true,
        value: 'water',
        options: [
          { value: 'water', label: L.form.water },
          { value: 'service', label: L.form.service },
          { value: 'other', label: L.form.other },
        ],
      },
      {
        name: 'label',
        label: L.form.chargeLabel,
        required: true,
        hint: L.form.chargeLabelHint,
        maxlength: 80,
      },
      { name: 'amountKes', label: 'Amount', kind: 'kes', required: true, min: 1 },
      {
        name: 'period',
        label: L.form.period,
        kind: 'month',
        required: true,
        value: currentPeriod(Date.now()),
      },
      {
        name: 'dueDate',
        label: L.form.dueDate,
        kind: 'date',
        required: true,
        value: addDays(today, 7),
      },
    ],
    L.addCharge,
    async (v, key) => {
      await api.post(
        '/api/charges',
        {
          leaseId,
          kind: v.kind,
          label: v.label,
          period: v.period,
          amountKes: parseKes(v.amountKes as string),
          dueDate: v.dueDate,
        },
        key,
      );
      return L.saved.charge;
    },
    'Add a charge',
  );
}

function waiveDialog(chargeId: number, owed: number): void {
  formDialog(
    L.waive,
    [
      {
        name: 'amountKes',
        label: L.form.waiveAmount,
        kind: 'kes',
        required: true,
        min: 1,
        max: owed,
        value: owed,
      },
      {
        name: 'reason',
        label: L.form.waiveReason,
        kind: 'textarea',
        required: true,
        hint: L.form.waiveReasonHint,
        maxlength: 200,
        validate: (v) => (v.length < 3 ? 'Say why, in at least 3 characters.' : null),
      },
    ],
    L.waive,
    async (v, key) => {
      await api.post(
        `/api/charges/${chargeId}/waive`,
        { amountKes: parseKes(v.amountKes as string), reason: v.reason },
        key,
      );
      return L.saved.waive;
    },
    'Waive a charge',
  );
}

function planDialog(leaseId: number, active: boolean): void {
  if (active) {
    confirmDialog(
      L.planOff,
      [h('p', null, 'Late fees will be possible again for this lease.')],
      L.planOff,
      async () => {
        await api.post(`/api/leases/${leaseId}/plan`, { active: false });
        toast(L.saved.planEnded);
        refresh();
      },
    );
    return;
  }
  formDialog(
    L.planOn,
    [
      {
        name: 'note',
        label: L.form.planNote,
        kind: 'textarea',
        required: true,
        hint: L.form.planNoteHint,
        maxlength: 300,
      },
    ],
    L.paymentPlan,
    async (v) => {
      await api.post(`/api/leases/${leaseId}/plan`, { active: true, note: v.note });
      return L.saved.plan;
    },
    'Payment plan',
  );
}

function endDialog(leaseId: number): void {
  formDialog(
    L.endLease,
    [
      {
        name: 'endedOn',
        label: L.form.endedOn,
        kind: 'date',
        required: true,
        value: nairobiDate(Date.now()),
        hint: L.confirmEnd,
      },
    ],
    L.endLease,
    async (v, key) => {
      await api.post(`/api/leases/${leaseId}/end`, { endedOn: v.endedOn }, key);
      return L.saved.ended;
    },
    'End the lease',
  );
}

function receiveDepositDialog(leaseId: number, room: number): void {
  formDialog(
    L.deposit.receive,
    [
      {
        name: 'amountKes',
        label: L.deposit.receiveAmount,
        kind: 'kes',
        required: true,
        min: 1,
        max: room,
        value: room,
      },
      { name: 'note', label: L.deposit.receiveNote, maxlength: 300 },
    ],
    L.deposit.receive,
    async (v, key) => {
      await api.post(
        `/api/leases/${leaseId}/deposit/receive`,
        { amountKes: parseKes(v.amountKes as string), note: v.note },
        key,
      );
      return L.deposit.saved.receive;
    },
    'Record deposit received',
  );
}

function refundDepositDialog(leaseId: number, held: number): void {
  formDialog(
    L.deposit.refund,
    [
      {
        name: 'amountKes',
        label: L.deposit.refundAmount,
        kind: 'kes',
        required: true,
        min: 1,
        max: held,
        value: held,
      },
      {
        name: 'note',
        label: L.deposit.refundNote,
        hint: L.deposit.refundNoteHint,
        required: true,
        maxlength: 300,
      },
    ],
    L.deposit.refund,
    async (v, key) => {
      await api.post(
        `/api/leases/${leaseId}/deposit/refund`,
        { amountKes: parseKes(v.amountKes as string), note: v.note },
        key,
      );
      return L.deposit.saved.refund;
    },
    'Refund the deposit',
  );
}

/** Keeping part of a deposit: a reason, a category and a list of items whose costs add up to the amount. */
function deductDialog(leaseId: number, held: number, owed: number): void {
  openDialog(L.deposit.deduct, (close) => {
    const rows = h('div', { class: 'stack-s' });
    const total = h(
      'p',
      { class: 'total-line', 'aria-live': 'polite' },
      `${L.deposit.total}: ${formatKes(0)}`,
    );
    const inputs: { d: HTMLInputElement; a: HTMLInputElement }[] = [];
    const sum = () => inputs.reduce((s, r) => s + (parseKes(r.a.value) ?? 0), 0);
    const addRow = () => {
      const n = inputs.length + 1;
      const d = h('input', {
        type: 'text',
        'aria-label': `${L.deposit.itemDesc} ${n}`,
        maxlength: 120,
        autocomplete: 'off',
      });
      const a = h('input', {
        type: 'text',
        inputmode: 'numeric',
        'aria-label': `${L.deposit.itemAmount} ${n} (KES)`,
        autocomplete: 'off',
      });
      a.addEventListener('input', () => {
        total.textContent = `${L.deposit.total}: ${formatKes(sum())}`;
      });
      inputs.push({ d, a });
      rows.append(
        h(
          'div',
          { class: 'form-row' },
          d,
          h('div', { class: 'input-prefix' }, h('span', { 'aria-hidden': 'true' }, 'KES'), a),
        ),
      );
    };
    addRow();
    addRow();
    const form = buildForm({
      name: 'Keep part of the deposit',
      fields: [
        {
          name: 'category',
          label: L.deposit.category,
          kind: 'select',
          required: true,
          value: owed > 0 ? 'arrears' : 'damage',
          options: Object.entries(L.deposit.categories).map(([value, label]) => ({ value, label })),
        },
        {
          name: 'reason',
          label: L.deposit.reason,
          kind: 'textarea',
          required: true,
          hint: L.deposit.reasonHint,
          maxlength: 300,
          validate: (v) => (v.length < 3 ? 'Say why, in at least 3 characters.' : null),
        },
      ],
      submitLabel: L.deposit.deduct,
      cancel: { label: S.common.cancel, onclick: close },
      extra: h(
        'fieldset',
        null,
        h('legend', null, L.deposit.itemsTitle),
        h('p', { class: 'hint' }, L.deposit.itemsHint),
        rows,
        button(L.deposit.addItem, {
          small: true,
          onclick: () => (inputs.length < 12 ? addRow() : undefined),
        }),
        total,
      ),
      onSubmit: async (v) => {
        const items = inputs
          .map((r) => ({ description: r.d.value.trim(), amount: parseKes(r.a.value) }))
          .filter((i) => i.description !== '' || i.amount !== null);
        if (
          items.length === 0 ||
          items.some((i) => i.description.length < 3 || i.amount === null)
        ) {
          throw Object.assign(
            new Error('Give each item a description and a whole-shilling cost.'),
            { field: undefined },
          );
        }
        const amount = items.reduce((s, i) => s + (i.amount ?? 0), 0);
        if (amount > held) throw new Error(`Only ${formatKes(held)} of the deposit is held.`);
        const body = { category: v.category, reason: v.reason, items };
        await api.post(
          `/api/leases/${leaseId}/deposit/deduct`,
          body,
          keyFor(new Map(), 'deduct', body),
        );
        close();
        toast(L.deposit.saved.deduct);
        refresh();
      },
    });
    return [form.el];
  });
}

export async function leasePage(leaseId: number): Promise<RenderResult> {
  const [st, dep] = await Promise.all([
    api.get<TenantStatement>(`/api/leases/${leaseId}/statement`),
    allowed('portfolio.view')
      ? api.get<DepositData>(`/api/leases/${leaseId}/deposit`)
      : Promise.resolve(null),
  ]);
  const l = st.lease;
  const ended = l.status === 'ended';
  const record = allowed('payment.record_cash');

  const actions = h(
    'div',
    { class: 'cluster no-print' },
    record
      ? button(L.recordPayment, { kind: 'primary', onclick: () => recordPaymentDialog(leaseId) })
      : null,
    allowed('charge.add') ? button(L.addCharge, { onclick: () => chargeDialog(leaseId) }) : null,
    allowed('lease.manage') && !ended
      ? button(l.planActive ? L.planOff : L.planOn, {
          onclick: () => planDialog(leaseId, l.planActive),
        })
      : null,
    allowed('lease.manage') && !ended
      ? button(L.endLease, { kind: 'danger', onclick: () => endDialog(leaseId) })
      : null,
    h('a', { class: 'btn', href: `#/statement/${leaseId}` }, L.statement),
  );

  const depositPanel = dep
    ? h(
        'section',
        { class: 'stack' },
        sectionTitle(L.deposit.title),
        h('p', { class: 'muted' }, L.deposit.explain),
        kv([
          [L.deposit.required, formatKes(dep.summary.requiredKes)],
          [L.deposit.received, formatKes(dep.summary.receivedKes)],
          [L.deposit.deducted, formatKes(dep.summary.deductedKes)],
          [L.deposit.refunded, formatKes(dep.summary.refundedKes)],
          [L.deposit.held, h('strong', null, formatKes(dep.summary.heldKes))],
        ]),
        h(
          'div',
          { class: 'cluster no-print' },
          allowed('deposit.receive') && dep.summary.requiredKes - dep.summary.receivedKes > 0
            ? button(L.deposit.receive, {
                onclick: () =>
                  receiveDepositDialog(leaseId, dep.summary.requiredKes - dep.summary.receivedKes),
              })
            : null,
          allowed('deposit.deduct') && ended && dep.summary.heldKes > 0
            ? button(L.deposit.deduct, {
                onclick: () => deductDialog(leaseId, dep.summary.heldKes, st.balance.outstanding),
              })
            : null,
          allowed('deposit.refund') && ended && dep.summary.heldKes > 0
            ? button(L.deposit.refund, {
                onclick: () => refundDepositDialog(leaseId, dep.summary.heldKes),
              })
            : null,
        ),
        !ended &&
          (allowed('deposit.deduct') || allowed('deposit.refund')) &&
          dep.summary.heldKes > 0
          ? h('p', { class: 'hint' }, L.deposit.need)
          : null,
        dep.entries.length
          ? dataTable({
              caption: L.deposit.entriesCaption,
              hideCaption: true,
              rows: dep.entries,
              columns: [
                { label: L.deposit.col.date, rowHeader: true, cell: (e) => formatDateTime(e.at) },
                {
                  label: L.deposit.col.what,
                  cell: (e) =>
                    `${L.deposit.kinds[e.kind]}${e.category ? `: ${L.deposit.categories[e.category as keyof typeof L.deposit.categories]}` : ''}`,
                },
                { label: L.deposit.col.amount, num: true, cell: (e) => formatKes(e.amount_kes) },
                {
                  label: L.deposit.col.why,
                  cell: (e) =>
                    e.reason || e.evidence.length
                      ? h(
                          'div',
                          null,
                          e.reason ? h('p', null, e.reason) : null,
                          e.evidence.length
                            ? h(
                                'ul',
                                null,
                                ...e.evidence.map((i) =>
                                  h('li', null, `${i.description}: ${formatKes(i.amount)}`),
                                ),
                              )
                            : null,
                        )
                      : '',
                },
              ],
            })
          : h('p', { class: 'muted' }, L.deposit.none),
      )
    : null;

  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      L.title(l.unitCode, l.tenantName),
      `${l.propertyName}. ${L.statusText[l.status]}.`,
      h('a', { class: 'btn', href: '#/collect' }, L.back),
    ),
    actions,
    h(
      'div',
      { class: 'split' },
      h(
        'div',
        { class: 'stack-l' },
        h(
          'section',
          { class: 'stack' },
          sectionTitle(L.openCharges),
          h(
            'p',
            null,
            h('strong', null, `${L.owed}: ${formatKes(st.balance.outstanding)}`),
            st.balance.credit > 0 ? ` · ${L.credit}: ${formatKes(st.balance.credit)}` : '',
          ),
          st.open.length ? ageingStrip(st.ageing) : null,
          st.open.length === 0
            ? empty(L.noOpen)
            : dataTable({
                caption: L.openChargesCaption,
                hideCaption: true,
                rows: st.open,
                columns: [
                  { label: L.col.due, rowHeader: true, cell: (c) => formatDate(c.dueDate) },
                  { label: L.col.charge, cell: (c) => `${c.label} (${c.period})` },
                  { label: L.col.amount, num: true, cell: (c) => formatKes(c.outstanding) },
                  ...(allowed('charge.waive')
                    ? [
                        {
                          label: L.col.actions,
                          cardLabel: '',
                          cell: (c: (typeof st.open)[number]) =>
                            button(L.waive, {
                              small: true,
                              ariaLabel: `${L.waive}: ${c.label} ${c.period}`,
                              onclick: () => waiveDialog(c.id, c.outstanding),
                            }),
                        },
                      ]
                    : []),
                ],
              }),
        ),
        h(
          'section',
          { class: 'stack' },
          sectionTitle(L.statement, h('a', { href: `#/statement/${leaseId}` }, S.common.print)),
          dataTable({
            caption: L.statementCaption,
            hideCaption: true,
            rows: [...st.lines].reverse(),
            columns: [
              { label: L.col.date, rowHeader: true, cell: (r) => formatDate(r.date) },
              {
                label: L.col.what,
                cell: (r) =>
                  r.paymentId
                    ? h('a', { href: `#/receipt/${r.paymentId}` }, r.description)
                    : r.description,
              },
              {
                label: L.col.billed,
                num: true,
                cell: (r) => (r.chargeKes ? formatKes(r.chargeKes) : ''),
              },
              {
                label: L.col.paid,
                num: true,
                cell: (r) => (r.paymentKes ? formatKes(r.paymentKes) : ''),
              },
              { label: L.col.balance, num: true, cell: (r) => formatKes(r.balanceKes) },
            ],
          }),
        ),
      ),
      h(
        'div',
        { class: 'stack-l' },
        h(
          'section',
          { class: 'stack' },
          sectionTitle(L.details),
          kv([
            [L.kv.property, l.propertyName],
            [L.kv.rent, formatKes(l.rentKes)],
            [L.kv.dueDay, String(l.dueDay)],
            [L.kv.grace, String(l.graceDays)],
            [L.kv.from, formatDate(l.startDate)],
            [
              L.kv.to,
              (l.endedOn ?? l.endDate)
                ? formatDate((l.endedOn ?? l.endDate) as string)
                : L.openEnded,
            ],
            [
              L.kv.status,
              status(
                l.status === 'active' ? 'ok' : l.status === 'ended' ? 'warn' : 'info',
                L.statusText[l.status],
              ),
            ],
            [L.kv.phone, l.phoneMasked ?? L.noPhone],
            [L.kv.plan, l.planActive ? l.planNote : S.common.none],
          ]),
        ),
        depositPanel,
      ),
    ),
  );
  return { title: L.title(l.unitCode, l.tenantName), node };
}
