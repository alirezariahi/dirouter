/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from './i18n';
import { resetSessionForTests } from './lib/session';
import { makeRouter } from './router';
import { SettingsProvider } from './settings';

// jsdom lacks these two (cmdk needs ResizeObserver).
Object.defineProperty(globalThis, 'ResizeObserver', {
  writable: true,
  value: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});
Object.defineProperty(Element.prototype, 'scrollIntoView', {
  writable: true,
  value: () => undefined,
});
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

type Handler = (path: string, init: RequestInit) => { status: number; body?: unknown } | undefined;
const USER = {
  id: 'usr_1',
  email: 'o@example.com',
  name: 'Owner',
  organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role: 'OWNER' }],
};
/** Fake API; default: a signed-in user. */
function mockApi(handler: Handler = () => undefined) {
  const calls: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      calls.push({ path, init });
      const r =
        handler(path, init) ??
        (path === '/auth/refresh'
          ? { status: 200, body: { accessToken: 'tok' } }
          : path === '/auth/me'
            ? { status: 200, body: USER }
            : { status: 200, body: {} });
      return Promise.resolve(
        new Response(r.body === undefined ? null : JSON.stringify(r.body), {
          status: r.status,
          headers: {
            'content-type': r.status >= 400 ? 'application/problem+json' : 'application/json',
          },
        }),
      );
    }),
  );
  return calls;
}

async function renderApp(path = '/') {
  const router = makeRouter(createMemoryHistory({ initialEntries: [path] }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsProvider>
        <RouterProvider router={router} />
      </SettingsProvider>
    </QueryClientProvider>,
  );
  await act(async () => {
    await router.load();
  });
  return router;
}

describe('dashboard shell', () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(async () => {
    localStorage.clear();
    resetSessionForTests();
    mockApi();
    setupI18n('fa');
    await i18n.changeLanguage('fa');
  });

  it('starts in Persian, right to left', async () => {
    await renderApp();
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('fa');
    expect(await screen.findByRole('link', { name: 'نمای کلی' })).toBeTruthy();
  });

  it('switching the language flips the page direction and remembers it', async () => {
    await renderApp();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('زبان'), { target: { value: 'en' } });
    });
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.documentElement.lang).toBe('en');
    expect(await screen.findByRole('link', { name: 'Overview' })).toBeTruthy();
    expect(localStorage.getItem('dirouter.lang')).toBe('en');
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'fa' } });
    });
    expect(document.documentElement.dir).toBe('rtl');
  });

  it('switches to the dark theme', async () => {
    await renderApp();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('تم'), { target: { value: 'dark' } });
    });
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('opens the command palette with Ctrl+K and navigates', async () => {
    const router = await renderApp();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    });
    const input = await screen.findByPlaceholderText('به کجا برویم؟');
    expect(input).toBeTruthy();
    await act(async () => {
      fireEvent.click(await screen.findByRole('option', { name: 'لاگ درخواست‌ها' }));
    });
    expect(router.state.location.pathname).toBe('/logs');
  });

  it('shows a not-found state for unknown pages', async () => {
    await renderApp('/does-not-exist');
    expect(await screen.findByText('صفحه پیدا نشد')).toBeTruthy();
  });
});

