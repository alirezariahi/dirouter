import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../lib/i18n-provider';
import { REFERRAL_STORAGE, useReferralClaim } from '../lib/referral';
import { navigate } from '../lib/router';
import { signOut, start } from '../lib/session';
import { CouponField, ReferralCard } from './growth';

type Reply = { status: number; body: unknown };

function mockApi(routes: Record<string, Reply>) {
  const calls: { key: string; query: string; body?: unknown }[] = [];
  const all: Record<string, Reply> = {
    'GET /auth/me': {
      status: 200,
      body: {
        id: 'u',
        email: 'dev@example.com',
        name: 'Dev',
        emailVerified: true,
        organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
      },
    },
    'POST /auth/logout': { status: 200, body: {} },
    ...routes,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const key = `${init?.method ?? 'GET'} ${new URL(input).pathname.replace(/^\/api\/v1/, '')}`;
      calls.push({
        key,
        query: new URL(input).search,
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
      });
      const reply = all[key] ?? { status: 404, body: { title: 'not found' } };
      return Promise.resolve(
        new Response(JSON.stringify(reply.body), {
          status: reply.status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

const show = (node: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );

function Coupon() {
  const [code, setCode] = useState('');
  return <CouponField amount="20" value={code} onChange={setCode} />;
}
function Claimer({ signedIn }: { signedIn: boolean }) {
  useReferralClaim(signedIn);
  return null;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dirouter.portal.lang', 'en');
});
afterEach(async () => {
  cleanup();
  await signOut();
  vi.unstubAllGlobals();
  navigate('/', true);
});

describe('portal coupons and referrals (card 35.5)', () => {
  it('checks a coupon against the top-up amount and shows what is left to pay', async () => {
    const calls = mockApi({
      'GET /orgs/org1/wallet/coupons/check': {
        status: 200,
        body: { discountUsd: '5.00000000', payUsd: '15.00000000' },
      },
    });
    await start({ accessToken: 'token' });
    show(<Coupon />);
    fireEvent.change(screen.getByLabelText('Coupon code (optional)'), {
      target: { value: 'WELCOME25' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check code' }));
    expect((await screen.findByRole('status')).textContent).toBe(
      'You pay: $15.00 ($5.00 discount)',
    );
    expect(calls.find((c) => c.key.endsWith('/coupons/check'))?.query).toBe(
      '?code=WELCOME25&amountUsd=20',
    );
  });

  it('shows why a coupon does not apply', async () => {
    mockApi({
      'GET /orgs/org1/wallet/coupons/check': {
        status: 422,
        body: { detail: 'This coupon is not valid' },
      },
    });
    await start({ accessToken: 'token' });
    show(<Coupon />);
    fireEvent.change(screen.getByLabelText('Coupon code (optional)'), {
      target: { value: 'NOPE' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check code' }));
    expect((await screen.findByRole('alert')).textContent).toContain('This coupon is not valid');
  });

  it('shows the referral link, the terms and the rewards earned', async () => {
    mockApi({
      'GET /orgs/org1/wallet/referral': {
        status: 200,
        body: {
          enabled: true,
          code: 'ABCD2345',
          link: 'https://portal.example/signup?ref=ABCD2345',
          terms: { basis: 'topup', rewardPercent: '10', minTopupUsd: '5' },
          referrals: [
            { id: 'ref_1', status: 'qualified', rewardedUsd: '1.50000000' },
            { id: 'ref_2', status: 'pending', rewardedUsd: '0.00000000' },
          ],
          totalRewardedUsd: '1.50000000',
        },
      },
    });
    await start({ accessToken: 'token' });
    show(<ReferralCard />);
    expect(await screen.findByText('https://portal.example/signup?ref=ABCD2345')).toBeTruthy();
    expect(screen.getByText(/at least \$5, you receive 10% of their top-ups/)).toBeTruthy();
    expect(screen.getByTestId('referral-earned').textContent).toBe(
      'Rewards earned: $1.50 · Invited: 2',
    );
    expect(screen.getByTestId('referrals').textContent).toContain('waiting for a top-up');
  });

  it('is hidden while referrals are switched off', async () => {
    const calls = mockApi({
      'GET /orgs/org1/wallet/referral': {
        status: 200,
        body: { enabled: false, code: null, link: null, terms: {}, referrals: [] },
      },
    });
    await start({ accessToken: 'token' });
    const view = show(<ReferralCard />);
    await waitFor(() => {
      expect(calls.some((c) => c.key === 'GET /orgs/org1/wallet/referral')).toBe(true);
    });
    expect(view.container.textContent).toBe('');
  });

  it('remembers the code of a referral link and claims it once after sign-in', async () => {
    const calls = mockApi({
      'POST /orgs/org1/wallet/referral/claim': { status: 200, body: { claimed: true } },
    });
    navigate('/signup?ref=ABCD2345', true);
    const view = show(<Claimer signedIn={false} />);
    expect(localStorage.getItem(REFERRAL_STORAGE)).toBe('ABCD2345');
    expect(calls.some((c) => c.key.endsWith('/referral/claim'))).toBe(false);

    await start({ accessToken: 'token' });
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <Claimer signedIn />
        </I18nProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(calls.find((c) => c.key.endsWith('/referral/claim'))?.body).toEqual({
        code: 'ABCD2345',
      });
    });
    expect(localStorage.getItem(REFERRAL_STORAGE)).toBeNull();
    expect(calls.filter((c) => c.key.endsWith('/referral/claim'))).toHaveLength(1);
  });
});
