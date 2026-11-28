import type { LeaseInfo } from '../../../server/domain/reports.ts';
import { parseKes } from '../../../shared/money.ts';
import { nairobiDate } from '../../../shared/time.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  button,
  buildForm,
  dataTable,
  empty,
  openDialog,
  pageHead,
  sectionTitle,
  status,
  type FieldSpec,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatKes } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

const T = S.setup;

interface PropertyRow {
  id: number;
  name: string;
  address: string;
  commissionBp: number;
  lateFeeMode: 'none' | 'flat' | 'percent';
  lateFeeFlatKes: number;
  lateFeePercentBp: number;
  lateFeeCapKes: number;
  unitCount: number;
}
interface UnitRow {
  id: number;
  code: string;
  rentKes: number;
  depositKes: number;
  propertyId: number;
  propertyName: string;
  charges: { id: number; kind: string; label: string; amountKes: number }[];
  currentLease: { leaseId: number; tenantName: string } | null;
}
interface TenantRow {
  id: number;
  name: string;
  phoneMasked: string | null;
  status: string;
  units: string[];
}

function tabs(active: string): HTMLElement {
  const items: [string, string][] = [
    ['properties', T.tabs.properties],
    ['units', T.tabs.units],
    ['tenants', T.tabs.tenants],
    ['lease', T.tabs.leases],
  ];
  return h(
    'nav',
    { class: 'tabs no-print', 'aria-label': T.title },
    ...items.map(([k, label]) =>
      h(
        'a',
        { href: `#/setup?tab=${k}`, ...(k === active ? { 'aria-current': 'page' } : {}) },
        label,
      ),
    ),
  );
}

function propertyFields(p?: PropertyRow): FieldSpec[] {
  const m = T.property;
  return [
    { name: 'name', label: m.name, required: true, maxlength: 80, value: p?.name ?? '' },
    { name: 'address', label: m.address, maxlength: 160, value: p?.address ?? '' },
    {
      name: 'commission',
      label: m.commission,
      kind: 'int',
      required: true,
      min: 0,
      max: 30,
      value: p ? p.commissionBp / 100 : 0,
      hint: m.commissionHint,
    },
    {
      name: 'mode',
      label: m.mode,
      kind: 'select',
      required: true,
      value: p?.lateFeeMode ?? 'none',
      options: Object.entries(m.modes).map(([value, label]) => ({ value, label })),
    },
    { name: 'flat', label: m.flat, kind: 'kes', min: 0, value: p?.lateFeeFlatKes ?? 0 },
    {
      name: 'percent',
      label: m.percent,
      kind: 'int',
      min: 0,
      max: 20,
      value: p ? p.lateFeePercentBp / 100 : 0,
    },
    {
      name: 'cap',
      label: m.cap,
      kind: 'kes',
      min: 0,
      value: p?.lateFeeCapKes ?? 0,
      hint: m.capHint,
    },
  ];
}

const propertyBody = (v: Record<string, string>) => ({
  name: v.name,
  address: v.address,
  commissionBp: Number(v.commission) * 100,
  lateFeeMode: v.mode,
  lateFeeFlatKes: parseKes(v.flat as string) ?? 0,
  lateFeePercentBp: Number(v.percent || 0) * 100,
  lateFeeCapKes: parseKes(v.cap as string) ?? 0,
});

async function propertiesTab(): Promise<HTMLElement> {
  const rows = await api.get<PropertyRow[]>('/api/properties');
  const edit = (p?: PropertyRow) =>
    openDialog(p ? `${T.property.edit}: ${p.name}` : T.property.add, (close) => [
      buildForm({
        name: p ? 'Change a property' : 'Add a property',
        fields: propertyFields(p),
        submitLabel: S.common.save,
        cancel: { label: S.common.cancel, onclick: close },
        onSubmit: async (v, key) => {
          if (p) await api.put(`/api/properties/${p.id}`, propertyBody(v));
          else await api.post('/api/properties', propertyBody(v), key);
          close();
          toast(T.property.saved);
          refresh();
        },
      }).el,
    ]);
  return h(
    'div',
    { class: 'stack' },
    h(
      'div',
      { class: 'cluster' },
      button(T.property.add, { kind: 'primary', onclick: () => edit() }),
    ),
    rows.length
      ? dataTable({
          caption: T.property.caption,
          hideCaption: true,
          rows,
          columns: [
            {
              label: T.property.col.name,
              rowHeader: true,
              cell: (p) =>
                h(
                  'span',
                  null,
                  h('strong', null, p.name),
                  p.address ? h('br') : null,
                  p.address ? h('small', { class: 'muted' }, p.address) : null,
                ),
            },
            { label: T.property.col.units, num: true, cell: (p) => String(p.unitCount) },
            {
              label: T.property.col.commission,
              num: true,
              cell: (p) => `${p.commissionBp / 100}%`,
            },
            {
              label: T.property.col.fees,
              cell: (p) =>
                p.lateFeeMode === 'none'
                  ? T.property.fees.none
                  : p.lateFeeMode === 'flat'
                    ? T.property.fees.flat(formatKes(p.lateFeeFlatKes))
                    : T.property.fees.percent(
                        p.lateFeePercentBp,
                        p.lateFeeCapKes ? `(up to ${formatKes(p.lateFeeCapKes)})` : '',
                      ),
            },
            {
              label: T.property.col.actions,
              cardLabel: '',
              cell: (p) =>
                button(T.property.edit, {
                  small: true,
                  ariaLabel: `${T.property.edit}: ${p.name}`,
                  onclick: () => edit(p),
                }),
            },
          ],
        })
      : empty('No properties yet.'),
  );
}