describe('sign-in and setup', () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(async () => {
    localStorage.clear();
    resetSessionForTests();
    setupI18n('fa');
    await i18n.changeLanguage('fa');
  });

  const signedOut =
    (setupRequired: boolean, extra: Handler = () => undefined): Handler =>
    (path, init) =>
      extra(path, init) ??
      (path === '/auth/refresh'
        ? { status: 401, body: { status: 401, code: 'unauthenticated' } }
        : path === '/auth/setup'
          ? { status: 200, body: { required: setupRequired } }
          : undefined);

  it('sends a signed-out visitor to the login page, or to setup on a fresh install', async () => {
    mockApi(signedOut(false));
    let router = await renderApp('/keys');
    expect(router.state.location.pathname).toBe('/login');
    cleanup();
    resetSessionForTests();
    mockApi(signedOut(true));
    router = await renderApp('/');
    expect(router.state.location.pathname).toBe('/setup');
  });

  it('shows precise Persian errors for a wrong password and a locked account', async () => {
    let attempt = 0;
    mockApi(
      signedOut(false, (path) =>
        path === '/auth/login'
          ? ++attempt === 1
            ? { status: 401, body: { status: 401, code: 'invalid_credentials' } }
            : { status: 429, body: { status: 429, code: 'login_locked' } }
          : undefined,
      ),
    );
    await renderApp('/login');
    const submit = async () => {
      fireEvent.change(await screen.findByLabelText('ایمیل'), {
        target: { value: 'o@example.com' },
      });
      fireEvent.change(screen.getByLabelText('رمز عبور'), { target: { value: 'wrong-password' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'ورود' }));
      });
    };
    await submit();
    expect((await screen.findByRole('alert')).textContent).toBe('ایمیل یا رمز عبور درست نیست.');
    await submit();
    expect((await screen.findByRole('alert')).textContent).toContain('موقتاً قفل شده');
  });

  it('logs in and lands on the overview', async () => {
    mockApi(
      signedOut(false, (path) =>
        path === '/auth/login'
          ? { status: 200, body: { accessToken: 'tok' } }
          : path === '/auth/me'
            ? { status: 200, body: USER }
            : undefined,
      ),
    );
    const router = await renderApp('/login');
    fireEvent.change(await screen.findByLabelText('ایمیل'), { target: { value: 'o@example.com' } });
    fireEvent.change(screen.getByLabelText('رمز عبور'), {
      target: { value: 'a-long-enough-password' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ورود' }));
    });
    await act(async () => {
      await router.load();
    });
    expect(router.state.location.pathname).toBe('/');
    expect(await screen.findByText('Owner')).toBeTruthy();
  });

  it('password sign-in waits for the captcha and sends its answer (card 36.4)', async () => {
    let answer: (token: string) => void = () => undefined;
    (window as unknown as Record<string, unknown>).turnstile = {
      render: (_element: HTMLElement, options: { callback: (token: string) => void }) => {
        answer = options.callback;
        return 1;
      },
    };
    const calls = mockApi(
      signedOut(false, (path) =>
        path === '/auth/captcha'
          ? { status: 200, body: { enabled: true, provider: 'turnstile', siteKey: 'site-key' } }
          : path === '/auth/login'
            ? { status: 200, body: { accessToken: 'tok' } }
            : path === '/auth/me'
              ? { status: 200, body: USER }
              : undefined,
      ),
    );
    try {
      const router = await renderApp('/login');
      fireEvent.change(await screen.findByLabelText('ایمیل'), {
        target: { value: 'o@example.com' },
      });
      fireEvent.change(screen.getByLabelText('رمز عبور'), {
        target: { value: 'a-long-enough-password' },
      });
      // Unsolved: the form cannot be sent.
      const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'ورود' });
      await waitFor(() => {
        expect(button.disabled).toBe(true);
      });
      await screen.findByTestId('captcha');
      await waitFor(() => {
        act(() => {
          answer('solved');
        });
        expect(button.disabled).toBe(false);
      });
      await act(async () => {
        fireEvent.click(button);
      });
      await act(async () => {
        await router.load();
      });
      expect(router.state.location.pathname).toBe('/');
      const sent = calls.find((c) => c.path === '/auth/login')?.init.body;
      expect(JSON.parse(sent as string)).toMatchObject({ captchaToken: 'solved' });
    } finally {
      delete (window as unknown as Record<string, unknown>).turnstile;
    }
  });

  it('the setup wizard goes from organization to the first virtual key', async () => {
    const calls = mockApi(
      signedOut(true, (path, init) => {
        if (path === '/auth/setup' && init.method === 'POST')
          return { status: 201, body: { accessToken: 'tok' } };
        if (path === '/auth/me') return { status: 200, body: USER };
        if (path === '/orgs/org_1/projects') return { status: 201, body: { id: 'prj_1' } };
        if (path === '/orgs/org_1/keys')
          return { status: 201, body: { key: 'dr-abcdefgh-SECRET' } };
        return undefined;
      }),
    );
    await renderApp('/setup');
    fireEvent.change(await screen.findByLabelText('نام سازمان'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByLabelText('نام شما'), { target: { value: 'Owner' } });
    fireEvent.change(screen.getByLabelText('ایمیل'), { target: { value: 'o@example.com' } });
    fireEvent.change(screen.getByLabelText('رمز تازه (حداقل ۱۰ کاراکتر)'), {
      target: { value: 'a-long-enough-password' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ادامه' }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'فعلاً رد شو' }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'ساخت کلید' }));
    });
    expect((await screen.findByTestId('new-key')).textContent).toBe('dr-abcdefgh-SECRET');
    const setupCall = calls.find((c) => c.path === '/auth/setup' && c.init.method === 'POST');
    expect(JSON.parse(setupCall?.init.body as string)).toMatchObject({
      organizationName: 'Acme',
      email: 'o@example.com',
    });
  });
});

