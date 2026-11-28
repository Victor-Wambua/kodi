import type { PayRequestView } from '../../../server/domain/payRequests.ts';
import type { LeaseBalance } from '../../../server/domain/ledger.ts';
import type { LeaseInfo } from '../../../server/domain/reports.ts';
import { SCENARIO_LABEL, SCENARIOS } from '../../../server/gateway/simulator.ts';
import { MOCK_GATEWAY_CAP_KES, PROVIDER_LABEL, type ProviderId } from '../../../shared/gateway.ts';
import { parseKes } from '../../../shared/money.ts';
import { api, ApiError, keyFor } from '../lib/api.ts';
import { announce } from '../lib/announce.ts';
import { button, notice, pageHead } from '../lib/components.ts';
import { append, h, nextId, replace } from '../lib/dom.ts';
import { formatKes } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

const P = S.pay;
/** About 1.5 s at first, then easing off. The last value repeats. */
const BACKOFF_MS = [1_500, 1_500, 2_000, 3_000, 4_000, 5_000];

type MyLease = LeaseInfo & { balance: LeaseBalance };

export async function payPage(leaseId: number): Promise<RenderResult> {
  const [leases, options, existing] = await Promise.all([
    api.get<MyLease[]>('/api/me/leases'),
    api.get<{ providers: ProviderId[]; allowScenarios: boolean }>('/api/pay/options'),
    api.get<PayRequestView[]>(`/api/pay/requests?leaseId=${leaseId}`),
  ]);
  const lease = leases.find((l) => l.leaseId === leaseId);
  if (!lease)
    return {
      title: P.title,
      node: h(
        'div',
        { class: 'stack' },
        pageHead(P.title),
        notice('bad', 'That lease is not on your account.'),
      ),
    };
  const owed = lease.balance.outstanding;
  const stage = h('div', { class: 'stack', 'aria-live': 'polite' });
  const keys = new Map<string, string>();
  const root = h('div', { class: 'stack-l' });

  // ---- progress -------------------------------------------------------------------------------------
  function showProgress(first: PayRequestView): void {
    let view = first;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const panel = h('div', { class: 'progress', role: 'group', 'aria-label': 'Payment progress' });
    const draw = (): void => {
      const done = view.status === 'succeeded';
      const bad =
        view.status === 'failed' || view.status === 'cancelled' || view.status === 'timed_out';
      const review = view.status === 'needs_review';
      const title = done
        ? P.paidTitle
        : review
          ? P.reviewTitle
          : bad
            ? P.failTitle
            : view.status === 'creating'
              ? P.sending
              : P.confirmingTitle;
      replace(
        panel,
        h(
          'h2',
          null,
          !done && !bad && !review ? h('span', { class: 'pulse', 'aria-hidden': 'true' }) : null,
          !done && !bad && !review ? ' ' : '',
          title,
        ),
        h(
          'p',
          null,
          done
            ? P.paidBody(formatKes(view.chargedKes))
            : review
              ? P.reviewBody
              : view.status === 'pending'
                ? `${view.message}`
                : view.message,
        ),
        view.provider === 'sandbox' && view.amountKes !== view.chargedKes
          ? h('p', { class: 'hint' }, P.sandboxNote(formatKes(view.amountKes)))
          : null,
        h(
          'p',
          { class: 'hint' },
          `${P.request(view.id)} · ${PROVIDER_LABEL[view.provider]} · ${formatKes(view.chargedKes)}${view.phoneMasked ? ` · ${view.phoneMasked}` : ''}`,
        ),
        done && view.paymentId
          ? h(
              'div',
              { class: 'cluster' },
              h('a', { class: 'btn btn--primary', href: `#/receipt/${view.paymentId}` }, P.receipt),
              h(
                'a',
                {
                  class: 'btn',
                  href: `#/pay/${leaseId}`,
                  onclick: () => setTimeout(() => location.reload(), 0),
                },
                P.again,
              ),
              h('a', { class: 'btn', href: '#/' }, P.back),
            )
          : null,
        bad
          ? h(
              'div',
              { class: 'cluster' },
              button(P.retry, { kind: 'primary', onclick: () => location.reload() }),
              h('a', { class: 'btn', href: '#/' }, P.back),
            )
          : null,
        review ? h('a', { class: 'btn', href: '#/' }, P.back) : null,
      );
      announce(title);
    };
    const settled = () =>
      ['succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review', 'creating'].includes(
        view.status,
      );
    const tick = async (): Promise<void> => {
      if (!document.contains(panel)) return;
      if (document.hidden) {
        document.addEventListener('visibilitychange', () => void tick(), { once: true });
        return;
      }
      try {
        view = await api.get<PayRequestView>(`/api/pay/requests/${view.id}`);
        draw();
      } catch (e) {
        if (e instanceof ApiError && e.retryAfterSeconds) {
          const wait = e.retryAfterSeconds * 1000;
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      // A timed-out prompt is watched a little longer: a late success moves it to "needs a person", never to paid.
      if (view.status === 'timed_out' && Date.now() > view.expiresAt + 45_000) return;
      if (view.status !== 'timed_out' && settled()) return;
      attempt += 1;
      timer = setTimeout(() => void tick(), BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
    };
    replace(stage, panel);
    draw();
    panel.setAttribute('tabindex', '-1');
    panel.focus();
    if (!settled() || view.status === 'timed_out') timer = setTimeout(() => void tick(), 1_200);
    window.addEventListener('hashchange', () => timer && clearTimeout(timer), { once: true });
  }

  // ---- form -----------------------------------------------------------------------------------------------
  const ids = { amount: nextId('amt'), phone: nextId('ph'), scn: nextId('scn') };
  const amountInput = h('input', {
    id: ids.amount,
    name: 'amount',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'off',
    enterkeyhint: 'next',
    value: String(owed),
    'aria-describedby': `${ids.amount}-hint ${ids.amount}-err`,
  });
  const phoneInput = h('input', {
    id: ids.phone,
    name: 'phone',
    type: 'tel',
    inputmode: 'tel',
    autocomplete: 'tel',
    enterkeyhint: 'go',
    'aria-describedby': `${ids.phone}-hint ${ids.phone}-err`,
  });
  const amountErr = h('p', { id: `${ids.amount}-err`, class: 'field-error', hidden: true });
  const phoneErr = h('p', { id: `${ids.phone}-err`, class: 'field-error', hidden: true });
  const summary = h('div', { 'aria-live': 'assertive' });
  const ackErr = h('p', { class: 'field-error', hidden: true, id: 'ack-err' });
  let provider: ProviderId = 'simulator';
  const radios: HTMLInputElement[] = [];
  const ack = h('input', { id: 'sbx-ack', type: 'checkbox', 'aria-describedby': 'ack-err' });
  const ackBox = h(
    'div',
    { class: 'stack-s', hidden: true },
    notice('warn', 'Before you use the sandbox', P.sandboxWarning),
    h('div', { class: 'check' }, ack, h('label', { for: 'sbx-ack' }, P.sandboxAck)),
    ackErr,
  );
  const scenario = h(
    'select',
    { id: ids.scn },
    ...SCENARIOS.map((s) => h('option', { value: s }, SCENARIO_LABEL[s])),
  );
  const scenarioBox = h(
    'div',
    { class: 'field', hidden: !options.allowScenarios },
    h('label', { for: ids.scn }, P.scenario),
    h('p', { class: 'hint' }, P.scenarioHint),
    scenario,
  );
  const sandboxNote = h('p', { class: 'hint', hidden: true });

  const setErr = (el: HTMLElement, input: HTMLElement | null, msg: string | null) => {
    el.textContent = msg ?? '';
    el.hidden = msg === null;
    if (input) {
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  };
  const syncProvider = () => {
    ackBox.hidden = provider !== 'sandbox';
    scenarioBox.hidden = !options.allowScenarios || provider === 'sandbox';
    sandboxNote.hidden = provider !== 'sandbox';
    const n = parseKes(amountInput.value);
    sandboxNote.textContent = provider === 'sandbox' ? P.sandboxNote(formatKes(n ?? owed)) : '';
  };

  const providerCards = h(
    'fieldset',
    null,
    h('legend', null, P.provider),
    ...(options.providers as ProviderId[]).map((p) => {
      const r = h('input', {
        type: 'radio',
        name: 'provider',
        value: p,
        id: `prov-${p}`,
        checked: p === 'simulator',
        onchange: () => {
          provider = p;
          syncProvider();
        },
      });
      radios.push(r);
      return h(
        'div',
        { class: 'check' },
        r,
        h(
          'label',
          { for: `prov-${p}` },
          h('strong', null, P.providers[p].title),
          h('br'),
          h('span', { class: 'muted' }, P.providers[p].body),
        ),
      );
    }),
  );

  const submit = button(P.submit, { kind: 'primary', type: 'submit', block: true });
  const form = h(
    'form',
    { class: 'form', novalidate: true, 'aria-label': P.title },
    summary,
    h(
      'div',
      { class: 'field' },
      h('label', { for: ids.amount }, P.amount),
      h('p', { class: 'hint', id: `${ids.amount}-hint` }, P.amountHint(formatKes(owed))),
      h('div', { class: 'input-prefix' }, h('span', { 'aria-hidden': 'true' }, 'KES'), amountInput),
      amountErr,
      h(
        'div',
        { class: 'cluster no-print' },
        button(P.full, {
          small: true,
          onclick: () => {
            amountInput.value = String(owed);
            syncProvider();
          },
        }),
        button('KES 8,000', {
          small: true,
          onclick: () => {
            amountInput.value = String(Math.min(8_000, owed));
            syncProvider();
          },
        }),
      ),
    ),
    h(
      'div',
      { class: 'field' },
      h('label', { for: ids.phone }, P.phone),
      h('p', { class: 'hint', id: `${ids.phone}-hint` }, P.phoneHint),
      phoneInput,
      phoneErr,
    ),
    providerCards,
    sandboxNote,
    ackBox,
    scenarioBox,
    submit,
  );
  amountInput.addEventListener('input', syncProvider);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    replace(summary);
    setErr(amountErr, amountInput, null);
    setErr(phoneErr, phoneInput, null);
    ackErr.hidden = true;
    const amount = parseKes(amountInput.value);
    let first: HTMLElement | null = null;
    if (amount === null || amount < 1) {
      setErr(amountErr, amountInput, S.errors.wholeShillings);
      first = amountInput;
    } else if (amount > owed) {
      setErr(amountErr, amountInput, P.onlyOwed);
      first = amountInput;
    } else if (provider === 'gateway' && amount > MOCK_GATEWAY_CAP_KES) {
      setErr(amountErr, amountInput, P.overCap);
      first = amountInput;
    }
    if (phoneInput.value.trim() === '') {
      setErr(phoneErr, phoneInput, 'Enter the Safaricom number that will get the prompt.');
      first ??= phoneInput;
    }
    if (provider === 'sandbox' && !ack.checked) {
      ackErr.textContent = S.errors.tick;
      ackErr.hidden = false;
      first ??= ack;
    }
    if (first || amount === null) {
      replace(summary, notice('bad', S.errors.fixCount(1)));
      first?.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = P.sending;
    try {
      const body = {
        leaseId,
        amountKes: amount,
        phone: phoneInput.value,
        provider,
        ...(options.allowScenarios && provider !== 'sandbox' ? { scenario: scenario.value } : {}),
        sandboxAcknowledged: provider === 'sandbox' && ack.checked,
      };
      // One key per distinct request: a double tap or a retry after a lost answer cannot create a second payment.
      const view = await api.post<PayRequestView>(
        '/api/pay/requests',
        body,
        keyFor(keys, 'pay', { ...body, phone: '' }),
      );
      replace(form);
      form.hidden = true;
      showProgress(view);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ApiError && err.field === 'phone') {
        setErr(phoneErr, phoneInput, msg);
        phoneInput.focus();
      } else if (err instanceof ApiError && err.field === 'amount') {
        setErr(amountErr, amountInput, msg);
        amountInput.focus();
      } else {
        const n = notice('bad', P.failTitle, msg);
        n.setAttribute('tabindex', '-1');
        replace(summary, n);
        n.focus();
      }
      submit.disabled = false;
      submit.textContent = P.submit;
    }
  });

  const resumable = existing.find((r) => r.status === 'pending' || r.status === 'creating');
  const offline = !navigator.onLine ? notice('warn', null, P.offline) : null;
  append(root, [
    pageHead(
      P.title,
      `${S.tenant.unitLine(lease.unitCode, lease.propertyName)}. ${P.lead}`,
      h('a', { class: 'btn', href: '#/' }, P.back),
    ),
    h('p', null, h('strong', null, `${P.balance} ${formatKes(owed)}`)),
    offline,
    resumable ? notice('info', null, P.resumed) : null,
    stage,
  ]);
  if (resumable) showProgress(resumable);
  else root.append(form);
  return { title: P.title, node: root };
}
