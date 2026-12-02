import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../lib/i18n-provider';
import { signOut, start } from '../lib/session';
import { PlanChangeQuote, RefundsCard } from './refunds';

const PAYMENTS = [
  {
    id: 'pay_1',
    provider: 'stripe',
    status: 'succeeded',
    amountUsd: '20.00000000',
    createdAt: '2026-12-01T10:00:00.000Z',
  },
  {
    id: 'pay_2',
    provider: 'stripe',
    status: 'failed',
    amountUsd: '5.00000000',
    createdAt: '2026-12-01T11:00:00.000Z',
  },
];

function mockApi(routes: Record<string, unknown>) {
  const calls: { key: string; body?: unknown }[] = [];
  const all: Record<string, unknown> = {
    'GET /auth/me': {
      id: 'u',
      email: 'dev@example.com',
      name: 'Dev',
      emailVerified: true,
      organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
    },
    'POST /auth/logout': {},
    ...routes,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input);
      const key = `${init?.method ?? 'GET'} ${url.pathname.replace(/^\/api\/v1/, '')}${url.search}`;
      calls.push({
        key,
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
      });
      const body = all[key];
      return Promise.resolve(
        new Response(JSON.stringify(body ?? { title: 'not found' }), {
          status: body === undefined ? 404 : 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

const show = async (node: ReactNode) => {
  await start({ accessToken: 'token' });
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  localStorage.setItem('dirouter.portal.lang', 'en');
});
afterEach(async () => {
  cleanup();
  await signOut();
  vi.unstubAllGlobals();
});

describe('portal refunds (card 35.7)', () => {
  it('asks for part of the unspent credit of a paid payment and shows earlier requests', async () => {
    const calls = mockApi({
      'GET /orgs/org1/wallet/refunds': [
        {
          id: 'rfd_0',
          status: 'succeeded',
          amountUsd: '2.00000000',
          failureReason: null,
          creditNoteNumber: 'CN-2026-000003',
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      'GET /orgs/org1/wallet/payments/pay_1/refund-quote': {
        paidUsd: '20.00000000',
        refundableUsd: '5.00000000',
        requestable: true,
        automatic: false,
        fullOnly: false,
      },
      'POST /orgs/org1/wallet/refunds': { id: 'rfd_1', status: 'pending' },
    });
    await show(<RefundsCard payments={PAYMENTS} />);
    // Only the completed payment can be refunded.
    const rows = within(await screen.findByTestId('refundable-payments')).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect((await screen.findByTestId('refunds')).textContent).toContain(
      'refunded · Credit note CN-2026-000003',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ask for a refund' }));
    expect(await screen.findByText(/carried out after our team approves it/)).toBeTruthy();
    expect(rows[0]?.textContent).toContain('Refundable: $5.00');
    fireEvent.change(screen.getByLabelText('Amount (USD)'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => {
      expect(calls.find((c) => c.key === 'POST /orgs/org1/wallet/refunds')?.body).toEqual({
        paymentId: 'pay_1',
        amountUsd: '3',
      });
    });
  });

  it('says so when nothing unspent is left or the refund period is over', async () => {
    mockApi({
      'GET /orgs/org1/wallet/refunds': [],
      'GET /orgs/org1/wallet/payments/pay_1/refund-quote': {
        paidUsd: '20.00000000',
        refundableUsd: '0.00000000',
        requestable: true,
        automatic: false,
        fullOnly: false,
        blocked: 'no unspent credit to refund',
      },
    });
    await show(<RefundsCard payments={PAYMENTS} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ask for a refund' }));
    expect(await screen.findByText('no unspent credit to refund')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send request' })).toBeNull();
  });

  it('shows what switching to another plan costs or gives back, not for the current plan', async () => {
    mockApi({
      'GET /orgs/org1/wallet/subscription': { plan: { id: 'pln_basic' }, status: 'active' },
      'GET /orgs/org1/wallet/subscription/change-quote?planId=pln_pro': {
        netUsd: '30.00000000',
      },
      'GET /orgs/org1/wallet/subscription/change-quote?planId=pln_free': {
        netUsd: '-12.50000000',
      },
    });
    await show(
      <>
        <PlanChangeQuote planId="pln_basic" />
        <PlanChangeQuote planId="pln_pro" />
        <PlanChangeQuote planId="pln_free" />
      </>,
    );
    await waitFor(() => {
      expect(screen.getAllByTestId('plan-change-quote')).toHaveLength(2);
    });
    const [up, down] = screen.getAllByTestId('plan-change-quote');
    expect(up?.textContent).toBe('Switching to this plan now: $30.00 is taken from your wallet');
    expect(down?.textContent).toBe('Switching to this plan now: $12.50 goes back to your wallet');
  });
});
