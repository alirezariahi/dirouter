import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../lib/i18n-provider';
import { signOut, start } from '../lib/session';
import { CreditsCards } from './credits';

const GRANTS = [
  {
    id: 'grt_1',
    source: 'package',
    amountUsd: '12.00000000',
    remainingUsd: '7.50000000',
    allowedModelSlugs: ['shop/fast'],
    expiresAt: '2027-01-01T00:00:00.000Z',
    expired: false,
  },
  {
    id: 'grt_2',
    source: 'gift',
    amountUsd: '3.00000000',
    remainingUsd: '3.00000000',
    allowedModelSlugs: [],
    expiresAt: '2026-01-01T00:00:00.000Z',
    expired: true,
  },
];
const PACKAGES = [
  {
    id: 'pkg_1',
    name: 'Starter',
    priceUsd: '10.00000000',
    bonusPercent: '20.00',
    creditUsd: '12.00000000',
    validityDays: 30,
    allowedModelSlugs: ['shop/fast'],
  },
];

function mockApi(grants: unknown[], packages: unknown[]) {
  const calls: { key: string; body?: unknown }[] = [];
  const routes: Record<string, unknown> = {
    'GET /auth/me': {
      id: 'u',
      email: 'dev@example.com',
      name: 'Dev',
      emailVerified: true,
      organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
    },
    'GET /orgs/org1/wallet/grants': grants,
    'GET /orgs/org1/wallet/packages': packages,
    'POST /orgs/org1/wallet/payments': { paymentId: 'pay_1', redirectUrl: '/app/billing?paid=1' },
    'POST /auth/logout': {},
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const key = `${init?.method ?? 'GET'} ${new URL(input).pathname.replace(/^\/api\/v1/, '')}`;
      calls.push({
        key,
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
      });
      const body = routes[key];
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

const renderCards = async (providers: string[]) => {
  await start({ accessToken: 'token' });
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>
        <CreditsCards providers={providers} />
      </I18nProvider>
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

describe('portal credit grants and packages (card 35.2)', () => {
  it('shows what is left of each grant, until when and for which models', async () => {
    mockApi(GRANTS, []);
    await renderCards(['stripe']);
    const rows = within(await screen.findByTestId('grants')).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Package');
    expect(rows[0]?.textContent).toContain('only for shop/fast');
    expect(rows[0]?.textContent).toContain('$7.50 left of $12.00');
    expect(rows[0]?.textContent).toContain('until');
    expect(rows[1]?.textContent).toContain('Gift code');
    expect(rows[1]?.textContent).toContain('all models');
    expect(rows[1]?.textContent).toContain('expired');
    expect(screen.queryByTestId('packages')).toBeNull();
  });

  it('sells a package through the chosen payment provider', async () => {
    const calls = mockApi([], PACKAGES);
    await renderCards(['stripe']);
    const card = within(await screen.findByTestId('packages'));
    expect(card.getByText('Starter')).toBeTruthy();
    expect(card.getByRole('listitem').textContent).toContain('$10.00 → $12.00 credit you receive');
    expect(card.getByRole('listitem').textContent).toContain('20% bonus · 30 days valid');
    fireEvent.click(card.getByRole('button', { name: 'Buy with Stripe' }));
    await waitFor(() => {
      expect(calls.find((c) => c.key === 'POST /orgs/org1/wallet/payments')?.body).toMatchObject({
        provider: 'stripe',
        packageId: 'pkg_1',
      });
    });
  });

  it('renders nothing when there is neither a grant nor a package', async () => {
    mockApi([], []);
    const view = await renderCards(['stripe']);
    await waitFor(() => {
      expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(3);
    });
    expect(view.container.textContent).toBe('');
  });
});
