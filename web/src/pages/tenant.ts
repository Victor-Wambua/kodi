import type { LeaseInfo, TenantStatement } from '../../../server/domain/reports.ts';
import type { LeaseBalance } from '../../../server/domain/ledger.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  button,
  copyText,
  dataTable,
  empty,
  kv,
  notice,
  pageHead,
  sectionTitle,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatKes } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

const T = S.tenant;

type MyLease = LeaseInfo & { balance: LeaseBalance };

export async function tenantHome(): Promise<RenderResult> {
  const leases = await api.get<MyLease[]>('/api/me/leases');
  const sections = leases.map((l) => {
    const owed = l.balance.outstanding;
    return h(
      'section',
      { class: 'panel stack', 'aria-labelledby': `lease-${l.leaseId}` },
      h('h2', { id: `lease-${l.leaseId}` }, T.unitLine(l.unitCode, l.propertyName)),
      l.status === 'ended' ? notice('info', null, T.ended) : null,
      owed > 0
        ? h('p', null, `${T.owed} `, h('strong', { style: undefined }, formatKes(owed)))
        : h('p', null, T.nothingOwed),
      l.balance.credit > 0
        ? h('p', { class: 'muted' }, `${T.credit} ${formatKes(l.balance.credit)}.`)
        : null,
      h(
        'div',
        { class: 'cluster' },
        owed > 0
          ? h('a', { class: 'btn btn--primary', href: `#/pay/${l.leaseId}` }, T.payNow)
          : null,
        h('a', { class: 'btn', href: `#/statement/${l.leaseId}` }, T.viewStatement),
      ),
    );
  });
  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(T.homeTitle, T.homeLead),
    ...(sections.length ? sections : [empty(T.none)]),
  );
  return { title: T.homeTitle, node };
}

export async function statementsPage(): Promise<RenderResult> {
  const leases = await api.get<MyLease[]>('/api/me/leases');
  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(T.statementsTitle, T.statementsLead),
    leases.length
      ? h(
          'ul',
          { class: 'attention' },
          ...leases.map((l) =>
            h(
              'li',
              null,
              h(
                'div',
                null,
                h('strong', null, T.unitLine(l.unitCode, l.propertyName)),
                h(
                  'p',
                  { class: 'muted' },
                  `${formatDate(l.startDate)} to ${(l.endedOn ?? l.endDate) ? formatDate((l.endedOn ?? l.endDate) as string) : 'now'}`,
                ),
              ),
              h(
                'a',
                { class: 'btn btn--small', href: `#/statement/${l.leaseId}` },
                T.viewStatement,
              ),
            ),
          ),
        )
      : empty(T.none),
  );
  return { title: T.statementsTitle, node };
}

export async function statementPage(leaseId: number): Promise<RenderResult> {
  const st = await api.get<TenantStatement>(`/api/leases/${leaseId}/statement`);
  const l = st.lease;
  const text = T.statementShare(l.unitCode, formatKes(st.balance.outstanding), formatDate(st.asAt));
  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      T.statementTitle(l.unitCode),
      `${l.tenantName}, ${l.propertyName}. ${T.asAt(formatDate(st.asAt))}.`,
      h('button', { class: 'btn', type: 'button', onclick: () => window.print() }, S.common.print),
      button(S.common.share, {
        onclick: async () => {
          if ('share' in navigator) await navigator.share({ text }).catch(() => undefined);
          else
            toast(
              (await copyText(text)) ? S.common.copied : 'Select the text and copy it by hand.',
            );
        },
      }),
    ),
    kv([
      [S.lease.kv.rent, formatKes(l.rentKes)],
      [S.lease.kv.dueDay, String(l.dueDay)],
      [S.lease.owed, h('strong', null, formatKes(st.balance.outstanding))],
      [S.lease.credit, st.balance.credit ? formatKes(st.balance.credit) : S.lease.credit0],
    ]),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(S.lease.statement),
      dataTable({
        caption: S.lease.statementCaption,
        hideCaption: true,
        rows: st.lines,
        columns: [
          { label: S.lease.col.date, rowHeader: true, cell: (r) => formatDate(r.date) },
          {
            label: S.lease.col.what,
            cell: (r) =>
              h(
                'div',
                null,
                r.paymentId
                  ? h('a', { href: `#/receipt/${r.paymentId}` }, r.description)
                  : r.description,
                r.appliedTo?.length
                  ? h(
                      'small',
                      { class: 'muted' },
                      h('br'),
                      `Applied to: ${r.appliedTo.map((a) => `${a.label} ${formatKes(a.amountKes)}`).join('; ')}`,
                    )
                  : null,
              ),
          },
          {
            label: S.lease.col.billed,
            num: true,
            cell: (r) => (r.chargeKes ? formatKes(r.chargeKes) : ''),
          },
          {
            label: S.lease.col.paid,
            num: true,
            cell: (r) => (r.paymentKes ? formatKes(r.paymentKes) : ''),
          },
          { label: S.lease.col.balance, num: true, cell: (r) => formatKes(r.balanceKes) },
        ],
        empty: empty('Nothing has been billed yet.'),
      }),
    ),
    st.balance.outstanding > 0
      ? h(
          'p',
          { class: 'no-print' },
          h('a', { class: 'btn btn--primary', href: `#/pay/${leaseId}` }, T.payNow),
        )
      : null,
    h(
      'p',
      { class: 'muted' },
      'This statement shows only your own account. Questions about a line? Ask your landlord, and keep your M-Pesa messages.',
    ),
  );
  return { title: T.statementTitle(l.unitCode), node };
}
