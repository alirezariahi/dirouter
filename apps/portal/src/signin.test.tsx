/** Sign-in with a mobile number, social accounts and the captcha in the portal (card 36.4). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './app';
import { I18nProvider } from './lib/i18n-provider';
import { navigate } from './lib/router';
import { signOut } from './lib/session';

type Route = (body: Record<string, unknown>) => { status: number; body?: unknown };

function mockApi(routes: Record<string, Route>) {
  const calls: { route: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const path = new URL(input).pathname.replace(/^\/api\/v1/, '');
      const name = `${init?.method ?? 'GET'} ${path}`;
      const sent = (init?.body ? JSON.parse(init.body as string) : {}) as Record<string, unknown>;
      calls.push({ route: name, body: sent });
      const route = routes[name];
      const { status, body } = route ? route(sent) : { status: 404, body: { title: 'not found' } };
      return Promise.resolve(
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

const renderApp = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>
        <App />
      </I18nProvider>
    </QueryClientProvider>,
  );

const config = (extra: Record<string, unknown> = {}) => ({
  signupEnabled: true,
  passwordSignup: true,
  oidc: { enabled: false },
  google: { enabled: false },
  github: { enabled: false },
  telegram: { enabled: false },
  phone: { enabled: true },
  captcha: { enabled: false },
  welcomeCreditUsd: '1.5',
  welcomeRequiresPhone: true,
  ...extra,
});
const account = (extra: Record<string, unknown> = {}) => ({
  id: 'u',
  email: 'p1@phone.users.invalid',
  name: 'Sara',
  emailVerified: false,
  hasEmail: false,
  phone: '+98912***6789',
  phoneVerified: true,
  verified: true,
  organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
  ...extra,
});
const wallet = () => ({
  status: 200,
  body: {
    prepaid: true,
    wallet: { id: 'w', balanceUsd: '1.50000000', heldUsd: '0', availableUsd: '1.50000000' },
  },
});
const challenge = { challengeId: 'otp_1', phone: '+98912***6789', resendAfterSeconds: 60 };
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

beforeEach(() => {
  localStorage.setItem('dirouter.portal.lang', 'en');
});
afterEach(async () => {
  cleanup();
  await signOut();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).turnstile;
  navigate('/', true);
});

describe('sign-in with a mobile number', () => {
  it('signs up with a number and the SMS code', async () => {
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 401 }),
      'GET /portal/config': () => ({ status: 200, body: config() }),
      'POST /portal/phone/start': () => ({ status: 200, body: challenge }),
      'POST /portal/phone/verify': (body) =>
        body.code === '123456'
          ? { status: 200, body: { accessToken: 'token', created: true } }
          : { status: 400, body: { detail: 'The code is wrong; 4 attempts left' } },
      'GET /auth/me': () => ({ status: 200, body: account() }),
      'GET /orgs/org1/wallet': wallet,
    });
    navigate('/signup', true);
    renderApp();
    // The welcome credit is tied to the number, and the number is the first way in.
    expect(await screen.findByText(/after you verify your mobile number/)).toBeTruthy();
    type('Name', 'Sara');
    type('Mobile number', '0912 345 6789');
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    expect(await screen.findByText('+98912***6789')).toBeTruthy();
    // The pause before another code is shown as a countdown.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Send again in/ }).disabled).toBe(
      true,
    );
    type('Verification code', '000000');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByText('The code is wrong; 4 attempts left')).toBeTruthy();
    type('Verification code', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/app');
    });
    expect(calls.find((c) => c.route === 'POST /portal/phone/start')?.body).toEqual({
      phone: '0912 345 6789',
    });
    expect(calls.filter((c) => c.route === 'POST /portal/phone/verify').at(-1)?.body).toEqual({
      challengeId: 'otp_1',
      code: '123456',
      name: 'Sara',
    });
    // An account without an email address is not asked to verify one, nor its number again.
    expect((await screen.findAllByText('$1.50')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Your email address is not verified yet.')).toBeNull();
    expect(screen.queryByText('Your mobile number is not verified yet.')).toBeNull();
  });

  it('asks for a name when the number that signs in has no account yet', async () => {
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 401 }),
      'GET /portal/config': () => ({ status: 200, body: config() }),
      'POST /portal/phone/start': () => ({ status: 200, body: challenge }),
      'POST /portal/phone/verify': (body) =>
        body.name
          ? { status: 200, body: { accessToken: 'token', created: true } }
          : { status: 422, body: { detail: 'name is required', code: 'validation_failed' } },
      'GET /auth/me': () => ({ status: 200, body: account() }),
      'GET /orgs/org1/wallet': wallet,
    });
    navigate('/signin', true);
    renderApp();
    type(await screen.findByLabelText('Mobile number').then(() => 'Mobile number'), '09123456789');
    expect(screen.queryByLabelText('Name')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    await screen.findByText('+98912***6789');
    type('Verification code', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByText(/This number has no account yet/)).toBeTruthy();
    type('Name', 'Sara');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/app');
    });
    // The same code is sent again, now with the name.
    expect(calls.filter((c) => c.route === 'POST /portal/phone/verify').map((c) => c.body)).toEqual(
      [
        { challengeId: 'otp_1', code: '123456' },
        { challengeId: 'otp_1', code: '123456', name: 'Sara' },
      ],
    );
  });

  it('switches to email and password, and offers only the configured social sign-ins', async () => {
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 401 }),
      'GET /portal/config': () => ({
        status: 200,
        body: config({
          google: { enabled: true },
          github: { enabled: true },
          telegram: { enabled: true, botName: 'dirouter_bot' },
        }),
      }),
      'POST /portal/oauth/start': () => ({
        status: 200,
        body: { authorizationUrl: `${window.location.origin}/signin#provider` },
      }),
    });
    navigate('/signin', true);
    renderApp();
    await screen.findByLabelText('Mobile number');
    fireEvent.click(screen.getByRole('tab', { name: 'Email' }));
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.queryByLabelText('Mobile number')).toBeNull();
    expect(screen.queryByRole('button', { name: /Continue with SSO/ })).toBeNull();
    expect(screen.getByTestId('telegram-login').querySelector('script')?.dataset).toMatchObject({
      telegramLogin: 'dirouter_bot',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with GitHub' }));
    await waitFor(() => {
      expect(calls.find((c) => c.route === 'POST /portal/oauth/start')?.body).toEqual({
        provider: 'github',
      });
    });
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeTruthy();
  });

  it('a provider sign-in into an account with a second factor asks for the code and sends it', async () => {
    const urls: string[] = [];
    mockApi({
      'POST /auth/refresh': () => ({ status: 401, body: { title: 'no session' } }),
      'GET /portal/config': () => ({ status: 200, body: config() }),
      'GET /auth/me': () => ({ status: 200, body: account() }),
    });
    const routed = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = new URL(typeof input === 'string' ? input : window.location.href);
      if (!url.pathname.endsWith('/portal/oauth/callback'))
        return (routed as typeof fetch)(input, init);
      // Nothing secret in the address: everything goes in the POST body.
      expect(init?.method).toBe('POST');
      expect(url.search).toBe('');
      const sent = JSON.parse(init?.body as string) as Record<string, string>;
      urls.push(new URLSearchParams(sent).toString());
      const given = sent.mfaCode;
      const problem = (code: string, detail: string) =>
        new Response(JSON.stringify({ code, detail }), { status: 401 });
      if (!given) return Promise.resolve(problem('mfa_required', 'A second factor is required'));
      if (given !== '123456')
        return Promise.resolve(problem('invalid_credentials', 'Invalid second factor'));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            accessToken: 'token',
            expiresIn: 900,
            user: { id: 'u', email: 'a@b.c' },
          }),
          { status: 200 },
        ),
      );
    });
    navigate('/oauth/callback?code=the-code&state=the-state', true);
    renderApp();
    const field = await screen.findByLabelText('Two-factor code');
    fireEvent.change(field, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByText('Invalid second factor')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Two-factor code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/app');
    });
    expect(urls).toEqual([
      'code=the-code&state=the-state',
      'code=the-code&state=the-state&mfaCode=000000',
      'code=the-code&state=the-state&mfaCode=123456',
    ]);
  });

  it('a signed-in account without a verified number is asked for one and verifies it', async () => {
    let verified = false;
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 200, body: { accessToken: 'token' } }),
      'GET /portal/config': () => ({ status: 200, body: config() }),
      'GET /auth/me': () => ({
        status: 200,
        body: account({
          email: 'dev@example.com',
          emailVerified: true,
          hasEmail: true,
          phone: verified ? '+98912***6789' : null,
          phoneVerified: verified,
        }),
      }),
      'GET /orgs/org1/wallet': wallet,
      'POST /portal/phone/link/start': () => ({ status: 200, body: challenge }),
      'POST /portal/phone/link/verify': () => {
        verified = true;
        return { status: 200, body: { verified: true, phone: '+98912***6789' } };
      },
    });
    navigate('/app', true);
    renderApp();
    expect(await screen.findByText('Your mobile number is not verified yet.')).toBeTruthy();
    type('Mobile number', '09123456789');
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    await screen.findByText('+98912***6789');
    type('Verification code', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByText('Your mobile number is verified.')).toBeTruthy();
    expect(calls.find((c) => c.route === 'POST /portal/phone/link/verify')?.body).toEqual({
      challengeId: 'otp_1',
      code: '123456',
    });
  });
});

describe('captcha', () => {
  it('verifying a number on the signed-in account waits for the captcha and sends its answer', async () => {
    let answer: (token: string) => void = () => undefined;
    (window as unknown as Record<string, unknown>).turnstile = {
      render: (_element: HTMLElement, options: { callback: (t: string) => void }) => {
        answer = options.callback;
        return 1;
      },
    };
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 200, body: { accessToken: 'token' } }),
      'GET /portal/config': () => ({
        status: 200,
        body: config({ captcha: { enabled: true, provider: 'turnstile', siteKey: 'site-key' } }),
      }),
      'GET /auth/me': () => ({
        status: 200,
        body: account({ hasEmail: true, emailVerified: true, phone: null, phoneVerified: false }),
      }),
      'GET /orgs/org1/wallet': wallet,
      'POST /portal/phone/link/start': () => ({ status: 200, body: challenge }),
    });
    navigate('/app', true);
    renderApp();
    await screen.findByText('Your mobile number is not verified yet.');
    type('Mobile number', '09123456789');
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    expect(await screen.findByText('Confirm that you are not a robot first.')).toBeTruthy();
    expect(calls.some((c) => c.route === 'POST /portal/phone/link/start')).toBe(false);
    act(() => {
      answer('solved');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    await screen.findByText('+98912***6789');
    expect(calls.find((c) => c.route === 'POST /portal/phone/link/start')?.body).toEqual({
      phone: '09123456789',
      captchaToken: 'solved',
    });
  });

  it('password sign-in waits for the captcha and sends its answer', async () => {
    const rendered: string[] = [];
    let answer: (token: string) => void = () => undefined;
    (window as unknown as Record<string, unknown>).turnstile = {
      render: (
        _element: HTMLElement,
        options: { sitekey: string; callback: (t: string) => void },
      ) => {
        rendered.push(options.sitekey);
        answer = options.callback;
        return rendered.length;
      },
    };
    /** The visitor solves the widget that is on the page now. */
    const solve = () => {
      act(() => {
        answer(`answer-${String(rendered.length)}`);
      });
    };
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 401 }),
      'GET /portal/config': () => ({
        status: 200,
        body: config({
          phone: { enabled: false },
          captcha: { enabled: true, provider: 'turnstile', siteKey: 'site-key' },
        }),
      }),
      'POST /auth/login': (body) =>
        body.password === 'right-password'
          ? { status: 200, body: { accessToken: 'token' } }
          : { status: 401, body: { detail: 'Invalid credentials' } },
      'GET /auth/me': () => ({
        status: 200,
        body: account({ hasEmail: true, emailVerified: true }),
      }),
      'GET /orgs/org1/wallet': wallet,
    });
    navigate('/signin', true);
    renderApp();
    type(await screen.findByLabelText('Email').then(() => 'Email'), 'dev@example.com');
    type(/Password/, 'wrong-password');
    // Before the captcha is solved nothing is sent.
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Confirm that you are not a robot first.')).toBeTruthy();
    expect(calls.some((c) => c.route === 'POST /auth/login')).toBe(false);
    await waitFor(() => {
      expect(rendered).toEqual(['site-key']);
    });
    solve();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Invalid credentials')).toBeTruthy();
    // A failed attempt used the answer up: the widget is drawn again for a new one.
    await waitFor(() => {
      expect(rendered).toHaveLength(2);
    });
    type(/Password/, 'right-password');
    solve();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/app');
    });
    const logins = calls.filter((c) => c.route === 'POST /auth/login').map((c) => c.body);
    expect(logins[0]).toMatchObject({ captchaToken: 'answer-1' });
    expect(logins.at(-1)).toMatchObject({ captchaToken: 'answer-2', password: 'right-password' });
  });
});

