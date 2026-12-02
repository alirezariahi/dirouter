/** Shared pieces of the sprint 6 portal tests: a fake API, the app under test and a signed-in user. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { vi } from 'vitest';

import { App } from './app';
import { I18nProvider } from './lib/i18n-provider';

type Route = (init: RequestInit | undefined) => { status: number; body?: unknown };

export function mockApi(routes: Record<string, Route>) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const path = new URL(input).pathname.replace(/^\/api\/v1/, '');
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      const route = routes[`${init?.method ?? 'GET'} ${path}`];
      const { status, body } = route ? route(init) : { status: 404, body: { title: 'not found' } };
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

export const renderApp = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>
        <App />
      </I18nProvider>
    </QueryClientProvider>,
  );

export const signedIn: Record<string, Route> = {
  'POST /auth/refresh': () => ({ status: 200, body: { accessToken: 'token' } }),
  'GET /auth/me': () => ({
    status: 200,
    body: {
      id: 'u',
      email: 'dev@example.com',
      name: 'Dev',
      organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
    },
  }),
};

export const billingRoutes: Record<string, Route> = {
  'GET /orgs/org1/wallet': () => ({
    status: 200,
    body: {
      prepaid: true,
      wallet: { id: 'w', balanceUsd: '4.00000000', heldUsd: '0', availableUsd: '4.00000000' },
    },
  }),
  'GET /orgs/org1/wallet/payment-options': () => ({
    status: 200,
    body: { providers: ['zarinpal', 'stripe'], topup: { minUsd: '1', maxUsd: '100' } },
  }),
  'GET /orgs/org1/wallet/statement': () => ({ status: 200, body: [] }),
  'GET /orgs/org1/wallet/payments': () => ({ status: 200, body: [] }),
  'GET /orgs/org1/wallet/plans': () => ({ status: 200, body: [] }),
  'GET /orgs/org1/wallet/subscription': () => ({ status: 200, body: null }),
};
