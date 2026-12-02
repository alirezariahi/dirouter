/** Display currency in the portal (card 35.3): market prices, the balance and top-ups in tomans. */
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CURRENCY_STORAGE, formatMoney, type PublicRate } from './lib/money';
import { navigate } from './lib/router';
import { signOut } from './lib/session';
import { billingRoutes, mockApi, renderApp, signedIn } from './test-kit';

const rate: PublicRate = {
  irrPerUsd: '1050000.00000000',
  tomanPerUsd: '105000.00000000',
  fetchedAt: '2026-12-02T10:00:00Z',
  stale: false,
};
const market = {
  models: [
    {
      slug: 'shop/fast',
      name: 'shop/fast',
      contextWindow: 128000,
      capabilities: [],
      price: { inputPerMTok: '2.50000000', outputPerMTok: '10.00000000' },
    },
  ],
  plans: [],
};

beforeEach(() => {
  localStorage.setItem('dirouter.portal.lang', 'en');
});
afterEach(async () => {
  cleanup();
  await signOut();
  vi.unstubAllGlobals();
  localStorage.removeItem(CURRENCY_STORAGE);
  navigate('/', true);
});

describe('formatMoney', () => {
  it('shows a USD amount in tomans or rials at the rate in force', () => {
    expect(formatMoney('2.5', 'IRT', rate, 'en')).toBe('262,500 Toman');
    expect(formatMoney('2.5', 'IRR', rate, 'en')).toBe('2,625,000 Rial');
    expect(formatMoney('2.5', 'IRT', rate, 'fa')).toBe('۲۶۲٬۵۰۰ تومان');
    expect(formatMoney('-0.25', 'IRT', rate, 'en')).toBe('-26,250 Toman');
  });

  it('keeps a tiny price readable instead of rounding it to zero', () => {
    expect(formatMoney('0.0000015', 'IRT', rate, 'en')).toBe('0.1575 Toman');
    expect(formatMoney('0.0004', 'IRT', rate, 'en')).toBe('42 Toman');
  });

  it('stays in dollars for USD, a missing amount or a missing rate', () => {
    expect(formatMoney('2.50000000', 'USD', rate, 'en')).toBe('$2.50');
    expect(formatMoney('2.50000000', 'IRT', null, 'en')).toBe('$2.50');
    expect(formatMoney(null, 'IRT', rate, 'en')).toBe('—');
  });
});