async function unitsTab(): Promise<HTMLElement> {
  const [units, props] = await Promise.all([
    api.get<UnitRow[]>('/api/units'),
    api.get<PropertyRow[]>('/api/properties'),
  ]);
  const add = () =>
    openDialog(T.unit.add, (close) => {
      const chargeRows = h('div', { class: 'stack-s' });
      const charges: { l: HTMLInputElement; a: HTMLInputElement }[] = [];
      const addCharge = () => {
        const n = charges.length + 1;
        const l = h('input', {
          type: 'text',
          'aria-label': `${T.unit.chargeLabel} ${n}`,
          maxlength: 60,
          autocomplete: 'off',
        });
        const a = h('input', {
          type: 'text',
          inputmode: 'numeric',
          'aria-label': `${T.unit.chargeAmount} ${n} (KES)`,
          autocomplete: 'off',
        });
        charges.push({ l, a });
        chargeRows.append(
          h(
            'div',
            { class: 'form-row' },
            l,
            h('div', { class: 'input-prefix' }, h('span', { 'aria-hidden': 'true' }, 'KES'), a),
          ),
        );
      };
      addCharge();
      return [
        buildForm({
          name: 'Add a unit',
          fields: [
            {
              name: 'propertyId',
              label: T.unit.property,
              kind: 'select',
              required: true,
              options: props.map((p) => ({ value: String(p.id), label: p.name })),
            },
            {
              name: 'code',
              label: T.unit.code,
              required: true,
              hint: T.unit.codeHint,
              maxlength: 12,
              autocomplete: 'off',
              validate: (v) =>
                /^[A-Za-z0-9]{2,12}$/.test(v) ? null : 'Use 2 to 12 letters and digits, like A101.',
            },
            { name: 'rentKes', label: T.unit.rent, kind: 'kes', required: true, min: 0 },
            { name: 'depositKes', label: T.unit.deposit, kind: 'kes', required: true, min: 0 },
          ],
          submitLabel: T.unit.add,
          cancel: { label: S.common.cancel, onclick: close },
          extra: h(
            'fieldset',
            null,
            h('legend', null, T.unit.charges),
            h('p', { class: 'hint' }, T.unit.chargeHint),
            chargeRows,
            button('Add another charge', {
              small: true,
              onclick: () => (charges.length < 10 ? addCharge() : undefined),
            }),
          ),
          onSubmit: async (v, key) => {
            const list = charges
              .filter((c) => c.l.value.trim() && c.a.value.trim())
              .map((c) => ({
                kind: 'service',
                label: c.l.value.trim(),
                amountKes: parseKes(c.a.value),
              }));
            if (list.some((c) => c.amountKes === null)) throw new Error(S.errors.wholeShillings);
            await api.post(
              '/api/units',
              {
                propertyId: Number(v.propertyId),
                code: v.code,
                rentKes: parseKes(v.rentKes as string),
                depositKes: parseKes(v.depositKes as string),
                charges: list,
              },
              key,
            );
            close();
            toast(T.unit.saved);
            refresh();
          },
        }).el,
      ];
    });
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'cluster' }, button(T.unit.add, { kind: 'primary', onclick: add })),
    dataTable({
      caption: T.unit.caption,
      hideCaption: true,
      rows: units,
      columns: [
        { label: T.unit.col.code, rowHeader: true, cell: (u) => h('strong', null, u.code) },
        { label: T.unit.col.property, cell: (u) => u.propertyName },
        { label: T.unit.col.rent, num: true, cell: (u) => formatKes(u.rentKes) },
        { label: T.unit.col.deposit, num: true, cell: (u) => formatKes(u.depositKes) },
        {
          label: T.unit.col.charges,
          cell: (u) =>
            u.charges.length
              ? u.charges.map((c) => `${c.label} ${formatKes(c.amountKes)}`).join(', ')
              : S.common.none,
        },
        {
          label: T.unit.col.tenant,
          cell: (u) =>
            u.currentLease
              ? h('a', { href: `#/lease/${u.currentLease.leaseId}` }, u.currentLease.tenantName)
              : status('warn', T.unit.vacant),
        },
      ],
    }),
  );
}

