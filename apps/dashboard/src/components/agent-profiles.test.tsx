/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { AgentProfiles } from './agent-profiles';

type Call = { path: string; method: string; body?: Record<string, unknown> };

const PROFILE = {
  id: 'apf_1',
  name: 'Long sessions',
  tool: 'claude-code',
  mainModel: 'claude',
  fastModel: 'claude',
  options: {
    disableNonessentialTraffic: true,
    contextEditing: { enabled: true, triggerInputTokens: 50_000, keepToolUses: 4 },
  },
};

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
      let response: unknown = {};
      if (path === '/auth/login') response = { accessToken: 'token' };
      else if (path === '/auth/me')
        response = {
          id: 'usr_1',
          email: 'owner@example.com',
          name: 'Owner',
          organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role: 'OWNER' }],
        };
      else if (path === '/orgs/org_1/agent-profiles') response = [PROFILE];
      return Promise.resolve(
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

beforeEach(async () => {
  localStorage.clear();
  resetSessionForTests();
  setupI18n('en');
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderProfiles() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AgentProfiles base="/orgs/org_1" projects={[{ id: 'prj_1', name: 'Web' }]} canWrite />
    </QueryClientProvider>,
  );
}

describe('agent profiles: provider context editing (card 43.2)', () => {
  it('creates a profile with context editing and its threshold and number kept', async () => {
    const calls = mockApi();
    await renderProfiles();
    await screen.findByText('Long sessions');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agents' } });
    fireEvent.change(screen.getByLabelText('Main model'), { target: { value: 'claude' } });
    fireEvent.click(screen.getByLabelText(/Provider context editing/));
    fireEvent.change(screen.getByLabelText('Start clearing above (input tokens)'), {
      target: { value: '60000' },
    });
    fireEvent.change(screen.getByLabelText('Tool uses kept'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create profile' }));
    await waitFor(() => {
      expect(
        calls.find((c) => c.method === 'POST' && c.path === '/orgs/org_1/agent-profiles')?.body,
      ).toEqual({
        name: 'Agents',
        tool: 'claude-code',
        mainModel: 'claude',
        options: {
          disableNonessentialTraffic: false,
          contextEditing: { enabled: true, triggerInputTokens: 60_000, keepToolUses: 2 },
        },
      });
    });
  });

  it('shows the setting on a profile and turns it off keeping the other options', async () => {
    const calls = mockApi();
    await renderProfiles();
    const list = within(await screen.findByTestId('agent-profiles'));
    expect((await list.findByTestId('context-editing-on')).textContent).toBe(
      'Context editing on: above 50,000 tokens, keeps the last 4',
    );
    fireEvent.click(list.getByRole('button', { name: 'Turn off context editing' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
        path: '/orgs/org_1/agent-profiles/apf_1',
        body: {
          options: {
            disableNonessentialTraffic: true,
            contextEditing: { enabled: false, triggerInputTokens: 50_000, keepToolUses: 4 },
          },
        },
      });
    });
  });
});
