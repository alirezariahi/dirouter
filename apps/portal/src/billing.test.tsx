/** Billing page additions of sprint 6: auto-recharge and the low-balance alert (card 35.1). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './app';
import { I18nProvider } from './lib/i18n-provider';
import { navigate } from './lib/router';
import { signOut } from './lib/session';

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

const autoRecharge = {
  enabled: true,
  thresholdUsd: '5.00000000',
  amountUsd: '20.00000000',
  provider: 'stripe',
  maxPerDay: 3,
  mode: 'stored_method',
  storedMethods: [{ provider: 'stripe', label: 'visa •••• 4242' }],
  attemptsToday: 2,
  lastFailureReason: 'Your card was declined.',
  pausedAt: '2026-12-01T10:00:00Z',
  pendingPayment: null,
  lowBalanceAlertUsd: null,
};

beforeEach(() => {
  localStorage.setItem('dirouter.portal.lang', 'en');
});
afterEach(async () => {
  cleanup();
  await signOut();
  vi.unstubAllGlobals();
  navigate('/', true);
});

describe('auto-recharge on the billing page (card 35.1)', () => {
  it('shows the saved settings, the stored card and the last failure, and saves changes', async () => {
    let saved: Record<string, unknown> | undefined;
    mockApi({
      ...signedIn,
      ...billingRoutes,
      'GET /orgs/org1/wallet/auto-recharge': () => ({ status: 200, body: autoRecharge }),
      'PUT /orgs/org1/wallet/auto-recharge': (init) => {
        saved = JSON.parse(init?.body as string) as Record<string, unknown>;
        return {
          status: 200,
          body: { ...autoRecharge, pausedAt: null, lastFailureReason: null, attemptsToday: 2 },
        };
      },
    });
    navigate('/app/billing', true);
    renderApp();
    expect(await screen.findByText('Auto-recharge and balance alert')).toBeTruthy();
    expect(screen.getByText(/Your card was declined\./)).toBeTruthy();
    expect(screen.getByText(/stopped after repeated failures/)).toBeTruthy();
    expect(screen.getByText('visa •••• 4242')).toBeTruthy();
    expect(screen.getByText(/2\/3/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Balance threshold (USD)'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText(/Low-balance alert/), { target: { value: '3.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(saved).toEqual({
        enabled: true,
        thresholdUsd: '8',
        amountUsd: '20',
        provider: 'stripe',
        maxPerDay: 3,
        lowBalanceAlertUsd: '3.5',
      });
    });
    // Saving is the customer's "try again": the failure notices are gone.
    await waitFor(() => {
      expect(screen.queryByText(/Your card was declined\./)).toBeNull();
    });
  });

  it('says a gateway without stored payment sends a link, and offers a prepared payment', async () => {
    mockApi({
      ...signedIn,
      ...billingRoutes,
      'GET /orgs/org1/wallet/auto-recharge': () => ({
        status: 200,
        body: {
          ...autoRecharge,
          provider: 'zarinpal',
          mode: 'payment_link',
          storedMethods: [],
          lastFailureReason: null,
          pausedAt: null,
          pendingPayment: { paymentId: 'pay_1', checkoutUrl: 'https://pay.example/StartPay/A1' },
        },
      }),
    });
    navigate('/app/billing', true);
    renderApp();
    expect(await screen.findByText(/a ready payment link is emailed/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Pay' });
    expect(link.getAttribute('href')).toBe('https://pay.example/StartPay/A1');
  });
});
