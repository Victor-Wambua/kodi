import type { ExceptionRow, ImportPreview, ImportResult } from '../../../server/domain/imports.ts';
import type { PaymentListRow, LeaseInfo, ArrearsRow } from '../../../server/domain/reports.ts';
import type { PayRequestView } from '../../../server/domain/payRequests.ts';
import { parseKes } from '../../../shared/money.ts';
import { nairobiDate } from '../../../shared/time.ts';
import { api, keyFor } from '../lib/api.ts';
import { announce, toast } from '../lib/announce.ts';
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
  status,
} from '../lib/components.ts';
import { h, nextId, replace } from '../lib/dom.ts';
import { formatDateTime, formatKes, METHOD_LABEL, plural } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed, current } from '../lib/session.ts';
import type { Demo } from '../runtime/runtime.ts';
import { S } from '../strings.ts';

const M = S.money;

function tabs(active: string, caretaker: boolean): HTMLElement {
  const items: [string, string][] = [['record', M.tabs.record]];
  if (!caretaker) items.push(['import', M.tabs.import], ['exceptions', M.tabs.exceptions]);
  items.push(['payments', M.tabs.payments]);
  return h(
    'nav',
    { class: 'tabs no-print', 'aria-label': S.money.title },
    ...items.map(([k, label]) =>
      h(
        'a',
        { href: `#/money?tab=${k}`, ...(k === active ? { 'aria-current': 'page' } : {}) },
        label,
      ),
    ),
  );
}

// ---- record ----------------------------------------------------------------------------------------------

async function recordTab(): Promise<HTMLElement> {
  const [leases, arrears] = await Promise.all([
    api.get<LeaseInfo[]>('/api/leases'),
    api.get<ArrearsRow[]>('/api/arrears'),
  ]);
  const owedBy = new Map(arrears.map((a) => [a.leaseId, a.ageing.total]));
  const active = leases.filter((l) => l.status === 'active');
  const holder = h('div');
  const showForm = () => {
    const filterId = nextId('filter');
    const noMatch = h(
      'p',
      { class: 'field-error', role: 'status', hidden: true },
      M.record.noMatch,
    );
    const select = h('select', {
      id: nextId('lease'),
      name: 'leaseId',
      'aria-describedby': 'lease-hint',
    });
    const fill = (text: string) => {
      const t = text.trim().toLowerCase();
      const keep = select.value;
      select.replaceChildren(
        ...active
          .filter(
            (l) =>
              !t || l.unitCode.toLowerCase().includes(t) || l.tenantName.toLowerCase().includes(t),
          )
          .map((l) =>
            h(
              'option',
              { value: String(l.leaseId), selected: String(l.leaseId) === keep },
              M.record.optionText(l.unitCode, l.tenantName, formatKes(owedBy.get(l.leaseId) ?? 0)),
            ),
          ),
      );
      if (!select.options.length) select.append(h('option', { value: '' }, M.record.noMatch));
      noMatch.hidden = select.options.length > 0 && select.options[0]?.value !== '';
    };
    fill('');
    const filter = h('input', {
      id: filterId,
      type: 'search',
      autocomplete: 'off',
      inputmode: 'search',
      enterkeyhint: 'search',
      oninput: (e: Event) => fill((e.target as HTMLInputElement).value),
    });
    const form = buildForm({
      name: 'Record a payment',
      fields: [
        {
          name: 'amountKes',
          label: S.lease.form.amount,
          kind: 'kes',
          required: true,
          min: 1,
          enterkeyhint: 'next',
        },
        {
          name: 'method',
          label: S.lease.form.method,
          kind: 'select',
          required: true,
          value: 'cash',
          options: [
            { value: 'cash', label: S.lease.form.cash },
            { value: 'bank', label: S.lease.form.bank },
          ],
        },
        {
          name: 'receivedOn',
          label: S.lease.form.date,
          kind: 'date',
          required: true,
          value: nairobiDate(Date.now()),
          hint: S.lease.form.dateHint,
        },
        {
          name: 'note',
          label: S.lease.form.note,
          hint: S.lease.form.noteHint,
          maxlength: 200,
          enterkeyhint: 'done',
        },
      ],
      submitLabel: M.record.submit,
      onSubmit: async (v, key) => {
        if (!select.value) throw new Error(M.record.noMatch);
        const r = await api.post<{
          paymentId: number;
          receiptNo: string;
          alreadyRecorded: boolean;
        }>(
          '/api/payments/cash',
          {
            leaseId: Number(select.value),
            amountKes: parseKes(v.amountKes as string),
            method: v.method,
            receivedOn: v.receivedOn,
            note: v.note,
          },
          key + select.value,
        );
        const owed =
          (await api.get<ArrearsRow[]>('/api/arrears')).find(
            (a) => a.leaseId === Number(select.value),
          )?.ageing.total ?? 0;
        announce(M.record.done(r.receiptNo, formatKes(owed)));
        holder.replaceChildren(
          notice('ok', 'Recorded', M.record.done(r.receiptNo, formatKes(owed))),
          h(
            'div',
            { class: 'cluster' },
            h('a', { class: 'btn', href: `#/receipt/${r.paymentId}` }, M.record.viewReceipt),
            button(M.record.another, { kind: 'primary', onclick: showForm }),
          ),
        );
        (holder.querySelector('a, button') as HTMLElement | null)?.focus();
      },
    });
    holder.replaceChildren(
      h(
        'div',
        { class: 'form' },
        h(
          'div',
          { class: 'field' },
          h('label', { for: filterId }, M.record.filter),
          h('p', { class: 'hint', id: 'lease-hint' }, M.record.filterHint),
          filter,
        ),
        h(
          'div',
          { class: 'field' },
          h('label', { for: select.id }, M.record.lease),
          select,
          noMatch,
        ),
      ),
      form.el,
    );
  };
  showForm();
  return h('div', { class: 'stack' }, h('p', { class: 'muted' }, M.record.hint), holder);
}

