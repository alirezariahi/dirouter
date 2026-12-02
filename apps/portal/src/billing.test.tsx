/** Billing page additions of sprint 6: auto-recharge and the low-balance alert (card 35.1). */
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { navigate } from './lib/router';
import { signOut } from './lib/session';
import { billingRoutes, mockApi, renderApp, signedIn } from './test-kit';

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
