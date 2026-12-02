/** Public status page in the browser (card 36.6). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LANG_STORAGE } from '../lib/i18n';
import { I18nProvider } from '../lib/i18n-provider';
import { StatusPage } from './status';

const requests: { url: string; method: string; authorization: string | null; body: string }[] = [];
let status: Record<string, unknown> = {};

const show = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>
        <StatusPage />
      </I18nProvider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  localStorage.setItem(LANG_STORAGE, 'en');
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input);
      requests.push({
        url: url.pathname,
        method: init?.method ?? 'GET',
        authorization: new Headers(init?.headers).get('authorization'),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return Promise.resolve(
        new Response(
          JSON.stringify(
            url.pathname.endsWith('/subscriptions')
              ? { id: 'sub_1', url: 'x', secret: 'signing-secret', unsubscribeToken: 'bye-token' }
              : status,
          ),
          { status: 200 },
        ),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('status page', () => {
  it('shows a provider outage, its models and the active incident without a session', async () => {
    status = {
      generatedAt: '2026-12-02T10:00:00.000Z',
      windowDays: 30,
      state: 'outage',
      providers: [
        {
          slug: 'alpha',
          name: 'Alpha',
          state: 'outage',
          since: '2026-12-02T09:55:00.000Z',
          uptimePercent: 96,
          latencyMs: 150,
          daily: [
            { day: '2026-12-01', samples: 1440, uptimePercent: 100 },
            { day: '2026-12-02', samples: 600, uptimePercent: 91 },
          ],
        },
        {
          slug: 'beta',
          name: 'Beta',
          state: 'operational',
          since: null,
          uptimePercent: 100,
          latencyMs: 90,
          daily: [],
        },
      ],
      models: [
        {
          slug: 'shop/alpha-large',
          name: 'Alpha Large',
          provider: 'alpha',
          state: 'outage',
          uptimePercent: 96,
          latencyMs: 150,
        },
      ],
      incidents: {
        active: [
          {
            id: 'inc_1',
            title: 'Elevated errors on Alpha',
            status: 'investigating',
            impact: 'major',
            providers: ['alpha'],
            models: [],
            startedAt: '2026-12-02T09:56:00.000Z',
            resolvedAt: null,
            updates: [
              {
                id: 'inu_1',
                status: 'investigating',
                message: 'We are looking into it.',
                createdAt: '2026-12-02T09:56:00.000Z',
              },
            ],
          },
        ],
        recent: [],
      },
    };
    show();
    const overall = await screen.findByTestId('overall-state');
    expect(overall.dataset.state).toBe('outage');
    expect(overall.textContent).toContain('Outage');
    expect(requests).toEqual([
      { url: '/api/v1/portal/status', method: 'GET', authorization: null, body: '' },
    ]);
    const alpha = within(screen.getByTestId('provider-alpha'));
    expect(alpha.getByText('Outage')).toBeTruthy();
    expect(alpha.getByText('96.00%')).toBeTruthy();
    expect(alpha.getByText(/since/)).toBeTruthy();
    expect(within(screen.getByTestId('provider-beta')).getByText('Operational')).toBeTruthy();
    expect(screen.getByText('shop/alpha-large')).toBeTruthy();
    expect(screen.getByText('Elevated errors on Alpha')).toBeTruthy();
    expect(screen.getByText('We are looking into it.')).toBeTruthy();
    expect(screen.getByText('No incidents reported.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'RSS feed' }).getAttribute('href')).toContain(
      '/api/v1/portal/status/rss',
    );
  });

  it('subscribes a webhook and shows its secret and unsubscribe token once', async () => {
    status = {
      generatedAt: '2026-12-02T10:00:00.000Z',
      windowDays: 30,
      state: 'operational',
      providers: [],
      models: [],
      incidents: { active: [], recent: [] },
    };
    show();
    expect((await screen.findByTestId('overall-state')).textContent).toContain(
      'All systems operational',
    );
    fireEvent.change(screen.getByLabelText('Webhook URL'), {
      target: { value: 'https://hooks.example.test/status' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe webhook' }));
    expect(await screen.findByText('signing-secret')).toBeTruthy();
    expect(screen.getByText('bye-token')).toBeTruthy();
    expect(requests.at(-1)).toMatchObject({
      url: '/api/v1/portal/status/subscriptions',
      method: 'POST',
      body: JSON.stringify({ url: 'https://hooks.example.test/status' }),
    });
  });
});
