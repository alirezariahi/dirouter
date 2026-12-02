/** Inbox, notification settings and the announcement banner in the browser (card 36.2). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LANG_STORAGE } from '../lib/i18n';
import { I18nProvider } from '../lib/i18n-provider';
import { signOut, start } from '../lib/session';
import { AnnouncementBanner, NotificationsPage } from './notifications';

interface Call {
  path: string;
  method: string;
  body?: Record<string, unknown>;
}
const calls: Call[] = [];
const INBOX = {
  unread: 1,
  items: [
    {
      id: 'ntf_2',
      type: 'price_change',
      title: 'Price change: shop/alpha',
      body: 'input per million tokens: $3 → $6',
      readAt: null,
      createdAt: '2026-12-02T10:00:00.000Z',
    },
    {
      id: 'ntf_1',
      type: 'new_model',
      title: 'New model: shop/gamma',
      body: 'shop/gamma is now available.',
      readAt: '2026-12-01T10:00:00.000Z',
      createdAt: '2026-12-01T09:00:00.000Z',
    },
  ],
};
const event = (channels: string[] = []) => ({ enabled: true, channels });
const PREFERENCES = {
  events: {
    low_balance: event(),
    price_change: event(['email']),
    deprecation: event(),
    new_model: event(),
    budget_threshold: event(),
  },
  webhookUrl: null,
  hasWebhookSecret: false,
  telegramChatId: null,
  lowBalanceUsd: null,
  available: { email: true, webhook: true, telegram: false },
};
let announcements: unknown[] = [];

const show = (page: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>{page}</I18nProvider>
    </QueryClientProvider>,
  );

beforeEach(async () => {
  localStorage.setItem(LANG_STORAGE, 'en');
  sessionStorage.clear();
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init: RequestInit = {}) => {
      const path = new URL(input).pathname.replace(/^\/api\/v1/, '');
      const method = init.method ?? 'GET';
      const body =
        typeof init.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ path, method, ...(body ? { body } : {}) });
      let response: unknown = {};
      if (path === '/auth/me')
        response = {
          id: 'usr_1',
          email: 'dev@example.test',
          name: 'Dev',
          emailVerified: true,
          organizations: [{ id: 'org_1', name: 'Dev', role: 'OWNER' }],
        };
      else if (path === '/portal/announcements') response = announcements;
      else if (path === '/orgs/org_1/notifications') response = INBOX;
      else if (path === '/orgs/org_1/notifications/preferences')
        response = method === 'PUT' ? { ...PREFERENCES, lowBalanceUsd: '5.00000000' } : PREFERENCES;
      return Promise.resolve(new Response(JSON.stringify(response), { status: 200 }));
    }),
  );
  await start({ accessToken: 'token' });
});

afterEach(async () => {
  cleanup();
  await signOut();
  vi.unstubAllGlobals();
});

describe('notifications page', () => {
  it('lists the inbox, marks a notification read and saves the settings', async () => {
    show(<NotificationsPage />);
    const inbox = await screen.findByTestId('inbox');
    await within(inbox).findByText('Price change: shop/alpha');
    expect(within(inbox).getByText('input per million tokens: $3 → $6')).toBeTruthy();
    // Only the unread one offers "Mark read".
    expect(within(inbox).getAllByRole('button', { name: 'Mark read' })).toHaveLength(1);
    fireEvent.click(within(inbox).getByRole('button', { name: 'Mark read' }));
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/orgs/org_1/notifications/ntf_2/read')).toBe(true);
    });

    // Settings: the stored choice is shown; Telegram is unavailable on this server.
    const emailForPrice = await screen.findByLabelText('Price change of a model you used: Email');
    expect(emailForPrice).toHaveProperty('checked', true);
    expect(screen.getByLabelText('New model: Telegram')).toHaveProperty('disabled', true);
    expect(screen.getByText(/No Telegram bot is configured/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Low balance: Email'));
    fireEvent.click(screen.getByLabelText('New model: Portal inbox'));
    fireEvent.change(screen.getByLabelText(/Low balance threshold/), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Webhook URL'), {
      target: { value: 'https://hooks.example.test/d' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      events: {
        ...PREFERENCES.events,
        low_balance: event(['email']),
        new_model: { enabled: false, channels: [] },
      },
      webhookUrl: 'https://hooks.example.test/d',
      webhookSecret: null,
      telegramChatId: null,
      lowBalanceUsd: '5',
    });
  });
});

describe('announcement banner', () => {
  it('shows the operator’s active announcements and hides one that was dismissed', async () => {
    announcements = [
      {
        id: 'ann_1',
        title: 'Maintenance on Friday',
        body: 'Slower for an hour.',
        severity: 'warning',
      },
      { id: 'ann_2', title: 'Outage', body: '', severity: 'critical' },
    ];
    show(<AnnouncementBanner />);
    expect(await screen.findByText('Maintenance on Friday')).toBeTruthy();
    expect(screen.getByText('Slower for an hour.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Outage');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Maintenance on Friday' }));
    expect(screen.queryByText('Maintenance on Friday')).toBeNull();
    expect(screen.getByText('Outage')).toBeTruthy();
    // Dismissed for this browser session, also after the page is rendered again.
    cleanup();
    show(<AnnouncementBanner />);
    expect(await screen.findByText('Outage')).toBeTruthy();
    expect(screen.queryByText('Maintenance on Friday')).toBeNull();
  });

  it('renders nothing when there is no announcement', async () => {
    announcements = [];
    const { container } = show(<AnnouncementBanner />);
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/portal/announcements')).toBe(true);
    });
    expect(container.textContent).toBe('');
  });
});
