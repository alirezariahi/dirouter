/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import SecurityPage from './security';

type Role = 'OWNER' | 'ADMIN';

// The settings provider follows the system colour scheme, which jsdom does not have.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

const PENDING = {
  domain: 'corp.example.com',
  txtName: '_dirouter-challenge.corp.example.com',
  txtValue: 'dirouter-domain-verification=abc123',
  verified: false,
  verifiedAt: null,
  lastCheckedAt: null,
};

function mockApi(role: Role, verifyStatus = 200) {
  const calls: { path: string; method: string }[] = [];
  let verified = false;
  const user = {
    id: 'usr_1',
    email: 'owner@example.com',
    name: 'Owner',
    organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role }],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      const method = init.method ?? 'GET';
      calls.push({ path, method });
      let body: unknown = {};
      let status = 200;
      if (path === '/auth/login') body = { accessToken: 'token' };
      else if (path === '/auth/me') body = user;
      else if (path === '/orgs/org_1/sso/domains') body = [{ ...PENDING, verified }];
      else if (path === '/orgs/org_1/sso/domains/corp.example.com/verify') {
        status = verifyStatus;
        if (status === 200) {
          verified = true;
          body = { ...PENDING, verified: true };
        } else
          body = {
            code: 'invalid_request',
            status,
            title: 'Invalid request',
            detail: 'The TXT record is missing',
          };
      } else if (path === '/orgs/org_1/security')
        body = { mfaRequiredRoles: [], passwordLoginDisabled: false, ssoEnabled: true };
      else if (path.endsWith('/audit')) body = { items: [], nextCursor: null };
      else if (/\/(sso|roles|scim\/tokens|service-accounts|change-requests)$/.test(path)) body = [];
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

async function renderPage() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsProvider>
        <SecurityPage />
      </SettingsProvider>
    </QueryClientProvider>,
  );
}

describe('SSO domain verification on the security page', () => {
  beforeEach(async () => {
    resetSessionForTests();
    setupI18n('en');
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the TXT record to publish and verifies the domain on request', async () => {
    const calls = mockApi('OWNER');
    await renderPage();
    const row = await screen.findByTestId('sso-domain-corp.example.com');
    expect(within(row).getByText(PENDING.txtName)).toBeTruthy();
    expect(within(row).getByText(PENDING.txtValue)).toBeTruthy();
    expect(within(row).getByText('Not verified')).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Verify' }));
    });
    expect(await screen.findByText('corp.example.com is verified.')).toBeTruthy();
    expect(
      calls.some(
        (call) =>
          call.method === 'POST' && call.path === '/orgs/org_1/sso/domains/corp.example.com/verify',
      ),
    ).toBe(true);
    expect(
      await within(await screen.findByTestId('sso-domain-corp.example.com')).findByText('Verified'),
    ).toBeTruthy();
  });

  it('reports a missing record, and only an owner may ask for the check', async () => {
    mockApi('OWNER', 400);
    await renderPage();
    const row = await screen.findByTestId('sso-domain-corp.example.com');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Verify' }));
    });
    expect(await screen.findByText(/TXT record is missing/)).toBeTruthy();

    cleanup();
    resetSessionForTests();
    mockApi('ADMIN');
    await renderPage();
    const adminRow = await screen.findByTestId('sso-domain-corp.example.com');
    expect(
      within(adminRow).getByRole<HTMLButtonElement>('button', { name: 'Verify' }).disabled,
    ).toBe(true);
  });
});
