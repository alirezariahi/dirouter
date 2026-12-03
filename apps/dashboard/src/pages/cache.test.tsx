/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import CachePage from './cache';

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

function mockApi(role = 'OWNER') {
  const calls: Call[] = [];
  let cap: number | null = 3_600;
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
      calls.push({ path, method, ...(body ? { body } : {}) });
      let response: unknown = {};
      if (path === '/auth/login') response = { accessToken: 'token' };
      else if (path === '/auth/me')
        response = {
          id: 'usr_1',
          email: 'owner@example.com',
          name: 'Owner',
          organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role }],
        };
      else if (path === '/orgs/org_1/stats/cache')
        response = {
          requests: 200,
          hits: 50,
          hitRate: 0.25,
          compressedInputTokens: 0,
          kinds: [
            { kind: 'exact', hits: 40, hitRate: 0.2, savedUsd: '1.5' },
            { kind: 'semantic', hits: 10, hitRate: 0.05, savedUsd: '0.5' },
          ],
        };
      else if (path === '/orgs/org_1/cache/settings') {
        if (method === 'PUT') cap = (body?.maxTtlSeconds as number | null) ?? null;
        response = { maxTtlSeconds: cap };
      } else if (path === '/orgs/org_1/projects') response = [{ id: 'prj_1', name: 'Web' }];
      else if (path === '/orgs/org_1/models') response = [{ id: 'mdl_1', slug: 'openai/gpt' }];
      else if (path === '/orgs/org_1/cache/purge')
        response = { purged: {}, deletedEntries: 7, seq: 3 };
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

async function renderPage() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsProvider>
        <CachePage />
      </SettingsProvider>
    </QueryClientProvider>,
  );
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

describe('cache page (card 43.1)', () => {
  it('shows the hit rate and the savings of both cache kinds', async () => {
    mockApi();
    await renderPage();
    expect((await screen.findByTestId('cache-hit-rate')).textContent).toBe('25%');
    expect(screen.getByTestId('cache-saved').textContent).toBe('$2.00');
    expect(screen.getByTestId('cache-kinds').textContent).toContain('Semantic');
    expect((await screen.findByTestId('cache-ttl-current')).textContent).toContain('3,600');
  });

  it('saves the TTL cap and clears it with an empty field', async () => {
    const calls = mockApi();
    await renderPage();
    const form = await screen.findByRole('form', { name: 'TTL cap' });
    const input = within(form).getByLabelText('Cap (seconds)');
    fireEvent.change(input, { target: { value: '600' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ maxTtlSeconds: 600 });
    });
    expect((await screen.findByRole('status')).textContent).toBe('TTL cap saved.');
    fireEvent.change(within(form).getByLabelText('Cap (seconds)'), { target: { value: '' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'PUT').at(-1)?.body).toEqual({
        maxTtlSeconds: null,
      });
    });
  });

  it('purges by project, model or namespace after a confirmation', async () => {
    const calls = mockApi();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await renderPage();
    const form = await screen.findByRole('form', { name: 'Purge the cache' });
    const submit = within(form).getByRole<HTMLButtonElement>('button', { name: 'Purge' });
    expect(submit.disabled).toBe(true);
    await within(form).findByRole('option', { name: 'Web' });
    fireEvent.change(within(form).getByLabelText('Project'), { target: { value: 'prj_1' } });
    fireEvent.click(submit);
    await waitFor(() => {
      expect(calls.find((c) => c.path === '/orgs/org_1/cache/purge')?.body).toEqual({
        projectId: 'prj_1',
      });
    });
    expect((await screen.findByRole('status')).textContent).toContain('7 entries removed');

    fireEvent.change(within(form).getByLabelText('Purge by'), { target: { value: 'model' } });
    await within(form).findByRole('option', { name: 'openai/gpt' });
    fireEvent.change(within(form).getByLabelText('Model'), { target: { value: 'mdl_1' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Purge' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.path === '/orgs/org_1/cache/purge').at(-1)?.body).toEqual({
        model: 'mdl_1',
      });
    });

    fireEvent.change(within(form).getByLabelText('Purge by'), { target: { value: 'namespace' } });
    fireEvent.change(within(form).getByLabelText('Namespace'), { target: { value: 'tenant-a' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Purge' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.path === '/orgs/org_1/cache/purge').at(-1)?.body).toEqual({
        namespace: 'tenant-a',
      });
    });
  });

  it('shows no purge or cap controls to a member without config:write', async () => {
    mockApi('VIEWER');
    await renderPage();
    await screen.findByTestId('cache-hit-rate');
    expect(screen.queryByRole('form', { name: 'Purge the cache' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'TTL cap' })).toBeNull();
  });
});
