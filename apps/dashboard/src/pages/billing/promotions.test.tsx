/** @vitest-environment jsdom */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../../i18n';
import { resetSessionForTests } from '../../lib/session';
import PromotionsPage from './promotions';
import { type Call, mockApi, renderPage, stubMatchMedia } from './test-kit';

stubMatchMedia();

const PACKAGE = {
  id: 'pkg_1',
  name: 'Starter',
  priceUsd: '10.00000000',
  bonusPercent: '20.00',
  bonusUsd: '2.00000000',
  creditUsd: '12.00000000',
  validityDays: 30,
  allowedModels: ['mdl_a'],
  active: true,
};
const GRANT = {
  id: 'grt_1',
  source: 'manual',
  amountUsd: '4.00000000',
  remainingUsd: '1.50000000',
  allowedModels: [],
  expiresAt: '2027-01-01T00:00:00.000Z',
  expired: false,
};

const route = (call: Call) => {
  if (call.path === '/orgs/org_p/models')
    return {
      status: 200,
      body: [
        { id: 'mdl_a', slug: 'shop/fast' },
        { id: 'mdl_b', slug: 'shop/smart' },
      ],
    };
  if (call.path === '/orgs/org_p/billing/packages' && call.method === 'GET')
    return { status: 200, body: [PACKAGE] };
  if (call.path === '/orgs/org_p/billing/packages' && call.method === 'POST')
    return { status: 201, body: { ...PACKAGE, id: 'pkg_2' } };
  if (call.path === '/orgs/org_p/billing/packages/pkg_1') return { status: 200, body: PACKAGE };
  if (call.path === '/orgs/org_p/billing/wallets')
    return { status: 200, body: [{ organizationId: 'org_a', name: 'Acme' }] };
  if (call.path === '/orgs/org_p/billing/wallets/org_a/grants' && call.method === 'GET')
    return { status: 200, body: [GRANT] };
  if (call.path === '/orgs/org_p/billing/wallets/org_a/grants' && call.method === 'POST')
    return { status: 201, body: { transactionId: 'wtx_9', grantId: 'grt_9', created: true } };
  if (call.path === '/orgs/org_p/billing/grants/expire')
    return { status: 200, body: { expired: 2, expiredUsd: '7.00000000' } };
  return undefined;
};

describe('billing packages and gift credit (card 35.2)', () => {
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

  it('lists packages with what the customer receives and takes one off sale', async () => {
    const calls = mockApi(route);
    await renderPage(PromotionsPage);
    const row = within(await screen.findByTestId('package-row'));
    expect(row.getByText('Starter')).toBeTruthy();
    expect(row.getByText('20%')).toBeTruthy();
    expect(row.getByText('30 days')).toBeTruthy();
    await waitFor(() => {
      expect(row.getByText('shop/fast')).toBeTruthy();
    });
    expect([...row.getAllByTitle(/^USD /)].map((e) => e.getAttribute('data-exact'))).toEqual([
      '10',
      '12',
    ]);
    fireEvent.click(row.getByRole('checkbox', { name: 'Sell Starter' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ active: false });
    });
  });

  it('defines a package limited to chosen models', async () => {
    const calls = mockApi(route);
    await renderPage(PromotionsPage);
    const form = await screen.findByRole('form', { name: 'New package' });
    fireEvent.change(within(form).getByLabelText('Package name'), { target: { value: 'Pro' } });
    fireEvent.change(within(form).getByLabelText('Price (USD)'), { target: { value: '50' } });
    fireEvent.change(within(form).getByLabelText('Bonus (percent)'), {
      target: { value: '12.5' },
    });
    fireEvent.change(within(form).getByLabelText('Validity (days)'), { target: { value: '90' } });
    fireEvent.click(await within(form).findByRole('checkbox', { name: 'shop/smart' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Add package' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
        name: 'Pro',
        priceUsd: '50',
        bonusPercent: '12.5',
        validityDays: 90,
        allowedModels: ['mdl_b'],
      });
    });
  });

  it('gives a customer gift credit with a validity and shows its grants', async () => {
    const calls = mockApi(route);
    await renderPage(PromotionsPage);
    const form = await screen.findByRole('form', { name: 'Gift credit with an expiry date' });
    await within(form).findByRole('option', { name: 'Acme' });
    fireEvent.change(within(form).getByLabelText('Customer'), { target: { value: 'org_a' } });
    const grant = within(await screen.findByTestId('grant-row'));
    expect(grant.getByText('Operator gift')).toBeTruthy();
    expect(grant.getByText('Active')).toBeTruthy();
    expect(grant.getByText('All models')).toBeTruthy();

    fireEvent.change(within(form).getByLabelText('Amount (USD)'), { target: { value: '5' } });
    fireEvent.change(within(form).getByLabelText('Validity (days)'), { target: { value: '14' } });
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'launch gift' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Give credit' }));
    await waitFor(() => {
      const body = calls.find((c) => c.method === 'POST')?.body;
      expect(body).toMatchObject({ amountUsd: '5', validDays: 14, reason: 'launch gift' });
      expect(String(body?.idempotencyKey)).toMatch(/^dash-/);
    });
    expect(await screen.findByText('Credit given (transaction wtx_9).')).toBeTruthy();

    fireEvent.click(within(form).getByRole('button', { name: 'Settle expired credit now' }));
    expect(await screen.findByText('2 expired grants closed (USD 7).')).toBeTruthy();
  });
});