async function tenantsTab(): Promise<HTMLElement> {
  const rows = await api.get<TenantRow[]>('/api/tenants');
  const add = () =>
    openDialog(T.tenant.add, (close) => [
      buildForm({
        name: 'Add a tenant',
        fields: [
          {
            name: 'name',
            label: T.tenant.name,
            required: true,
            maxlength: 80,
            autocomplete: 'off',
          },
          {
            name: 'phone',
            label: T.tenant.phone,
            kind: 'tel',
            hint: T.tenant.phoneHint,
            autocomplete: 'off',
            enterkeyhint: 'done',
          },
        ],
        submitLabel: T.tenant.add,
        cancel: { label: S.common.cancel, onclick: close },
        onSubmit: async (v, key) => {
          await api.post('/api/tenants', { name: v.name, phone: v.phone }, key);
          close();
          toast(T.tenant.saved);
          refresh();
        },
      }).el,
    ]);
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'cluster' }, button(T.tenant.add, { kind: 'primary', onclick: add })),
    dataTable({
      caption: T.tenant.caption,
      hideCaption: true,
      rows,
      columns: [
        { label: T.tenant.col.name, rowHeader: true, cell: (t) => h('strong', null, t.name) },
        { label: T.tenant.col.phone, cell: (t) => t.phoneMasked ?? S.common.none },
        { label: T.tenant.col.units, cell: (t) => t.units.join(', ') || S.common.none },
        {
          label: T.tenant.col.status,
          cell: (t) =>
            status(
              t.status === 'active' ? 'ok' : 'info',
              t.status === 'active' ? T.tenant.active : T.tenant.former,
            ),
        },
      ],
    }),
  );
}

async function leaseTab(): Promise<HTMLElement> {
  const [units, tenants, leases] = await Promise.all([
    api.get<UnitRow[]>('/api/units'),
    api.get<TenantRow[]>('/api/tenants'),
    api.get<LeaseInfo[]>('/api/leases'),
  ]);
  void leases;
  const L = T.lease;
  const form = buildForm({
    name: 'Start a lease',
    fields: [
      {
        name: 'unitId',
        label: L.unit,
        kind: 'select',
        required: true,
        options: units.map((u) => ({
          value: String(u.id),
          label: `${u.code} · ${u.propertyName}${u.currentLease ? ' (occupied)' : ' (vacant)'}`,
        })),
      },
      {
        name: 'tenantId',
        label: L.tenant,
        kind: 'select',
        required: true,
        options: tenants.map((t) => ({ value: String(t.id), label: t.name })),
      },
      {
        name: 'startDate',
        label: L.start,
        kind: 'date',
        required: true,
        value: nairobiDate(Date.now()),
      },
      { name: 'endDate', label: L.end, kind: 'date', hint: L.endHint },
      {
        name: 'dueDay',
        label: L.dueDay,
        kind: 'int',
        required: true,
        min: 1,
        max: 28,
        value: 5,
        hint: L.dueDayHint,
      },
      { name: 'graceDays', label: L.grace, kind: 'int', required: true, min: 0, max: 30, value: 5 },
      { name: 'rentKes', label: L.rent, kind: 'kes', min: 0, hint: L.rentHint },
      { name: 'depositKes', label: L.deposit, kind: 'kes', min: 0, hint: L.depositHint },
    ],
    submitLabel: L.add,
    onSubmit: async (v, key) => {
      await api.post(
        '/api/leases',
        {
          unitId: Number(v.unitId),
          tenantId: Number(v.tenantId),
          startDate: v.startDate,
          endDate: v.endDate || null,
          dueDay: Number(v.dueDay),
          graceDays: Number(v.graceDays),
          rentKes: v.rentKes ? parseKes(v.rentKes) : null,
          depositKes: v.depositKes ? parseKes(v.depositKes) : null,
        },
        key,
      );
      toast(L.saved);
      refresh();
    },
  });
  return h('div', { class: 'stack' }, form.el);
}

export async function setupPage(query: URLSearchParams): Promise<RenderResult> {
  const tab = query.get('tab') ?? 'properties';
  const body =
    tab === 'units'
      ? await unitsTab()
      : tab === 'tenants'
        ? await tenantsTab()
        : tab === 'lease'
          ? await leaseTab()
          : await propertiesTab();
  void sectionTitle;
  return {
    title: T.title,
    node: h('div', { class: 'stack' }, pageHead(T.title, T.lead), tabs(tab), body),
  };
}