// ---- import -------------------------------------------------------------------------------------------------

async function importTab(demo: Demo): Promise<HTMLElement> {
  const area = h('textarea', {
    id: 'csv',
    rows: 8,
    'aria-describedby': 'csv-hint',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  const out = h('div', { class: 'stack' });
  let fileName = 'pasted.csv';
  const file = h('input', {
    id: 'csvfile',
    type: 'file',
    accept: '.csv,text/csv,text/plain',
    onchange: async (e: Event) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      if (f.size > 1_000_000)
        return void out.replaceChildren(
          notice('bad', 'That file is too large', 'Keep it under 1 MB.'),
        );
      fileName = f.name;
      area.value = await f.text();
    },
  });

  const runPreview = async () => {
    if (!area.value.trim())
      return void out.replaceChildren(notice('bad', null, M.import.emptyFile));
    out.replaceChildren(h('p', null, S.common.loading));
    try {
      const p = await api.post<ImportPreview>(
        '/api/imports/preview',
        { filename: fileName, csv: area.value },
        undefined,
      );
      announce(M.import.summary(p.matched, p.exceptions, p.duplicates));
      const apply = button(M.import.importNow, {
        kind: 'primary',
        disabled: p.lines.length === 0,
        onclick: async () => {
          apply.disabled = true;
          try {
            const body = { filename: fileName, csv: area.value };
            const r = await api.post<ImportResult>(
              '/api/imports',
              body,
              keyFor(importKeys, 'import', body),
            );
            toast(M.import.done(r.matched, r.exceptions, r.duplicates));
            location.hash = r.exceptions > 0 ? '/money?tab=exceptions' : '/money?tab=payments';
          } catch (e) {
            apply.disabled = false;
            out.prepend(
              notice('bad', S.errors.notSaved, e instanceof Error ? e.message : String(e)),
            );
          }
        },
      });
      replace(
        out,
        sectionTitle(M.import.readLines(p.lines.length)),
        h('p', null, M.import.summary(p.matched, p.exceptions, p.duplicates)),
        p.lines.length
          ? dataTable({
              wide: true,
              caption: M.import.lineCaption,
              hideCaption: true,
              rows: p.lines,
              columns: [
                {
                  label: M.import.col.receipt,
                  rowHeader: true,
                  cell: (r) => h('span', { class: 'mono' }, r.line.receipt),
                },
                { label: M.import.col.time, cell: (r) => formatDateTime(r.line.paidAt) },
                { label: M.import.col.amount, num: true, cell: (r) => formatKes(r.line.amount) },
                { label: M.import.col.account, cell: (r) => r.line.account || '(none)' },
                {
                  label: M.import.col.result,
                  cell: (r) =>
                    r.outcome.kind === 'matched'
                      ? status(
                          'ok',
                          M.import.result.matched(r.outcome.unitCode, r.outcome.tenantName),
                        )
                      : r.outcome.kind === 'duplicate'
                        ? status('info', M.import.result.duplicate)
                        : status('warn', M.import.result.exception),
                },
              ],
            })
          : null,
        p.errors.length
          ? h(
              'div',
              { class: 'stack-s' },
              h('h3', null, M.import.errors),
              h('ul', null, ...p.errors.map((e) => h('li', null, `Row ${e.row}: ${e.message}`))),
            )
          : null,
        p.skipped.length
          ? h(
              'div',
              { class: 'stack-s' },
              h('h3', null, M.import.skipped),
              h('ul', null, ...p.skipped.map((e) => h('li', null, `Row ${e.row}: ${e.message}`))),
            )
          : null,
        apply,
      );
    } catch (e) {
      out.replaceChildren(
        notice('bad', S.errors.notSaved, e instanceof Error ? e.message : String(e)),
      );
    }
  };
  const importKeys = new Map<string, string>();

  return h(
    'div',
    { class: 'stack' },
    h('p', { class: 'muted' }, M.import.lead),
    h('p', { class: 'hint' }, M.import.format),
    h(
      'div',
      { class: 'form' },
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'csvfile' }, M.import.file),
        h('p', { class: 'hint', id: 'csv-hint' }, M.import.fileHint),
        file,
      ),
      h('div', { class: 'field' }, h('label', { for: 'csv' }, M.import.paste), area),
      h(
        'div',
        { class: 'cluster' },
        button(M.import.preview, { kind: 'primary', onclick: runPreview }),
        button(M.import.sample, {
          onclick: () => {
            area.value = demo.sampleStatement();
            fileName = 'sample-statement.csv';
            void runPreview();
          },
        }),
      ),
    ),
    h('div', { 'aria-live': 'polite' }, out),
  );
}

