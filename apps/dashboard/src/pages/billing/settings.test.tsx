/** @vitest-environment jsdom */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { settingsBody } from '../../components/billing/model';
import { i18n, setupI18n } from '../../i18n';
import { resetSessionForTests } from '../../lib/session';
import BillingSettingsPage from './settings';
import { type Call, mockApi, renderPage, stubMatchMedia } from './test-kit';

stubMatchMedia();

const SETTINGS = {
  exchangeRates: {} as Record<string, string>,
  topup: { minUsd: '1', maxUsd: '1000' },
  providers: ['stripe'],
  portal: { signupEnabled: false, welcomeCreditUsd: '0' },
  available: ['stripe'],
};

const route = (call: Call) => {
  if (call.path !== '/orgs/org_p/billing/settings') return undefined;
  if (call.method === 'PUT') {
    const body = call.body as typeof SETTINGS;
    return {
      status: 200,
      body: {
        ...body,
        available: body.providers.filter((p) => p !== 'zarinpal' || body.exchangeRates.IRR),
      },
    };
  }
  return { status: 200, body: SETTINGS };
};

describe('billing gateway settings (card 25.1)', () => {
  beforeEach(async () => {
    resetSessionForTests();
    setupI18n('en');
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows which gateways are really offered', async () => {
    mockApi(route);
    await renderPage(BillingSettingsPage);
    expect(
      within(await screen.findByTestId('gateway-stripe')).getByText('On and ready'),
    ).toBeTruthy();
    expect(within(screen.getByTestId('gateway-zarinpal')).getByText('Off')).toBeTruthy();
  });

  it('will not turn on Zarinpal without an IRR rate, then saves rate, limits and portal', async () => {
    const calls = mockApi(route);
    await renderPage(BillingSettingsPage);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Zarinpal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(screen.getByText('Zarinpal does not work without an IRR rate.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Add a rate' }));
    expect(screen.getByLabelText<HTMLInputElement>('Currency of row 1').value).toBe('IRR');
    fireEvent.change(screen.getByLabelText('IRR rate'), { target: { value: '1050000' } });
    fireEvent.change(screen.getByLabelText('Largest top-up (USD)'), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Anyone may sign up on the portal' }));
    fireEvent.change(screen.getByLabelText('Welcome credit (USD)'), { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Saved; it applies from now on.');
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      exchangeRates: { IRR: '1050000' },
      topup: { minUsd: '1', maxUsd: '500' },
      providers: ['stripe', 'zarinpal'],
      portal: { signupEnabled: true, welcomeCreditUsd: '0.5' },
    });
    await waitFor(() => {
      expect(within(screen.getByTestId('gateway-zarinpal')).getByText('On and ready')).toBeTruthy();
    });
  });

  it('checks the draft the way the API will', () => {
    const draft = {
      providers: [] as ('zarinpal' | 'stripe')[],
      rates: [{ currency: 'eur', rate: '0.9' }],
      minUsd: '1',
      maxUsd: '10',
      signupEnabled: false,
      welcomeCreditUsd: '0',
    };
    expect(settingsBody(draft)).toMatchObject({ body: { exchangeRates: { EUR: '0.9' } } });
    expect(settingsBody({ ...draft, rates: [{ currency: 'EURO', rate: '1' }] })).toEqual({
      problem: 'currency',
    });
    expect(settingsBody({ ...draft, rates: [{ currency: 'EUR', rate: '0' }] })).toEqual({
      problem: 'rate',
    });
    expect(settingsBody({ ...draft, minUsd: '20' })).toEqual({ problem: 'limits' });
    expect(settingsBody({ ...draft, maxUsd: '-1' })).toEqual({ problem: 'amount' });
  });

  it('chooses the automatic rial rate with a margin, shows the rate in force and its warning, and keeps the VAT setting (35.3)', async () => {
    const withFx = {
      ...SETTINGS,
      exchangeRates: { IRR: '1000000' },
      fx: { source: 'manual', marginPercent: '0', staleAfterMinutes: 120 },
      tax: { vatPercent: '10' },
    };
    const status = {
      sourceConfigured: 'rates.example',
      rate: {
        irrPerUsd: '1122000.00000000',
        baseRate: '1100000.00000000',
        marginPercent: '2',
        source: 'rates.example',
        fetchedAt: '2026-12-02T08:00:00.000Z',
        stale: true,
      },
      warning:
        'The exchange rate source has not answered since 2026-12-02T08:00:00.000Z; the last valid rate is still in use.',
      lastError: { at: '2026-12-02T10:00:00.000Z', error: 'HTTP 503' },
    };
    const calls = mockApi((call) => {
      if (call.path === '/orgs/org_p/billing/fx-rate') return { status: 200, body: status };
      if (call.path === '/orgs/org_p/billing/fx-rate/refresh')
        return {
          status: 200,
          body: { ...status, result: { ok: false, error: 'HTTP 503' } },
        };
      if (call.path !== '/orgs/org_p/billing/settings') return undefined;
      return call.method === 'PUT'
        ? { status: 200, body: { ...(call.body as object), available: ['stripe'] } }
        : { status: 200, body: withFx };
    });
    await renderPage(BillingSettingsPage);
    const panel = await screen.findByTestId('fx-status');
    expect(within(panel).getByText('1,122,000 IRR')).toBeTruthy();
    expect(within(panel).getByText(/the last valid rate is still in use/)).toBeTruthy();
    expect(within(panel).getByText(/HTTP 503/)).toBeTruthy();

    // The margin only applies to the automatic rate.
    expect(screen.getByLabelText<HTMLInputElement>('Margin (%)').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Rate source'), { target: { value: 'auto' } });
    fireEvent.change(screen.getByLabelText('Margin (%)'), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(
      screen.getByText('The margin is a percentage below 100 with at most 2 decimals.'),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Margin (%)'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Saved; it applies from now on.');
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      exchangeRates: { IRR: '1000000' },
      topup: { minUsd: '1', maxUsd: '1000' },
      providers: ['stripe'],
      portal: { signupEnabled: false, welcomeCreditUsd: '0' },
      fx: { source: 'auto', marginPercent: '2.5', staleAfterMinutes: 120 },
      // Not edited here, and not lost by saving.
      tax: { vatPercent: '10' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Read the rate from the source' }));
    await waitFor(() => {
      expect(calls.some((c) => c.path.endsWith('/fx-rate/refresh') && c.method === 'POST')).toBe(
        true,
      );
    });
  });
});
