/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import StatusPage from './status-page';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

const SLOS = [
  {
    id: 'slo_1',
    name: 'Alpha availability',
    providerId: 'prv_1',
    providerName: 'Alpha',
    targetPercent: 99.9,
    windowDays: 30,
    budget: {
      availabilityPercent: 99.96,
      remainingPercent: 60,
      allowedDowntimeMinutes: 43.2,
      usedDowntimeMinutes: 17.28,
      burnRate: 0.4,
      status: 'ok',
    },
  },
  {
    id: 'slo_2',
    name: 'Everything',
    providerId: null,
    providerName: null,
    targetPercent: 99,
    windowDays: 7,
    budget: {
      availabilityPercent: 97.5,
      remainingPercent: -150,
      allowedDowntimeMinutes: 100.8,
      usedDowntimeMinutes: 252,
      burnRate: 2.5,
      status: 'exhausted',
    },
  },
];
const INCIDENT = {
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
};

interface Call {
  path: string;
  method: string;
  body?: Record<string, unknown>;
}

function mockApi(isPlatform: boolean) {
  const calls: Call[] = [];
  const user = {
    id: 'usr_1',
    email: 'owner@example.com',
    name: 'Owner',
    organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role: 'OWNER', isPlatform }],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      const method = init.method ?? 'GET';
      const body =
        typeof init.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ path, method, ...(body ? { body } : {}) });
      let response: unknown = {};
      if (path === '/auth/login') response = { accessToken: 'token' };
      else if (path === '/auth/me') response = user;
      else if (path === '/orgs/org_1/slos') response = method === 'GET' ? SLOS : SLOS[0];
      else if (path === '/orgs/org_1/providers') response = [{ id: 'prv_1', name: 'Alpha' }];
      else if (path === '/orgs/org_1/status/incidents')
        response = method === 'GET' ? [INCIDENT] : INCIDENT;
      else if (path === '/orgs/org_1/status/subscriptions')
        response = [
          { id: 'sub_1', url: 'https://hooks.example.test/s', enabled: true, failures: 0 },
        ];
      else if (path.endsWith('/updates')) response = INCIDENT;
      else if (path === '/orgs/org_1/announcements')
        response =
          method === 'GET'
            ? [
                {
                  id: 'ann_1',
                  title: 'Maintenance on Friday',
                  body: 'Slower for an hour.',
                  severity: 'warning',
                  startsAt: '2026-12-02T09:00:00.000Z',
                  endsAt: null,
                },
              ]
            : {};
      return Promise.resolve(
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

async function show() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SettingsProvider>
        <StatusPage />
      </SettingsProvider>
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  localStorage.clear();
  resetSessionForTests();
  setupI18n('en');
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('portal announcements (card 36.2)', () => {
  it('the operator sees the announcements and publishes a new one', async () => {
    const calls = mockApi(true);
    await show();
    const list = await screen.findByTestId('announcements');
    expect(list.textContent).toContain('Maintenance on Friday');
    expect(list.textContent).toContain('Warning');
    expect(list.textContent).toContain('no end');
    fireEvent.change(screen.getByLabelText('Announcement title'), {
      target: { value: 'New prices in January' },
    });
    fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'critical' } });
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'See the models page.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish announcement' }));
    await waitFor(() => {
      expect(
        calls.find((c) => c.method === 'POST' && c.path === '/orgs/org_1/announcements')?.body,
      ).toEqual({
        title: 'New prices in January',
        body: 'See the models page.',
        severity: 'critical',
      });
    });
  });

  it('a customer organization has no announcements section', async () => {
    mockApi(false);
    await show();
    await screen.findByTestId('slo-slo_1');
    expect(screen.queryByText('Portal announcements')).toBeNull();
  });
});

describe('status & SLOs page (card 36.6)', () => {
  it('shows each SLO with its error budget and creates a new one', async () => {
    const calls = mockApi(false);
    await show();
    const first = await screen.findByTestId('slo-slo_1');
    expect(first.textContent).toContain('Alpha availability');
    expect(first.textContent).toContain('99.96%');
    expect(first.textContent).toContain('43.2 / 17.3 min');
    expect(first.textContent).toContain('Within budget');
    expect(screen.getByTestId('slo-budget-slo_1').textContent).toBe('60%');
    const second = screen.getByTestId('slo-slo_2');
    expect(second.textContent).toContain('All providers');
    expect(second.textContent).toContain('Exhausted');
    expect(screen.getByTestId('slo-budget-slo_2').textContent).toBe('-150%');
    // The meter never draws below empty.
    expect(within(second).getByRole('meter').getAttribute('aria-valuenow')).toBe('0');
    // A customer organization has no status page incidents to manage.
    expect(screen.queryByText('Status page incidents')).toBeNull();

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Beta' } });
    fireEvent.change(screen.getByLabelText('Target (%)'), { target: { value: '99.5' } });
    fireEvent.change(screen.getByLabelText('Window (days)'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add objective' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'POST' && c.path === '/orgs/org_1/slos')?.body).toEqual(
        { name: 'Beta', providerId: null, targetPercent: 99.5, windowDays: 7 },
      );
    });
  });

  it('the operator opens an incident and posts an update', async () => {
    const calls = mockApi(true);
    await show();
    const incident = await screen.findByTestId('incident-inc_1');
    expect(incident.textContent).toContain('Elevated errors on Alpha');
    expect(incident.textContent).toContain('We are looking into it.');
    expect(await screen.findByText('https://hooks.example.test/s')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Slow answers' } });
    fireEvent.change(screen.getByLabelText('Impact'), { target: { value: 'minor' } });
    fireEvent.change(screen.getAllByLabelText('Public message')[0] as HTMLElement, {
      target: { value: 'Latency is elevated.' },
    });
    fireEvent.change(screen.getByLabelText(/Affected providers/), {
      target: { value: 'alpha, beta' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open incident' }));
    await waitFor(() => {
      expect(
        calls.find((c) => c.method === 'POST' && c.path === '/orgs/org_1/status/incidents')?.body,
      ).toEqual({
        title: 'Slow answers',
        impact: 'minor',
        message: 'Latency is elevated.',
        providers: ['alpha', 'beta'],
        models: [],
      });
    });

    const row = within(screen.getByTestId('incident-inc_1'));
    fireEvent.change(row.getByLabelText('New status'), { target: { value: 'resolved' } });
    fireEvent.change(row.getByLabelText('Public message'), { target: { value: 'Fixed.' } });
    fireEvent.click(row.getByRole('button', { name: 'Post update' }));
    await waitFor(() => {
      expect(
        calls.find((c) => c.path === '/orgs/org_1/status/incidents/inc_1/updates')?.body,
      ).toEqual({ status: 'resolved', message: 'Fixed.' });
    });
  });
});