describe('health page', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });
  beforeEach(async () => {
    localStorage.clear();
    resetSessionForTests();
    setupI18n('fa');
    await i18n.changeLanguage('fa');
  });

  const report = {
    gatewayReachable: true,
    nodes: [
      {
        instance: 'gw-1',
        configVersion: 7,
        ready: true,
        lastSeen: new Date().toISOString(),
        startedAt: new Date().toISOString(),
      },
    ],
    providers: [
      {
        id: 'prv_1',
        slug: 'openai',
        name: 'OpenAI',
        breaker: {
          state: 'open',
          total: 12,
          errors: 9,
          reopensAt: new Date(Date.now() + 20_000).toISOString(),
        },
        credentials: [
          {
            id: 'cred_1',
            name: 'main',
            status: 'ACTIVE',
            cooldownUntil: new Date(Date.now() + 30_000).toISOString(),
            disabledUntil: null,
            disabledReason: null,
            lockouts: [],
          },
        ],
      },
    ],
    models: [],
  };

  it('refreshes every 5 seconds and lets an owner reset a breaker', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = mockApi((path) =>
      path === '/orgs/org_1/health/runtime'
        ? { status: 200, body: report }
        : path === '/orgs/org_1/health/reset'
          ? { status: 200, body: { gatewaysNotified: 2 } }
          : undefined,
    );
    await renderApp('/health');
    expect(await screen.findByText('gw-1')).toBeTruthy();
    expect(screen.getByText('باز')).toBeTruthy();
    const count = () => calls.filter((c) => c.path === '/orgs/org_1/health/runtime').length;
    const before = count();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(count()).toBeGreaterThan(before);
    const resetButtons = screen.getAllByRole('button', { name: 'ریست' });
    expect(resetButtons.length).toBe(2); // provider and credential in cooldown
    await act(async () => {
      fireEvent.click(resetButtons[0] as HTMLElement);
    });
    const post = calls.find((c) => c.path === '/orgs/org_1/health/reset');
    expect(JSON.parse(post?.init.body as string)).toEqual({ scope: 'provider', id: 'prv_1' });
    expect((await screen.findByRole('status')).textContent).toContain('۲');
  });

  it('a viewer sees the state but no reset buttons', async () => {
    mockApi((path) =>
      path === '/auth/me'
        ? {
            status: 200,
            body: { ...USER, organizations: [{ ...USER.organizations[0], role: 'VIEWER' }] },
          }
        : path === '/orgs/org_1/health/runtime'
          ? { status: 200, body: report }
          : undefined,
    );
    await renderApp('/health');
    expect(await screen.findByText('gw-1')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'ریست' })).toHaveLength(0);
  });
});