describe('management keys (card 36.3)', () => {
  it('creates a management key, shows it once with a sample request, and revokes it', async () => {
    let keys = [
      {
        id: 'mtk_old',
        name: 'old-backend',
        prefix: 'drm_oldoldol',
        expiresAt: null,
        lastUsedAt: null,
        createdAt: '2026-11-01T10:00:00.000Z',
      },
    ];
    const calls = mockApi({
      'POST /auth/refresh': () => ({ status: 200, body: { accessToken: 'token' } }),
      'GET /portal/config': () => ({ status: 200, body: config({ phone: { enabled: false } }) }),
      'GET /auth/me': () => ({
        status: 200,
        body: account({ email: 'dev@example.com', hasEmail: true, emailVerified: true }),
      }),
      'GET /orgs/org1/keys': () => ({ status: 200, body: [] }),
      'GET /orgs/org1/management-keys': () => ({ status: 200, body: keys }),
      'POST /orgs/org1/management-keys': (body) => {
        keys = [
          ...keys,
          {
            id: 'mtk_new',
            name: String(body.name),
            prefix: 'drm_newnewne',
            expiresAt: null,
            lastUsedAt: null,
            createdAt: '2026-12-02T10:00:00.000Z',
          },
        ];
        return { status: 201, body: { id: 'mtk_new', key: 'drm_newnewnew-secret' } };
      },
      'DELETE /orgs/org1/management-keys/mtk_old': () => {
        keys = keys.filter((k) => k.id !== 'mtk_old');
        return { status: 204 };
      },
    });
    navigate('/app/keys', true);
    renderApp();
    expect(await screen.findByText('old-backend')).toBeTruthy();
    expect(screen.getByText(/It cannot send model requests/)).toBeTruthy();
    type('Management key name', 'billing-service');
    fireEvent.click(screen.getByRole('button', { name: 'Create management key' }));
    // Shown once, together with a request that creates a key with a budget.
    expect(await screen.findByText('drm_newnewnew-secret')).toBeTruthy();
    expect(screen.getByText('This management key is shown only this once.')).toBeTruthy();
    const sample = screen.getByText(/provisioning\/keys/).textContent;
    expect(sample).toContain('Authorization: Bearer drm_newnewnew-secret');
    expect(sample).toContain('"budgets":[{"period":"monthly","limitUsd":"25"}]');
    expect(calls.find((c) => c.route === 'POST /orgs/org1/management-keys')?.body).toEqual({
      name: 'billing-service',
    });
    expect(await screen.findByText('billing-service')).toBeTruthy();

    const row = screen.getByText('old-backend').closest('li');
    fireEvent.click(row?.querySelector('button') as HTMLButtonElement);
    await waitFor(() => {
      expect(screen.queryByText('old-backend')).toBeNull();
    });
    expect(calls.some((c) => c.route === 'DELETE /orgs/org1/management-keys/mtk_old')).toBe(true);
  });
});