// ---- exceptions ----------------------------------------------------------------------------------------------

async function exceptionsTab(): Promise<HTMLElement> {
  const [rows, leases] = await Promise.all([
    api.get<ExceptionRow[]>('/api/exceptions'),
    api.get<LeaseInfo[]>('/api/leases'),
  ]);
  const leaseName = new Map(leases.map((l) => [l.leaseId, l]));
  const ex = M.exceptions;
  const apply = (e: ExceptionRow, leaseId: number) => {
    const l = leaseName.get(leaseId);
    confirmDialog(
      ex.apply(l?.unitCode ?? '', l?.tenantName ?? ''),
      [
        h(
          'p',
          null,
          ex.confirmApply(formatKes(e.amount_kes), l?.unitCode ?? '', l?.tenantName ?? ''),
        ),
      ],
      S.common.yes + ', apply it',
      async () => {
        await api.post(
          `/api/exceptions/${e.id}/resolve`,
          { leaseId },
          keyFor(new Map(), `resolve${e.id}`, { leaseId }),
        );
        toast(ex.applied);
        refresh();
      },
    );
  };
  const dismiss = (e: ExceptionRow) =>
    openDialog(ex.dismissTitle, (close) => [
      buildForm({
        name: 'Dismiss a payment',
        fields: [
          {
            name: 'reason',
            label: ex.dismissWhy,
            kind: 'textarea',
            required: true,
            hint: ex.dismissHint,
            maxlength: 200,
            validate: (v) => (v.length < 3 ? 'Say why, in at least 3 characters.' : null),
          },
        ],
        submitLabel: ex.dismiss,
        cancel: { label: S.common.cancel, onclick: close },
        onSubmit: async (v, key) => {
          await api.post(`/api/exceptions/${e.id}/dismiss`, { reason: v.reason }, key);
          close();
          toast(ex.dismissed);
          refresh();
        },
      }).el,
    ]);

  const other = (e: ExceptionRow) => {
    const id = nextId('other');
    const sel = h(
      'select',
      { id, 'aria-label': `${ex.other}: ${e.mpesa_receipt ?? e.id}` },
      h('option', { value: '' }, ex.otherPlaceholder),
      ...leases
        .filter((l) => l.status !== 'upcoming')
        .map((l) => h('option', { value: String(l.leaseId) }, `${l.unitCode} · ${l.tenantName}`)),
    );
    return h(
      'div',
      { class: 'cluster' },
      sel,
      button(ex.other, {
        small: true,
        onclick: () => (sel.value ? apply(e, Number(sel.value)) : sel.focus()),
      }),
    );
  };

  if (rows.length === 0) return h('div', { class: 'stack' }, empty(ex.none, ex.noneHint));
  return h(
    'div',
    { class: 'stack' },
    h('p', { class: 'muted' }, ex.lead),
    dataTable({
      wide: true,
      caption: ex.caption,
      hideCaption: true,
      rows,
      columns: [
        {
          label: ex.col.when,
          rowHeader: true,
          cell: (e) =>
            h(
              'span',
              null,
              formatDateTime(e.paid_at),
              e.mpesa_receipt ? h('br') : null,
              e.mpesa_receipt ? h('span', { class: 'mono muted' }, e.mpesa_receipt) : null,
            ),
        },
        { label: ex.col.amount, num: true, cell: (e) => formatKes(e.amount_kes) },
        {
          label: ex.col.from,
          cell: (e) =>
            h(
              'span',
              null,
              e.details || 'Unknown sender',
              e.phone_masked ? h('br') : null,
              e.phone_masked ? h('small', { class: 'muted' }, e.phone_masked) : null,
              h('br'),
              h('small', { class: 'muted' }, `Account: ${e.account_text || '(none)'}`),
            ),
        },
        { label: ex.col.why, cell: (e) => ex.kinds[e.kind as keyof typeof ex.kinds] ?? e.kind },
        {
          label: ex.col.suggestions,
          cell: (e) =>
            e.suggestions.length
              ? h(
                  'ul',
                  { class: 'stack-s', style: undefined },
                  ...e.suggestions.map((s) => {
                    const l = leaseName.get(s.leaseId);
                    return h(
                      'li',
                      null,
                      h(
                        'div',
                        null,
                        `${s.code}${l ? ` (${l.tenantName})` : ''}: ${s.reasons.map((r) => ex.reasons[r]).join(', ')}`,
                      ),
                      allowed('exception.resolve')
                        ? button(ex.apply(s.code, l?.tenantName ?? ''), {
                            small: true,
                            onclick: () => apply(e, s.leaseId),
                          })
                        : null,
                    );
                  }),
                )
              : h('span', { class: 'muted' }, S.common.none),
        },
        {
          label: ex.col.actions,
          cardLabel: '',
          cell: (e) =>
            h(
              'div',
              { class: 'stack-s' },
              other(e),
              button(ex.dismiss, {
                small: true,
                kind: 'danger',
                ariaLabel: `${ex.dismiss}: ${e.mpesa_receipt ?? e.id}`,
                onclick: () => dismiss(e),
              }),
            ),
        },
      ],
    }),
  );
}

