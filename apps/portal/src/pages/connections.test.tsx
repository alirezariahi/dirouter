import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../lib/i18n-provider';
import { signOut, start } from '../lib/session';
import { ConnectionsPage, type McpConnection, PENDING_KEY } from './connections';

const SERVERS: McpConnection[] = [
  {
    serverId: 'mcp_1',
    name: 'Mail',
    slug: 'mail',
    url: 'https://mail.example/mcp',
    enabled: true,
    status: 'connected',
    scope: 'mcp',
    expiresAt: '2026-12-03T12:00:00.000Z',
    connectedAt: '2026-12-01T10:00:00.000Z',
    lastRefreshedAt: null,
    lastUsedAt: null,
  },
  {
    serverId: 'mcp_2',
    name: 'Drive',
    slug: 'drive',
    url: 'https://drive.example/mcp',
    enabled: true,
    status: 'not_connected',
    scope: null,
    expiresAt: null,
    connectedAt: null,
    lastRefreshedAt: null,
    lastUsedAt: null,
  },
];

function mockApi(routes: Record<string, unknown>) {
  const calls: { key: string; body?: unknown }[] = [];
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
        new Response(body === undefined ? null : JSON.stringify(body), {
          status: body === undefined ? 404 : 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

const show = async () => {
  await start({ accessToken: 'token' });
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>
        <ConnectionsPage />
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
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('portal My connections (card 38.1)', () => {
  it('lists per-user servers, starts a consent and disconnects', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      href: 'http://portal.test/app/connections',
      protocol: 'http:',
      host: 'portal.test',
      hostname: 'portal.test',
      pathname: '/app/connections',
      assign,
      origin: 'http://portal.test',
      search: '',
    });
    const calls = mockApi({
      'GET /auth/me': {
        id: 'u',
        email: 'dev@example.com',
        name: 'Dev',
        organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
      },
      'GET /orgs/org1/mcp/connections': SERVERS,
      'POST /orgs/org1/mcp/connections/mcp_2/authorize': {
        authorizationUrl: 'https://as.example/authorize?x=1',
      },
      'DELETE /orgs/org1/mcp/connections/mcp_1': {},
    });
    vi.stubGlobal('confirm', () => true);
    await show();
    expect(await screen.findByText('Mail')).toBeTruthy();
    expect(screen.getByText(/Not connected/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith('https://as.example/authorize?x=1');
    });
    expect(calls.find((c) => c.key.endsWith('/authorize'))?.body).toEqual({
      redirectUri: 'http://portal.test/app/connections',
    });
    expect(sessionStorage.getItem(PENDING_KEY)).toBe('mcp_2');

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => {
      expect(calls.some((c) => c.key === 'DELETE /orgs/org1/mcp/connections/mcp_1')).toBe(true);
    });
  });

  it('finishes the consent when the authorization server sends the user back', async () => {
    sessionStorage.setItem(PENDING_KEY, 'mcp_2');
    window.history.replaceState(null, '', '/app/connections?code=c1&state=s1&iss=https%3A%2F%2Fas');
    const calls = mockApi({
      'GET /auth/me': {
        id: 'u',
        email: 'dev@example.com',
        name: 'Dev',
        organizations: [{ id: 'org1', name: 'W', role: 'OWNER' }],
      },
      'GET /orgs/org1/mcp/connections': SERVERS,
      'POST /orgs/org1/mcp/connections/mcp_2/callback': SERVERS[1],
    });
    await show();
    expect(await screen.findByText('Connected.')).toBeTruthy();
    expect(calls.find((c) => c.key.endsWith('/callback'))?.body).toEqual({
      code: 'c1',
      state: 's1',
      iss: 'https://as',
    });
    expect(window.location.search).toBe('');
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });
});
