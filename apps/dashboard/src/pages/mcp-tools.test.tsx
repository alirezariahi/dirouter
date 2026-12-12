/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { formatToolset, idList, parseToolset } from '../lib/mcp-controls';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import McpApprovalsPage from './mcp-approvals';
import McpToolsPage from './mcp-tools';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

const SERVERS = [
  { id: 'mcp_gh', slug: 'github', transport: 'streamable-http' },
  { id: 'mcp_fs', slug: 'files', transport: 'streamable-http' },
];
const VIRTUAL = [
  {
    id: 'mvs_1',
    name: 'Dev tools',
    slug: 'dev-tools',
    description: null,
    enabled: true,
    endpoint: '/mcp/v/dev-tools',
    tools: [{ serverId: 'mcp_gh', tool: 'create_issue', alias: 'new_issue' }],
    teamIds: ['team_dev'],
    projectIds: [],
    keyIds: [],
  },
];
const POLICIES = [
  {
    id: 'mtp_1',
    name: 'Delete only for admins',
    enabled: true,
    priority: 10,
    mode: 'enforce',
    effect: 'deny',
    condition: "tool.upstream.startsWith('delete') && identity.role != 'admin'",
    message: null,
    approvalTimeoutSeconds: null,
    approvalChannelIds: [],
  },
];
const LIMITS = [
  {
    id: 'mtl_1',
    tool: 'github__create_issue',
    keyId: null,
    perKey: true,
    requestsPerMinute: 10,
    maxConcurrency: null,
    priceUsd: '0.10000000',
  },
];
const APPROVALS = [
  {
    id: 'mca_1',
    status: 'pending',
    toolName: 'github__delete_repo',
    apiKeyId: 'key_1',
    endUser: null,
    arguments: { repo: 'acme/web' },
    policyName: 'Deletes need a human',
    requestedAt: '2026-12-03T10:00:00.000Z',
    deadline: '2026-12-03T10:05:00.000Z',
    decidedAt: null,
    decidedBy: null,
    comment: null,
  },
];

type Call = { path: string; method: string; query: string; body?: Record<string, unknown> };