// ---- payments --------------------------------------------------------------------------------------------------

async function paymentsTab(): Promise<HTMLElement> {
  const [rows, reqs] = await Promise.all([
    api.get<PaymentListRow[]>('/api/payments'),
    allowed('exception.resolve')
      ? api.get<PayRequestView[]>('/api/pay/requests')
      : Promise.resolve([]),
  ]);
  const p = M.payments;
  return h(
    'div',
    { class: 'stack-l' },
    h(
      'section',
      { class: 'stack' },
      h('p', { class: 'muted' }, p.lead),
      rows.length
        ? dataTable({
            wide: true,
            caption: p.caption,
            hideCaption: true,
            rows,
            columns: [
              { label: p.col.when, rowHeader: true, cell: (r) => formatDateTime(r.receivedAt) },
              {
                label: p.col.receipt,
                cell: (r) => h('a', { href: `#/receipt/${r.id}` }, r.receiptNo),
              },
              {
                label: p.col.unit,
                cell: (r) => h('a', { href: `#/lease/${r.leaseId}` }, r.unitCode),
              },
              { label: p.col.tenant, cell: (r) => r.tenantName },
              { label: p.col.how, cell: (r) => METHOD_LABEL[r.method] ?? r.method },
              { label: p.col.amount, num: true, cell: (r) => formatKes(r.amountKes) },
            ],
          })
        : empty(p.none),
    ),
    reqs.length
      ? h(
          'section',
          { class: 'stack' },
          sectionTitle(p.prompts),
          dataTable({
            caption: p.promptsCaption,
            hideCaption: true,
            rows: reqs,
            columns: [
              {
                label: p.pcol.id,
                rowHeader: true,
                cell: (r) => h('span', { class: 'mono' }, r.id),
              },
              {
                label: p.pcol.unit,
                cell: (r) => h('a', { href: `#/lease/${r.leaseId}` }, `Lease ${r.leaseId}`),
              },
              { label: p.pcol.amount, num: true, cell: (r) => formatKes(r.amountKes) },
              {
                label: p.pcol.status,
                cell: (r) =>
                  status(
                    r.status === 'succeeded'
                      ? 'ok'
                      : r.status === 'needs_review'
                        ? 'warn'
                        : r.status === 'pending' || r.status === 'creating'
                          ? 'info'
                          : 'bad',
                    `${r.status.replace('_', ' ')}${r.needsPerson ? ': needs a person' : ''}`,
                  ),
              },
            ],
          }),
        )
      : null,
  );
}

export async function moneyPage(query: URLSearchParams, demo: Demo): Promise<RenderResult> {
  const caretaker = current()?.user.role === 'caretaker';
  const tab =
    caretaker && !['record', 'payments'].includes(query.get('tab') ?? '')
      ? 'record'
      : (query.get('tab') ?? 'record');
  const body =
    tab === 'import'
      ? await importTab(demo)
      : tab === 'exceptions'
        ? await exceptionsTab()
        : tab === 'payments'
          ? await paymentsTab()
          : await recordTab();
  const title = caretaker ? M.titleCaretaker : M.title;
  return {
    title,
    node: h(
      'div',
      { class: 'stack' },
      pageHead(title, caretaker ? M.leadCaretaker : M.lead),
      tabs(tab, caretaker),
      body,
    ),
  };
}

void plural;
