/** @vitest-environment jsdom */
/**
 * Guardrails page, sprint 7: the new types and stages, monitor mode, the webhook secret shown
 * once, a platform baseline a tenant can only make stricter, and the hit statistics.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import GuardrailsPage from './guardrails';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

const BASELINE = {
  id: 'grd_base',
  name: 'No credentials anywhere',
  enabled: true,
  stage: 'all',
  type: 'secret',
  action: 'redact',
  mode: 'monitor',
  baseline: true,
  readOnly: true,
};
const STATS = {
  scope: 'organization',
  from: '2026-11-27',
  to: '2026-12-03',
  policies: [
    {
      policyId: 'grd_base',
      name: 'No credentials anywhere',
      baseline: true,
      totals: {
        hits: 12,
        blocked: 0,
        redacted: 0,
        flagged: 0,
        monitored: 12,
        calls: 0,
        failures: 0,
        cached: 0,
        skipped: 0,
        costMicros: 0,
      },
      costUsd: 0,
    },
    {
      policyId: 'grd_lakera',
      name: 'Lakera',
      totals: {
        hits: 2,
        blocked: 2,
        redacted: 0,
        flagged: 0,
        monitored: 0,
        calls: 40,
        failures: 1,
        cached: 5,
        skipped: 0,
        costMicros: 40000,
      },
      costUsd: 0.04,
    },
  ],
  daily: [],
};

function mockApi(platform = false) {
  const calls: { path: string; method: string; body?: Record<string, unknown> }[] = [];
  const user = {
    id: 'usr_1',
    email: 'owner@example.com',
    name: 'Owner',
    organizations: [
      { id: 'org_1', name: 'Acme', slug: 'acme', role: 'OWNER', isPlatform: platform },
    ],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/^\/api\/v1/, '');
      const method = init.method ?? 'GET';
      const body =
        typeof init.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ path, method, ...(body ? { body } : {}) });
      let response: { status: number; body?: unknown } = { status: 200, body: {} };
      if (path === '/auth/login') response = { status: 200, body: { accessToken: 'token' } };
      else if (path === '/auth/me') response = { status: 200, body: user };
      else if (path === '/orgs/org_1') response = { status: 200, body: user.organizations[0] };
      else if (path.endsWith('/guardrails') && method === 'GET')
        response = { status: 200, body: platform ? [] : [BASELINE] };
      else if (path.endsWith('/guardrails') && method === 'POST')
        response = {
          status: 201,
          body: { id: 'grd_new', ...body, hasSecret: true, secret: 'whsec_once' },
        };
      else if (path.endsWith('/guardrails/stats')) response = { status: 200, body: STATS };
      return Promise.resolve(
        new Response(response.status === 204 ? null : JSON.stringify(response.body), {
          status: response.status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

async function renderPage() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsProvider>
        <GuardrailsPage />
      </SettingsProvider>
    </QueryClientProvider>,
  );
}

describe('guardrails page, sprint 7', () => {
  beforeEach(async () => {
    resetSessionForTests();
    setupI18n('en');
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows a baseline read-only and offers only stricter actions (card 39.4)', async () => {
    const calls = mockApi();
    await renderPage();
    const list = await screen.findByTestId('guardrail-list');
    expect(within(list).getByText('Platform baseline')).toBeTruthy();
    expect(within(list).getByText('Monitor only')).toBeTruthy();
    // No way to disable or delete it.
    expect(within(list).queryByRole('button', { name: 'Disable' })).toBeNull();
    expect(within(list).queryByRole('button', { name: 'Delete' })).toBeNull();
    const select = within(list).getByLabelText('Action for your organization');
    const options = within(select)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['Block', 'Redact']);
    fireEvent.change(select, { target: { value: 'block' } });
    fireEvent.click(within(list).getByRole('button', { name: 'Enforce instead of monitoring' }));
    await vi.waitFor(() => {
      const tightened = calls.filter((c) => c.path.endsWith('/grd_base/tighten'));
      expect(tightened.map((c) => c.body)).toEqual([{ action: 'block' }, { mode: 'enforce' }]);
    });
  });

  it('shows the hit statistics with calls and recorded cost (cards 39.1 and 39.4)', async () => {
    mockApi();
    await renderPage();
    const table = await screen.findByTestId('guardrail-stats');
    const row = within(table).getByText('Lakera').closest('tr');
    expect(row?.textContent).toContain('40');
    expect(row?.textContent).toContain('$0.0400');
    expect(within(table).getAllByText('Platform baseline')).toHaveLength(1);
    expect(screen.queryByLabelText('Scope')).toBeNull();
  });

  it('creates a monitored webhook policy on the tool stages and shows its secret once (card 39.2)', async () => {
    const calls = mockApi();
    await renderPage();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Customer check' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'webhook' } });
    fireEvent.change(screen.getByLabelText('Stage'), { target: { value: 'tools' } });
    fireEvent.change(screen.getByLabelText('Enforcement'), { target: { value: 'monitor' } });
    fireEvent.change(screen.getByLabelText('Webhook address'), {
      target: { value: 'https://hooks.example.com/check' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    expect((await screen.findByTestId('guardrail-secret-once')).textContent).toContain(
      'whsec_once',
    );
    const sent = calls.find((c) => c.method === 'POST' && c.path.endsWith('/guardrails'))?.body;
    expect(sent).toMatchObject({
      type: 'webhook',
      stage: 'tools',
      mode: 'monitor',
      config: { url: 'https://hooks.example.com/check', failMode: 'open' },
    });
    expect(sent?.secret).toBeUndefined();
    expect(sent?.baseline).toBeUndefined();
  });

  it('sends an external service with its credential, and a topic policy (cards 39.1 and 39.5)', async () => {
    const calls = mockApi(true);
    await renderPage();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Presidio' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'external' } });
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'presidio' } });
    fireEvent.change(screen.getByLabelText('Service address'), {
      target: { value: 'http://presidio.internal:5002' },
    });
    fireEvent.change(screen.getByLabelText(/Service key or credential/), {
      target: { value: 'proxy-token' },
    });
    fireEvent.click(screen.getByLabelText(/Platform baseline: apply to every organization/));
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/guardrails'))).toBe(true);
    });
    expect(
      calls.find((c) => c.method === 'POST' && c.path.endsWith('/guardrails'))?.body,
    ).toMatchObject({
      type: 'external',
      baseline: true,
      secret: 'proxy-token',
      config: { provider: 'presidio', endpoint: 'http://presidio.internal:5002' },
    });
    // The platform organization can switch the statistics to the baseline scope.
    expect(await screen.findByLabelText('Scope')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Only our product' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'topic' } });
    fireEvent.change(screen.getByLabelText('Judge model'), { target: { value: 'small' } });
    fireEvent.change(screen.getByLabelText('Allowed topics (one per line)'), {
      target: { value: 'DiRouter\nدی‌روتر' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await vi.waitFor(() => {
      expect(
        calls.filter((c) => c.method === 'POST' && c.path.endsWith('/guardrails')),
      ).toHaveLength(2);
    });
    expect(
      calls.filter((c) => c.method === 'POST' && c.path.endsWith('/guardrails'))[1]?.body,
    ).toMatchObject({
      type: 'topic',
      config: { model: 'small', allowed: ['DiRouter', 'دی‌روتر'], forbidden: [] },
    });
  });
});
