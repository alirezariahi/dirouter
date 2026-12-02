/** @vitest-environment jsdom */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../../i18n';
import { resetSessionForTests } from '../../lib/session';
import { CouponsSection, ReferralsSection } from './growth-sections';
import { type Call, mockApi, renderPage, stubMatchMedia } from './test-kit';

stubMatchMedia();

const COUPON = {
  id: 'cpn_1',
  code: 'WELCOME25',
  kind: 'percent',
  percent: '25.00',
  amountUsd: null,
  maxDiscountUsd: '10.00000000',
  minTopupUsd: '4.00000000',
  maxRedemptions: 3,
  perOrganization: 1,
  redemptions: 2,
  expiresAt: null,
  active: true,
  usable: true,
};
const TERMS = {
  enabled: false,
  basis: 'topup',
  rewardPercent: '10',
  minTopupUsd: '5',
  maxRewardUsd: '0',
  rewardValidDays: 0,
};
const REFERRAL = {
  id: 'ref_1',
  referrerName: 'Acme',
  referredName: 'Globex',
  status: 'blocked',
  blockedReason: 'the two organizations share a member',
  rewardBaseUsd: '0.00000000',
  rewardedUsd: '0.00000000',
  createdAt: '2026-12-01T10:00:00.000Z',
};

const route = (call: Call) => {
  const path = call.path.replace('/orgs/org_p/billing', '');
  if (path === '/coupons' && call.method === 'GET') return { status: 200, body: [COUPON] };
  if (path === '/coupons' && call.method === 'POST') return { status: 201, body: COUPON };
  if (path === '/coupons/cpn_1') return { status: 200, body: COUPON };
  if (path === '/settings') return { status: 200, body: { referral: TERMS } };
  if (path === '/referrals') return { status: 200, body: [REFERRAL] };
  if (path === '/referrals/settle')
    return { status: 200, body: { grantedUsd: '3.00000000', takenBackUsd: '1.00000000' } };
  return undefined;
};

describe('billing coupons and referrals (card 35.5)', () => {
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

  it('lists coupons with their uses, switches one off and defines a new one', async () => {
    const calls = mockApi(route);
    await renderPage(CouponsSection);
    const row = within(await screen.findByTestId('coupon-row'));
    expect(row.getByText('WELCOME25')).toBeTruthy();
    expect(row.getByText('25%')).toBeTruthy();
    expect(row.getByText('2 / 3')).toBeTruthy();
    expect(row.getByText('Usable')).toBeTruthy();
    fireEvent.click(row.getByRole('checkbox', { name: 'Activate WELCOME25' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ active: false });
    });

    const form = screen.getByRole('form', { name: 'New coupon' });
    fireEvent.change(within(form).getByLabelText('Code'), { target: { value: 'FIVEOFF' } });
    fireEvent.change(within(form).getByLabelText('Kind'), { target: { value: 'amount' } });
    fireEvent.change(within(form).getByLabelText('Amount (USD)'), { target: { value: '5' } });
    fireEvent.change(within(form).getByLabelText('Maximum uses'), { target: { value: '100' } });
    fireEvent.change(within(form).getByLabelText('Valid through'), {
      target: { value: '2027-01-31' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Add coupon' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
        code: 'FIVEOFF',
        kind: 'amount',
        amountUsd: '5',
        maxRedemptions: 100,
        expiresAt: '2027-01-31T23:59:59.000Z',
      });
    });
  });

  it('saves only the referral terms, settles rewards and shows why a referral is blocked', async () => {
    const calls = mockApi(route);
    await renderPage(ReferralsSection);
    const form = await screen.findByRole('form', { name: 'Referral terms' });
    fireEvent.click(within(form).getByRole('checkbox', { name: 'Referrals are on' }));
    fireEvent.change(within(form).getByLabelText('Reward percent'), { target: { value: '15' } });
    fireEvent.change(within(form).getByLabelText('Reward basis'), { target: { value: 'usage' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save terms' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        referral: { ...TERMS, enabled: true, basis: 'usage', rewardPercent: '15' },
      });
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Settle rewards now' }));
    expect(await screen.findByText('Granted: USD 3 · taken back: USD 1')).toBeTruthy();

    const row = within(await screen.findByTestId('referral-row'));
    expect(row.getByText('Acme')).toBeTruthy();
    expect(row.getByText('Globex')).toBeTruthy();
    expect(row.getByText('Blocked')).toBeTruthy();
    expect(row.getByText('the two organizations share a member')).toBeTruthy();
  });
});
