import { DEMO_ACCOUNTS, type Demo } from '../runtime/runtime.ts';
import { ApiError } from '../lib/api.ts';
import { buildForm, notice } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { signIn } from '../lib/session.ts';
import { S } from '../strings.ts';

export function signInPage(
  demo: Demo,
  onDone: () => void,
  message: 'locked' | 'signed_out' | null,
  ready: Promise<unknown>,
): HTMLElement {
  const form = buildForm({
    name: 'Sign in',
    submitLabel: S.signin.submit,
    fields: [
      {
        name: 'username',
        label: S.signin.username,
        required: true,
        autocomplete: 'username',
        maxlength: 40,
        enterkeyhint: 'next',
      },
      {
        name: 'pin',
        label: S.signin.pin,
        kind: 'password',
        required: true,
        autocomplete: 'current-password',
        inputmode: 'numeric',
        maxlength: 12,
        hint: S.signin.pinHint,
        enterkeyhint: 'go',
      },
    ],
    onSubmit: async (v) => {
      try {
        // The page is painted before the demo's database has finished starting; sign-in waits for it.
        await ready;
        await signIn(v.username as string, v.pin as string);
      } catch (e) {
        if (e instanceof ApiError && e.status === 429) throw new ApiError(429, e.code, e.message);
        throw e;
      }
      onDone();
    },
  });

  const accounts = h(
    'ul',
    { class: 'accounts' },
    ...DEMO_ACCOUNTS.map((a) =>
      h(
        'li',
        null,
        h('div', null, h('strong', null, a.label), h('p', { class: 'muted' }, a.note)),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn--small',
            'aria-label': `${S.signin.use}: ${a.label}`,
            onclick: () => {
              form.set('username', a.username);
              form.set('pin', demo.pin);
              form.field('pin').input.focus();
            },
          },
          S.signin.use,
        ),
      ),
    ),
  );

  void ready.then(
    () => {
      const el = document.getElementById('starting');
      if (el) {
        // Once ready the line is no longer shown; it is only announced to a screen reader.
        el.className = 'sr-only';
        el.textContent = S.signin.ready;
      }
    },
    () => undefined,
  );

  return h(
    'div',
    { class: 'signin' },
    h(
      'div',
      { class: 'stack' },
      h('h1', { id: 'page-title', tabindex: '-1' }, S.signin.title),
      h('p', { class: 'muted' }, S.signin.lead),
      message
        ? notice('info', null, message === 'locked' ? S.signin.locked : S.signin.signedOut)
        : null,
    ),
    h('p', { class: 'hint', role: 'status', id: 'starting' }, S.signin.starting),
    form.el,
    h(
      'section',
      { class: 'stack-s', 'aria-labelledby': 'demo-acc' },
      h('h2', { id: 'demo-acc' }, S.signin.demoAccounts),
      h('p', { class: 'muted' }, S.signin.pinIs(demo.pin)),
      accounts,
    ),
  );
}