describe('overview and request log (cards 7.3 and 7.7)', () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(async () => {
    localStorage.clear();
    resetSessionForTests();
    setupI18n('fa');
    await i18n.changeLanguage('fa');
  });
  const OVERVIEW = {
    requests: 1200,
    errors: 12,
    errorRate: 0.01,
    inputTokens: 90_000,
    outputTokens: 30_000,
    costUsd: '3.5',
    latencyP50Ms: 210,
    latencyP95Ms: 900,
    avgTtftMs: 150,
    activeKeys: 4,
  };
  const stats = (path: string) =>
    path.endsWith('/stats/overview')
      ? { status: 200, body: OVERVIEW }
      : path.endsWith('/stats/timeseries')
        ? {
            status: 200,
            body: {
              points: [
                { bucket: '2026-11-08T10:00:00.000Z', requests: 600, errors: 2, costUsd: '1.5' },
                { bucket: '2026-11-08T11:00:00Z', requests: 600, errors: 10, costUsd: '2' },
              ],
            },
          }
        : path.endsWith('/stats/top')
          ? { status: 200, body: { items: [{ id: 'gpt-4.1', requests: 900, costUsd: '3' }] } }
          : path.endsWith('/health/runtime')
            ? {
                status: 200,
                body: { providers: [{ id: 'p1', name: 'OpenAI', breaker: { state: 'open' } }] },
              }
            : path.endsWith('/logs')
              ? {
                  status: 200,
                  body: {
                    items: [
                      {
                        id: 'req_1',
                        createdAt: '2026-11-08T10:05:00.000Z',
                        requestedModel: 'gpt-4.1',
                        apiKeyId: 'key_1',
                        status: 'error',
                        httpStatus: 503,
                        errorCode: 'server',
                        inputTokens: 10,
                        outputTokens: 0,
                        costUsd: '0',
                        latencyMs: 40,
                        stream: true,
                      },
                    ],
                    nextCursor: null,
                  },
                }
              : undefined;

  it('shows KPIs with the comparison, provider status and the chart', async () => {
    mockApi(stats);
    await renderApp('/');
    expect((await screen.findByTestId('kpi-requests')).textContent).toBe('۱٬۲۰۰');
    expect(screen.getByTestId('kpi-cost').textContent).toContain('۳٫۵');
    expect(screen.getByTestId('kpi-p95').textContent).toContain('۹۰۰');
    expect(screen.getAllByText(/نسبت به دورهٔ قبل/).length).toBe(8);
    expect(await screen.findByText('OpenAI')).toBeTruthy();
    expect((await screen.findAllByTestId('bar')).length).toBe(2);
  });

  it('a chart bar drills down to the log for that hour, and errors filter by status', async () => {
    const calls = mockApi(stats);
    const router = await renderApp('/');
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'خطا' }));
    });
    const bars = await screen.findAllByTestId('bar');
    await act(async () => {
      fireEvent.click(bars[1] as Element);
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/logs');
    });
    expect(router.state.location.search).toEqual({
      from: '2026-11-08T11:00:00.000Z',
      to: '2026-11-08T12:00:00.000Z',
      status: 'error',
    });
    expect((await screen.findAllByTestId('log-row')).length).toBe(1);
    const logCall = calls.find((c) => c.path.endsWith('/logs'));
    expect(logCall).toBeTruthy();
    expect(screen.getByTestId('log-filters').textContent).toContain('خطا');
  });

  it('a top model drills down with the model filter, and the filter can be removed', async () => {
    mockApi(stats);
    const router = await renderApp('/');
    await act(async () => {
      fireEvent.click((await screen.findAllByText('gpt-4.1'))[0] as Element);
    });
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({ model: 'gpt-4.1' });
    });
    await act(async () => {
      fireEvent.click(
        (await screen.findAllByRole('button', { name: 'حذف فیلتر' })).at(-1) as Element,
      );
    });
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty('model');
    });
  });

  it('the global range is shared and remembered', async () => {
    mockApi(stats);
    await renderApp('/');
    await act(async () => {
      fireEvent.click(await screen.findByRole('radio', { name: '۷ روز' }));
    });
    expect(screen.getByRole('radio', { name: '۷ روز' }).getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem('dirouter.range')).toBe('7d');
  });
});
