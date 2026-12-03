/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { ContextOverflowSettings } from './context-overflow-settings';

type Call = { path: string; method: string; body?: Record<string, unknown> };

function mockApi() {
  const calls: Call[] = [];
  let settings: Record<string, unknown> = { overflow: 'error', summaryModel: null };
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
      else if (path === '/orgs/org_1/context/settings') {
        if (method === 'PUT' && body) settings = body;
        response = settings;
      }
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

async function renderSettings(canManage = true) {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ContextOverflowSettings orgId="org_1" canManage={canManage} />
    </QueryClientProvider>,
  );
}

describe('context overflow settings (card 43.3)', () => {
  it('starts at the error and saves summarize with its model', async () => {
    const calls = mockApi();
    await renderSettings();
    const form = await screen.findByRole('form', { name: 'Context overflow' });
    expect(
      within(form)
        .getByLabelText(/Error \(default\)/)
        .getAttribute('type'),
    ).toBe('radio');
    expect(within(form).getByLabelText<HTMLInputElement>(/Error \(default\)/).checked).toBe(true);
    fireEvent.click(within(form).getByLabelText(/Summarize the oldest turns/));
    const save = within(form).getByRole<HTMLButtonElement>('button', { name: 'Save' });
    // A summary needs a model.
    expect(save.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText('Summary model (model, alias or combo)'), {
      target: { value: 'openai/gpt-4.1-mini' },
    });
    fireEvent.click(save);
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        overflow: 'summarize',
        summaryModel: 'openai/gpt-4.1-mini',
      });
    });
    expect((await within(form).findByRole('status')).textContent).toBe('Saved.');

    fireEvent.click(within(form).getByLabelText(/Drop the oldest turns/));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'PUT').at(-1)?.body).toEqual({
        overflow: 'truncate',
        summaryModel: null,
      });
    });
  });

  it('is read-only without the right to manage the organization', async () => {
    mockApi();
    await renderSettings(false);
    const form = await screen.findByRole('form', { name: 'Context overflow' });
    expect(within(form).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(form).getByLabelText<HTMLInputElement>(/Drop the oldest turns/).disabled).toBe(
      true,
    );
  });
});
