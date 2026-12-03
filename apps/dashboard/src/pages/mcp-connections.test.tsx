import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import { McpConnectionsSection, PENDING_KEY } from './mcp-connections';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

type Call = { path: string; method: string; body?: Record<string, unknown> };

function mockApi() {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      const method = init.method ?? 'GET';
      const body =
        typeof init.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ path, method, ...(body ? { body } : {}) });
      const routes: Record<string, unknown> = {
        'POST /auth/login': { accessToken: 'token' },
        'GET /auth/me': {
          id: 'usr_1',
          email: 'owner@example.com',
          name: 'Owner',
          organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role: 'OWNER' }],
        },
        'GET /orgs/org_1/mcp/connections': [
          {
            serverId: 'mcp_mail',
            name: 'Mail',
            slug: 'mail',
            status: 'expired',
            connectedAt: '2026-12-01T10:00:00.000Z',
          },
        ],
        'GET /orgs/org_1/mcp/servers': [
          {
            id: 'mcp_mail',
            name: 'Mail',
            slug: 'mail',
            transport: 'streamable-http',
            oauth: { perUser: true },
          },
          { id: 'mcp_docs', name: 'Docs', slug: 'docs', transport: 'streamable-http', oauth: null },
        ],
        'GET /orgs/org_1/mcp/servers/mcp_mail/connections': [
          {
            userId: 'usr_2',
            email: 'bob@example.com',
            name: 'Bob',
            status: 'connected',
            connectedAt: '2026-12-02T10:00:00.000Z',
          },
        ],
        'POST /orgs/org_1/mcp/connections/mcp_mail/authorize': {
          authorizationUrl: 'https://as.example/authorize',
        },
      };
      const key = `${method} ${path}`;
      const known = key in routes || method === 'DELETE' || method === 'PATCH';
      return Promise.resolve(
        new Response(JSON.stringify(routes[key] ?? {}), {
          status: known ? 200 : 404,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

async function renderSection() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SettingsProvider>
        <McpConnectionsSection base="/orgs/org_1" canWrite />
      </SettingsProvider>
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  resetSessionForTests();
  setupI18n('en');
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('per-user MCP connections on the MCP page (card 38.1)', () => {
  it('connects my account, turns per-user OAuth on and revokes a user', async () => {
    const calls = mockApi();
    const assign = vi.fn();
    vi.stubGlobal('location', {
      href: 'http://dash.test/mcp',
      protocol: 'http:',
      host: 'dash.test',
      hostname: 'dash.test',
      assign,
      origin: 'http://dash.test',
      pathname: '/mcp',
      search: '',
    });
    await renderSection();
    const mine = await screen.findByTestId('mcp-my-connections');
    expect(within(mine).getByText(/Expired; connect again/)).toBeTruthy();

    fireEvent.click(within(mine).getByRole('button', { name: 'Connect again' }));
    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith('https://as.example/authorize');
    });
    expect(sessionStorage.getItem(PENDING_KEY)).toBe('mcp_mail');
    expect(calls.find((c) => c.path.endsWith('/authorize'))?.body).toEqual({
      redirectUri: 'http://dash.test/mcp',
    });

    // An administrator turns per-user OAuth on for another server.
    fireEvent.change(await screen.findByLabelText('Server for personal connections'), {
      target: { value: 'mcp_docs' },
    });
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'docs-client' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on personal connections' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
        path: '/orgs/org_1/mcp/servers/mcp_docs',
        body: {
          oauth: { grantType: 'authorization_code', clientId: 'docs-client', perUser: true },
        },
      });
    });

    // ...and sees who connected the Mail server, and revokes Bob.
    const users = await screen.findByTestId('mcp-user-connections-mail');
    expect(within(users).getByText(/bob@example.com/)).toBeTruthy();
    fireEvent.click(within(users).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'DELETE' &&
            c.path === '/orgs/org_1/mcp/servers/mcp_mail/connections/usr_2',
        ),
      ).toBe(true);
    });
  });
});
