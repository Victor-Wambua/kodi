import type { UserSummary } from '../../../server/auth.ts';
import type { TrialBalanceRow } from '../../../server/domain/journal.ts';
import type { BooksReport } from '../../../server/domain/books.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  button,
  buildForm,
  dataTable,
  empty,
  notice,
  openDialog,
  pageHead,
  status,
  type PropertyOption,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatAmount, formatDateTime, formatKes } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const R = S.records;

function tabs(active: string): HTMLElement {
  const items: [string, string][] = [
    ['log', R.tabs.log],
    ['books', R.tabs.books],
    ...(allowed('users.manage') ? ([['users', R.tabs.users]] as [string, string][]) : []),
  ];
  return h(
    'nav',
    { class: 'tabs no-print', 'aria-label': R.title },
    ...items.map(([k, label]) =>
      h(
        'a',
        { href: `#/audit?tab=${k}`, ...(k === active ? { 'aria-current': 'page' } : {}) },
        label,
      ),
    ),
  );
}

interface AuditRow {
  id: number;
  at: number;
  actor: string;
  role: string;
  action: string;
  entity: string;
  entityId: string;
  detail: Record<string, unknown>;
}

async function logTab(): Promise<HTMLElement> {
  const rows = await api.get<AuditRow[]>('/api/audit');
  if (!rows.length) return empty(R.log.none);
  return dataTable({
    caption: R.log.caption,
    hideCaption: true,
    rows,
    columns: [
      { label: R.log.col.when, rowHeader: true, cell: (r) => formatDateTime(r.at) },
      { label: R.log.col.who, cell: (r) => `${r.actor} (${r.role})` },
      { label: R.log.col.what, cell: (r) => r.action },
      {
        label: R.log.col.detail,
        cell: (r) =>
          h(
            'span',
            { class: 'mono' },
            `${r.entity} ${r.entityId}${Object.keys(r.detail).length ? ' ' + JSON.stringify(r.detail).slice(0, 140) : ''}`,
          ),
      },
    ],
  });
}

async function booksTab(): Promise<HTMLElement> {
  const b = await api.get<{ check: BooksReport; trialBalance: TrialBalanceRow[] }>('/api/books');
  return h(
    'div',
    { class: 'stack' },
    h('p', { class: 'muted' }, R.books.lead),
    b.check.ok
      ? notice('ok', R.books.ok, R.books.okBody(formatKes(b.check.debitTotal)))
      : notice('bad', R.books.bad, h('ul', null, ...b.check.problems.map((p) => h('li', null, p)))),
    h('h2', null, R.books.trial),
    dataTable({
      caption: R.books.trialCaption,
      hideCaption: true,
      rows: b.trialBalance,
      columns: [
        {
          label: R.books.col.account,
          rowHeader: true,
          cell: (r) => h('span', { class: 'mono' }, r.account),
        },
        { label: R.books.col.name, cell: (r) => r.name },
        { label: R.books.col.debit, num: true, cell: (r) => formatAmount(r.debit) },
        { label: R.books.col.credit, num: true, cell: (r) => formatAmount(r.credit) },
      ],
    }),
  );
}