describe('display currency in the portal', () => {
  it('a visitor sees model prices in tomans and can switch back to dollars', async () => {
    localStorage.setItem(CURRENCY_STORAGE, 'IRT');
    mockApi({
      'POST /auth/refresh': () => ({ status: 401 }),
      'GET /portal/market': () => ({ status: 200, body: market }),
      'GET /portal/fx-rate': () => ({ status: 200, body: { rate } }),
    });
    renderApp();
    expect(await screen.findByText('262,500 Toman')).toBeTruthy();
    expect(screen.getByText('1,050,000 Toman')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Currency amounts are shown in'), {
      target: { value: 'USD' },
    });
    expect(await screen.findByText('$2.50')).toBeTruthy();
    expect(localStorage.getItem(CURRENCY_STORAGE)).toBe('USD');
  });

  it('without a rate there is nothing to choose and prices stay in dollars', async () => {
    localStorage.setItem(CURRENCY_STORAGE, 'IRT');
    mockApi({
      'POST /auth/refresh': () => ({ status: 401 }),
      'GET /portal/market': () => ({ status: 200, body: market }),
      'GET /portal/fx-rate': () => ({ status: 200, body: { rate: null } }),
    });
    renderApp();
    expect(await screen.findByText('$2.50')).toBeTruthy();
    expect(screen.queryByLabelText('Currency amounts are shown in')).toBeNull();
  });

  it('a workspace that chose tomans sees its balance in tomans and tops up a toman amount', async () => {
    let paid: Record<string, unknown> | undefined;
    let chosen: unknown;
    const calls = mockApi({
      ...signedIn,
      ...billingRoutes,
      'GET /orgs/org1/wallet/currency': () => ({
        status: 200,
        body: { displayCurrency: 'IRT', rate: { ...rate, stale: true } },
      }),
      'PUT /orgs/org1/wallet/currency': (init) => {
        chosen = (JSON.parse(init?.body as string) as { displayCurrency: string }).displayCurrency;
        return { status: 200, body: { displayCurrency: chosen, rate } };
      },
      'GET /orgs/org1/wallet/auto-recharge': () => ({ status: 404 }),
      'POST /orgs/org1/wallet/payments': (init) => {
        paid = JSON.parse(init?.body as string) as Record<string, unknown>;
        // No redirect in the test: the page reports the error instead of leaving.
        return { status: 503, body: { detail: 'not in this test' } };
      },
    });
    navigate('/app/billing', true);
    renderApp();
    // 4 USD at 105,000 tomans.
    expect(await screen.findByText('420,000 Toman')).toBeTruthy();
    // The stale rate is used, and the customer is told.
    expect(screen.getByText(/the last valid rate is used/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Amount to pay (Toman)'), {
      target: { value: '525000' },
    });
    // 525,000 tomans buy 5 USD of credit at this rate.
    expect(await screen.findByText('$5.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Zibal|Zarinpal/ }));
    await waitFor(() => {
      expect(paid).toMatchObject({ provider: 'zarinpal', amount: '525000', currency: 'IRT' });
    });
    expect(paid).not.toHaveProperty('amountUsd');

    fireEvent.change(screen.getByLabelText('Currency amounts are shown in'), {
      target: { value: 'USD' },
    });
    await waitFor(() => {
      expect(chosen).toBe('USD');
    });
    expect(await screen.findByLabelText('Amount (USD)')).toBeTruthy();
    expect(calls).toContain('PUT /orgs/org1/wallet/currency');
  });
});

describe('legal details and official invoices (card 36.7)', () => {
  const routes = {
    ...signedIn,
    'GET /orgs/org1/invoices': () => ({ status: 200, body: [] }),
    'GET /orgs/org1/invoices/preview': () => ({ status: 404 }),
    'GET /orgs/org1/wallet/currency': () => ({ status: 404 }),
  };

  it('an invalid national ID is refused in the form before anything is sent', async () => {
    let saved: Record<string, unknown> | undefined;
    const calls = mockApi({
      ...routes,
      'GET /orgs/org1/wallet/payments': () => ({ status: 200, body: [] }),
      'GET /orgs/org1/official-invoices': () => ({ status: 200, body: [] }),
      'GET /orgs/org1/billing-profile': () => ({ status: 200, body: {} }),
      'PUT /orgs/org1/billing-profile': (init) => {
        saved = JSON.parse(init?.body as string) as Record<string, unknown>;
        return { status: 200, body: saved };
      },
    });
    navigate('/app/invoices', true);
    renderApp();
    fireEvent.change(await screen.findByLabelText('Legal name or full name'), {
      target: { value: 'Pars Data Co.' },
    });
    const id = screen.getByLabelText('National ID or national code');
    fireEvent.change(id, { target: { value: '10380284791' } });
    expect(screen.getByText(/its check digit does not match/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    expect(calls.some((c) => c.startsWith('PUT'))).toBe(false);

    // The right check digit, typed in Persian digits: accepted and saved as a company.
    fireEvent.change(id, { target: { value: '۱۰۳۸۰۲۸۴۷۹۰' } });
    expect(screen.queryByText(/its check digit does not match/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(saved).toMatchObject({ partyType: 'legal', nationalId: '۱۰۳۸۰۲۸۴۷۹۰' });
    });
  });

  it('requests the official invoice of a paid top-up and downloads the one already issued', async () => {
    const created = vi.fn(() => 'blob:invoice');
    URL.createObjectURL = created;
    URL.revokeObjectURL = vi.fn();
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const issued = [{ id: 'tin_1', number: 'TOP-2026-000001', paymentId: 'pay_1' }];
    const calls = mockApi({
      ...routes,
      'GET /orgs/org1/billing-profile': () => ({ status: 200, body: {} }),
      'GET /orgs/org1/wallet/payments': () => ({
        status: 200,
        body: [
          {
            id: 'pay_1',
            provider: 'zibal',
            status: 'succeeded',
            amountUsd: '5.00000000',
            createdAt: '2026-11-01T10:00:00Z',
          },
          {
            id: 'pay_2',
            provider: 'zibal',
            status: 'succeeded',
            amountUsd: '7.00000000',
            createdAt: '2026-11-02T10:00:00Z',
          },
          {
            id: 'pay_3',
            provider: 'zibal',
            status: 'failed',
            amountUsd: '9.00000000',
            createdAt: '2026-11-03T10:00:00Z',
          },
        ],
      }),
      'GET /orgs/org1/official-invoices': () => ({ status: 200, body: issued }),
      'POST /orgs/org1/wallet/payments/pay_2/official-invoice': () => ({
        status: 422,
        body: { detail: 'complete the legal details first: nationalId, address' },
      }),
      'GET /orgs/org1/official-invoices/tin_1/pdf': () => ({ status: 200, body: '%PDF-' }),
    });
    navigate('/app/invoices', true);
    renderApp();
    expect(await screen.findByText('TOP-2026-000001')).toBeTruthy();
    // Only paid top-ups are listed: one issued, one that can be requested, not the failed one.
    expect(screen.getAllByRole('button', { name: 'Request official invoice' })).toHaveLength(1);
    expect(screen.queryByText('$9.00')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Request official invoice' }));
    expect(
      await screen.findByText('complete the legal details first: nationalId, address'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
    await waitFor(() => {
      expect(click).toHaveBeenCalled();
    });
    expect(calls).toContain('GET /orgs/org1/official-invoices/tin_1/pdf');
    click.mockRestore();
  });
});
