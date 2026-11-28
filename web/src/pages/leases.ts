import type { LeaseEvents, LeaseInfo } from '../../../server/domain/reports.ts';
import {
  noticeDraft,
  NOTICE_DISCLAIMER,
  NOTICE_TITLE,
  type NoticeKind,
} from '../../../shared/reminder.ts';
import { parseKes } from '../../../shared/money.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  button,
  copyText,
  dataTable,
  empty,
  notice,
  openDialog,
  pageHead,
  sectionTitle,
} from '../lib/components.ts';
import { h, nextId } from '../lib/dom.ts';
import { formatDate, formatKes } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { current } from '../lib/session.ts';
import { S } from '../strings.ts';

const L = S.leases;

function noticeDialog(l: LeaseInfo): void {
  openDialog(L.noticeTitle(l.unitCode), (close) => {
    const kindId = nextId('nk');
    const rentId = nextId('nr');
    const kind = h(
      'select',
      { id: kindId },
      ...(Object.keys(NOTICE_TITLE) as NoticeKind[]).map((k) =>
        h('option', { value: k }, NOTICE_TITLE[k]),
      ),
    );
    const rent = h('input', {
      id: rentId,
      type: 'text',
      inputmode: 'numeric',
      autocomplete: 'off',
    });
    const area = h('textarea', { 'aria-label': 'Notice text', rows: 10 });
    const sender = current()?.user.name.replace(/ \(demo\)$/, '') ?? 'Your landlord';
    const draw = () => {
      area.value = noticeDraft(kind.value as NoticeKind, {
        tenantName: l.tenantName,
        unitCode: l.unitCode,
        propertyName: l.propertyName,
        endDate: l.endedOn ?? l.endDate ?? l.startDate,
        senderName: sender,
        ...(parseKes(rent.value) ? { newRentKes: parseKes(rent.value) as number } : {}),
      });
    };
    kind.addEventListener('change', draw);
    rent.addEventListener('input', draw);
    draw();
    return [
      h('div', { class: 'field' }, h('label', { for: kindId }, L.noticeKind), kind),
      h('div', { class: 'field' }, h('label', { for: rentId }, L.noticeNewRent), rent),
      area,
      notice('warn', 'Not legal advice', NOTICE_DISCLAIMER),
      notice('info', null, S.common.notSent),
      h(
        'div',
        { class: 'dialog-actions' },
        button(S.common.close, { onclick: close }),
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

export async function leasesPage(): Promise<RenderResult> {
  const [ev, leases] = await Promise.all([
    api.get<LeaseEvents>('/api/lease-events'),
    api.get<LeaseInfo[]>('/api/leases'),
  ]);
  const byId = new Map(leases.map((l) => [l.leaseId, l]));
  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(L.title, L.lead),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(L.expiring),
      ev.expiring.length
        ? dataTable({
            caption: L.expiringCaption,
            hideCaption: true,
            rows: ev.expiring,
            columns: [
              {
                label: L.col.unit,
                rowHeader: true,
                cell: (l) => h('a', { href: `#/lease/${l.leaseId}` }, l.unitCode),
              },
              { label: L.col.tenant, cell: (l) => l.tenantName },
              { label: L.col.ends, cell: (l) => formatDate((l.endedOn ?? l.endDate) as string) },
              { label: L.col.left, num: true, cell: (l) => L.daysLeft(l.daysLeft) },
              {
                label: L.col.actions,
                cardLabel: '',
                cell: (l) =>
                  button(L.notice, {
                    small: true,
                    ariaLabel: `${L.notice}: ${l.unitCode}`,
                    onclick: () =>
                      byId.get(l.leaseId)
                        ? noticeDialog(byId.get(l.leaseId) as LeaseInfo)
                        : undefined,
                  }),
              },
            ],
          })
        : empty(L.noExpiring),
    ),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(L.vacant),
      ev.vacant.length
        ? dataTable({
            caption: L.vacantCaption,
            hideCaption: true,
            rows: ev.vacant,
            columns: [
              { label: L.col.unit, rowHeader: true, cell: (u) => h('strong', null, u.unitCode) },
              { label: L.col.property, cell: (u) => u.propertyName },
              { label: L.col.rent, num: true, cell: (u) => formatKes(u.rentKes) },
              {
                label: L.col.since,
                cell: (u) => (u.vacantSince ? formatDate(u.vacantSince) : L.never),
              },
              { label: L.col.last, cell: (u) => u.lastTenant ?? '' },
            ],
          })
        : empty(L.noVacant),
    ),
    h(
      'section',
      { class: 'stack' },
      sectionTitle(L.held),
      ev.endedWithDeposit.length
        ? dataTable({
            caption: L.heldCaption,
            hideCaption: true,
            rows: ev.endedWithDeposit,
            columns: [
              { label: L.col.unit, rowHeader: true, cell: (l) => h('strong', null, l.unitCode) },
              { label: L.col.tenant, cell: (l) => l.tenantName },
              { label: L.col.held, num: true, cell: (l) => formatKes(l.heldKes) },
              {
                label: L.col.actions,
                cardLabel: '',
                cell: (l) =>
                  h('a', { class: 'btn btn--small', href: `#/lease/${l.leaseId}` }, L.settle),
              },
            ],
          })
        : empty(L.noHeld),
    ),
  );
  return { title: L.title, node };
}