function mockApi(role = 'OWNER', approvals: unknown[] = APPROVALS) {
  const calls: Call[] = [];
  const user = {
    id: 'usr_1',
    email: 'owner@example.com',
    name: 'Owner',
    organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role }],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/^\/api\/v1/, '');
      const method = init.method ?? 'GET';
      const body =
        typeof init.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ path, method, query: parsed.search, ...(body ? { body } : {}) });
      const base = '/orgs/org_1/mcp';
      let response: unknown = {};
      if (path === '/auth/login') response = { accessToken: 'token' };
      else if (path === '/auth/me') response = user;
      else if (path === `${base}/servers`) response = SERVERS;
      else if (path === `${base}/virtual-servers` && method === 'GET') response = VIRTUAL;
      else if (path === `${base}/policies` && method === 'GET') response = POLICIES;
      else if (path === `${base}/policies/evaluate`)
        response = {
          effect: 'deny',
          decidedBy: { id: 'mtp_1', name: 'Delete only for admins' },
          logOnly: [],
        };
      else if (path === `${base}/tool-limits` && method === 'GET') response = LIMITS;
      else if (path === `${base}/tool-costs`)
        response = {
          totalUsd: '0.30000000',
          tools: [{ tool: 'github__create_issue', calls: 3, errors: 0, costUsd: '0.30000000' }],
        };
      else if (path === `${base}/approvals`) response = approvals;
      else if (path.endsWith('/approve'))
        response = { ...APPROVALS[0], status: 'approved', decidedAt: '2026-12-03T10:01:00.000Z' };
      return Promise.resolve(
        new Response(JSON.stringify(response), {
          status:
            method === 'POST' && !path.includes('/evaluate') && !path.includes('/approve')
              ? 201
              : 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return calls;
}

async function renderPage(page: ReactNode) {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsProvider>{page}</SettingsProvider>
    </QueryClientProvider>,
  );
}

const fill = (container: HTMLElement, name: string, value: string) => {
  const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${name}`);
  if (!input) throw new Error(`no field ${name}`);
  fireEvent.change(input, { target: { value } });
};

beforeEach(async () => {
  localStorage.clear();
  resetSessionForTests();
  setupI18n('en');
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('toolset lines', () => {
  it('parses tools with aliases and descriptions, and reports bad lines', () => {
    expect(
      parseToolset('github__create_issue as new_issue : Files an issue\n\nfiles__read', SERVERS),
    ).toEqual([
      {
        serverId: 'mcp_gh',
        tool: 'create_issue',
        alias: 'new_issue',
        description: 'Files an issue',
      },
      { serverId: 'mcp_fs', tool: 'read' },
    ]);
    expect(parseToolset('github__a\nslack__post', SERVERS)).toEqual({ badLine: 2 });
    expect(parseToolset('not a tool', SERVERS)).toEqual({ badLine: 1 });
    expect(
      formatToolset([{ serverId: 'mcp_gh', tool: 'a', alias: 'b', description: 'c' }], SERVERS),
    ).toBe('github__a as b : c');
    expect(idList(' a, b,,a ')).toEqual(['a', 'b']);
  });
});

describe('MCP tool controls page (epic 38)', () => {
  it('creates a virtual server from two upstreams', async () => {
    const calls = mockApi();
    await renderPage(<McpToolsPage />);
    expect(await screen.findByText('/mcp/v/dev-tools')).toBeDefined();
    const form = screen.getByTestId('virtual-server-form');
    fill(form, 'vs-name', 'Support');
    fill(form, 'vs-slug', 'support');
    fill(form, 'vs-tools', 'github__create_issue as open_ticket\nfiles__read : Reads a file');
    fill(form, 'vs-keyIds', 'key_1, key_2');
    fireEvent.submit(form);
    await waitFor(() => {
      expect(calls.some((c) => c.path.endsWith('/virtual-servers') && c.method === 'POST')).toBe(
        true,
      );
    });
    expect(
      calls.find((c) => c.path.endsWith('/virtual-servers') && c.method === 'POST')?.body,
    ).toEqual({
      name: 'Support',
      slug: 'support',
      description: null,
      tools: [
        { serverId: 'mcp_gh', tool: 'create_issue', alias: 'open_ticket' },
        { serverId: 'mcp_fs', tool: 'read', description: 'Reads a file' },
      ],
      teamIds: [],
      projectIds: [],
      keyIds: ['key_1', 'key_2'],
    });
  });

  it('adds an approval policy, switches a policy to log-only and tries a sample call', async () => {
    const calls = mockApi();
    await renderPage(<McpToolsPage />);
    const row = await screen.findByTestId('tool-policy');
    fireEvent.click(within(row).getByText('Log only'));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ mode: 'log_only' });
    });
    const form = screen.getByTestId('policy-form');
    fill(form, 'policy-name', 'Deletes need a human');
    fill(form, 'policy-effect', 'approval');
    fill(form, 'policy-condition', "tool.upstream.startsWith('delete')");
    fill(form, 'policy-timeout', '120');
    fill(form, 'policy-channels', 'nch_tg');
    fireEvent.submit(form);
    await waitFor(() => {
      expect(calls.find((c) => c.path.endsWith('/policies') && c.method === 'POST')?.body).toEqual({
        name: 'Deletes need a human',
        mode: 'enforce',
        effect: 'approval',
        condition: "tool.upstream.startsWith('delete')",
        message: null,
        approvalTimeoutSeconds: 120,
        approvalChannelIds: ['nch_tg'],
      });
    });
    const sample = screen.getByTestId('policy-try');
    fill(sample, 'try-tool', 'github__delete_repo');
    fireEvent.submit(sample);
    expect((await screen.findByTestId('policy-try-result')).textContent).toContain(
      'Result: Deny · decided by "Delete only for admins"',
    );
    expect(calls.find((c) => c.path.endsWith('/evaluate'))?.body).toEqual({
      identity: { role: 'member' },
      tool: { name: 'github__delete_repo', args: {} },
    });
  });

  it('adds a tool limit with a price and shows tool costs', async () => {
    const calls = mockApi();
    await renderPage(<McpToolsPage />);
    expect((await screen.findByTestId('tool-costs')).textContent).toContain('github__create_issue');
    const form = screen.getByTestId('limit-form');
    fill(form, 'limit-tool', 'files__*');
    fill(form, 'limit-rpm', '10');
    fill(form, 'limit-price', '0.05');
    fireEvent.submit(form);
    await waitFor(() => {
      expect(
        calls.find((c) => c.path.endsWith('/tool-limits') && c.method === 'POST')?.body,
      ).toEqual({ tool: 'files__*', perKey: true, requestsPerMinute: 10, priceUsd: '0.05' });
    });
  });

  it('is read-only without mcp:write', async () => {
    mockApi('VIEWER');
    await renderPage(<McpToolsPage />);
    await screen.findByTestId('virtual-servers');
    expect(screen.queryByTestId('virtual-server-form')).toBeNull();
    expect(screen.queryByTestId('policy-form')).toBeNull();
    expect(screen.queryByTestId('limit-form')).toBeNull();
    expect(screen.queryByTestId('policy-try')).toBeNull();
  });
});

describe('approvals inbox (card 38.5)', () => {
  it('lists pending requests and approves one with a comment', async () => {
    const calls = mockApi();
    await renderPage(<McpApprovalsPage />);
    const row = await screen.findByTestId('approval');
    expect(row.textContent).toContain('github__delete_repo');
    expect(row.textContent).toContain('acme/web');
    fireEvent.change(within(row).getByLabelText('Comment (optional)'), {
      target: { value: 'ok for staging' },
    });
    fireEvent.click(within(row).getByText('Approve'));
    await waitFor(() => {
      expect(calls.find((c) => c.path.endsWith('/approve'))).toMatchObject({
        path: '/orgs/org_1/mcp/approvals/mca_1/approve',
        method: 'POST',
        body: { comment: 'ok for staging' },
      });
    });
    expect(calls.find((c) => c.path.endsWith('/approvals'))?.query).toBe('?status=pending');
  });

  it('warns prominently when secrets are masked or arguments are cut', async () => {
    mockApi('OWNER', [
      {
        ...APPROVALS[0],
        arguments: { command: 'deploy [secret masked: sk_key]' },
        argumentsTruncated: true,
        maskedContent: true,
        maskedSpans: 1,
        maskedCharacters: 51,
      },
    ]);
    await renderPage(<McpApprovalsPage />);
    const row = await screen.findByTestId('approval');
    const masked = within(row).getByTestId('approval-masked');
    expect(masked.getAttribute('role')).toBe('alert');
    expect(masked.textContent).toContain('1 secret value(s) (51 characters) are masked');
    expect(within(row).getByTestId('approval-truncated').textContent).toContain(
      'too long or too deep',
    );
  });

  it('shows no warning when nothing is masked or cut', async () => {
    mockApi();
    await renderPage(<McpApprovalsPage />);
    const row = await screen.findByTestId('approval');
    expect(within(row).queryByTestId('approval-masked')).toBeNull();
    expect(within(row).queryByTestId('approval-truncated')).toBeNull();
  });

  it('shows no decision buttons without mcp:write', async () => {
    mockApi('VIEWER');
    await renderPage(<McpApprovalsPage />);
    const row = await screen.findByTestId('approval');
    expect(within(row).queryByText('Approve')).toBeNull();
  });
});
