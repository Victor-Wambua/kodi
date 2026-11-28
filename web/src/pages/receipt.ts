import type { Receipt } from '../../../server/domain/reports.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import { button, copyText, dataTable, kv, pageHead } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDateTime, formatKes, METHOD_LABEL } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { nairobiDate } from '../../../shared/time.ts';
import { S } from '../strings.ts';

const R = S.receipt;

export async function receiptPage(paymentId: number): Promise<RenderResult> {
  const r = await api.get<Receipt>(`/api/payments/${paymentId}/receipt`);
  const text = R.shareText(
    r.receiptNo,
    formatKes(r.amountKes),
    r.unitCode,
    formatDateTime(r.receivedAt),
    formatKes(r.balanceAfterKes),
  );
  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      `${R.title} ${r.receiptNo}`,
      `${r.propertyName}, ${r.unitCode}`,
      h('button', { class: 'btn', type: 'button', onclick: () => window.print() }, R.print),
      button(R.share, {
        onclick: async () => {
          if ('share' in navigator) await navigator.share({ text }).catch(() => undefined);
          else
            toast(
              (await copyText(text)) ? S.common.copied : 'Select the text and copy it by hand.',
            );
        },
      }),
      h('a', { class: 'btn', href: 'javascript:history.back()' }, S.common.back),
    ),
    h(
      'section',
      { class: 'panel stack' },
      kv([
        [R.number, h('span', { class: 'mono' }, r.receiptNo)],
        [R.amount, h('strong', null, formatKes(r.amountKes))],
        [R.when, formatDateTime(r.receivedAt)],
        [R.how, METHOD_LABEL[r.method] ?? r.method],
        ...(r.mpesaReceipt
          ? ([[R.mpesa, h('span', { class: 'mono' }, r.mpesaReceipt)]] as [string, HTMLElement][])
          : []),
        ...(r.payerMasked ? ([[R.from, r.payerMasked]] as [string, string][]) : []),
        [R.tenant, r.tenantName],
        [R.unit, `${r.unitCode}, ${r.propertyName}`],
      ]),
      dataTable({
        caption: R.appliedCaption,
        rows: r.appliedTo,
        columns: [
          { label: R.col.what, rowHeader: true, cell: (a) => a.label },
          { label: R.col.amount, num: true, cell: (a) => formatKes(a.amountKes) },
        ],
        footer:
          r.creditKes > 0
            ? [
                h(
                  'tr',
                  { role: 'row' },
                  h('td', { 'data-label': R.col.what }, R.credit),
                  h('td', { class: 'num', 'data-label': R.col.amount }, formatKes(r.creditKes)),
                ),
              ]
            : undefined,
      }),
      h('p', null, h('strong', null, `${R.balance}: ${formatKes(r.balanceAfterKes)}`)),
      h(
        'p',
        { class: 'muted' },
        `Printed ${nairobiDate(Date.now())}. A receipt from the Kodi demo: invented data, no real money.`,
      ),
    ),
  );
  return { title: `${R.title} ${r.receiptNo}`, node };
}
