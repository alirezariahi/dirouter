/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../i18n';
import { login, resetSessionForTests } from '../lib/session';
import { SettingsProvider } from '../settings';
import ConfigPage from './config';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

function mockApi(isPlatform: boolean) {
  const paths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      paths.push(path);
      let response: unknown = {};
      if (path === '/auth/login') response = { accessToken: 'token' };
      else if (path === '/auth/me')
        response = {
          id: 'usr_1',
          email: 'owner@example.com',
          name: 'Owner',
          organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme', role: 'OWNER', isPlatform }],
        };
      else if (path === '/orgs/org_1/config/settings')
        response = { stored: { failMode: 'open' }, effective: { failMode: 'open' } };
      else if (path === '/orgs/org_1/config/versions')
        response = [
          { version: 2, checksum: 'c', reason: null, createdAt: '2026-12-01T00:00:00Z' },
          { version: 1, checksum: 'c', reason: 'import: mine', createdAt: '2026-12-01T00:00:00Z' },
        ];
      return Promise.resolve(
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return paths;
}

async function renderPage() {
  await act(async () => {
    await login('owner@example.com', 'password');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsProvider>
        <ConfigPage />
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

describe('config page: gateway settings are the operator’s', () => {
  it('hides the settings from the owner of a customer organization and never asks for them', async () => {
    const paths = mockApi(false);
    await renderPage();
    expect(await screen.findByTestId('settings-operator-only')).toBeTruthy();
    expect((await screen.findByTestId('config-versions')).textContent).toContain('import: mine');
    expect(screen.queryByRole('textbox', { name: 'Gateway-wide settings' })).toBeNull();
    expect(paths).not.toContain('/orgs/org_1/config/settings');
  });

  it('lets the owner of the platform organization edit them', async () => {
    const paths = mockApi(true);
    await renderPage();
    await screen.findByTestId('config-versions');
    expect(screen.queryByTestId('settings-operator-only')).toBeNull();
    expect(await screen.findByRole('textbox', { name: 'Gateway-wide settings' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(paths).toContain('/orgs/org_1/config/settings');
  });
});