async function usersTab(): Promise<HTMLElement> {
  const [users, props] = await Promise.all([
    api.get<UserSummary[]>('/api/users'),
    api.get<PropertyOption[]>('/api/properties'),
  ]);
  const U = R.users;
  const pin = (u: UserSummary) =>
    openDialog(`${U.resetPin}: ${u.name}`, (close) => [
      buildForm({
        name: 'Set a new PIN',
        fields: [
          {
            name: 'pin',
            label: U.form.pin,
            kind: 'password',
            required: true,
            hint: U.form.pinHint,
            inputmode: 'numeric',
            maxlength: 12,
            autocomplete: 'new-password',
            validate: (v) => (/^\d{6,12}$/.test(v) ? null : 'Use 6 to 12 digits.'),
          },
        ],
        submitLabel: U.resetPin,
        cancel: { label: S.common.cancel, onclick: close },
        onSubmit: async (v) => {
          await api.post(`/api/users/${u.id}/pin`, { pin: v.pin });
          close();
          toast(U.pinSaved);
        },
      }).el,
    ]);
  const add = () =>
    openDialog(U.add, (close) => [
      buildForm({
        name: 'Add a person',
        fields: [
          {
            name: 'username',
            label: U.form.username,
            required: true,
            maxlength: 40,
            autocomplete: 'off',
            validate: (v) =>
              /^[a-z0-9._-]{2,40}$/.test(v)
                ? null
                : 'Use lowercase letters, digits, dots or dashes.',
          },
          { name: 'name', label: U.form.name, required: true, maxlength: 80, autocomplete: 'off' },
          {
            name: 'role',
            label: U.form.role,
            kind: 'select',
            required: true,
            value: 'caretaker',
            options: [
              { value: 'agent', label: S.roles.agent },
              { value: 'caretaker', label: S.roles.caretaker },
              { value: 'owner', label: S.roles.owner },
            ],
          },
          {
            name: 'property',
            label: U.form.properties,
            kind: 'select',
            options: props.map((p) => ({ value: String(p.id), label: p.name })),
          },
          {
            name: 'pin',
            label: U.form.pin,
            kind: 'password',
            required: true,
            hint: U.form.pinHint,
            inputmode: 'numeric',
            maxlength: 12,
            autocomplete: 'new-password',
            validate: (v) => (/^\d{6,12}$/.test(v) ? null : 'Use 6 to 12 digits.'),
          },
        ],
        submitLabel: U.add,
        cancel: { label: S.common.cancel, onclick: close },
        onSubmit: async (v, key) => {
          await api.post(
            '/api/users',
            {
              username: v.username,
              name: v.name,
              role: v.role,
              pin: v.pin,
              propertyIds: v.role === 'caretaker' && v.property ? [Number(v.property)] : [],
            },
            key,
          );
          close();
          toast(U.saved);
          refresh();
        },
      }).el,
    ]);
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'cluster' }, button(U.add, { kind: 'primary', onclick: add })),
    dataTable({
      caption: U.caption,
      hideCaption: true,
      rows: users,
      columns: [
        {
          label: U.col.username,
          rowHeader: true,
          cell: (u) => h('span', { class: 'mono' }, u.username),
        },
        { label: U.col.name, cell: (u) => u.name },
        { label: U.col.role, cell: (u) => S.roles[u.role] },
        {
          label: U.col.status,
          cell: (u) => status(u.active ? 'ok' : 'warn', u.active ? U.active : U.off),
        },
        {
          label: U.col.actions,
          cardLabel: '',
          cell: (u) =>
            h(
              'div',
              { class: 'cluster' },
              button(U.resetPin, {
                small: true,
                ariaLabel: `${U.resetPin}: ${u.username}`,
                onclick: () => pin(u),
              }),
              button(u.active ? U.switchOff : U.switchOn, {
                small: true,
                ariaLabel: `${u.active ? U.switchOff : U.switchOn}: ${u.username}`,
                onclick: async () => {
                  await api
                    .post(`/api/users/${u.id}/active`, { active: !u.active })
                    .then(() => {
                      toast(U.toggled);
                      refresh();
                    })
                    .catch((e: Error) => toast(e.message));
                },
              }),
            ),
        },
      ],
    }),
  );
}

export async function recordsPage(query: URLSearchParams): Promise<RenderResult> {
  const tab = query.get('tab') ?? 'log';
  const body =
    tab === 'books'
      ? await booksTab()
      : tab === 'users' && allowed('users.manage')
        ? await usersTab()
        : await logTab();
  return {
    title: R.title,
    node: h('div', { class: 'stack' }, pageHead(R.title, R.lead), tabs(tab), body),
  };
}
