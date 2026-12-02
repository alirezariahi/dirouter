/**
 * Notifications (card 36.2): the customer's inbox, how each event should reach them (email,
 * webhook, Telegram) and the low-balance threshold; plus the operator's announcement banner that
 * every portal page shows.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../lib/api';
import { date } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { type PublicText, usePublicText } from '../lib/i18n-public';
import { orgId } from '../lib/session';
import { Button, Card, Field, Notice } from '../lib/ui';

const EVENTS = [
  'low_balance',
  'price_change',
  'deprecation',
  'new_model',
  'budget_threshold',
] as const;
const CHANNELS = ['email', 'webhook', 'telegram'] as const;
type EventType = (typeof EVENTS)[number];
type Channel = (typeof CHANNELS)[number];

interface Inbox {
  unread: number;
  items: {
    id: string;
    type: string;
    title: string;
    body: string;
    readAt: string | null;
    createdAt: string;
  }[];
}
interface Preferences {
  events: Record<EventType, { enabled: boolean; channels: Channel[] }>;
  webhookUrl: string | null;
  hasWebhookSecret: boolean;
  telegramChatId: string | null;
  lowBalanceUsd: string | null;
  available: Record<Channel, boolean>;
}
interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
}

const eventLabel = (p: PublicText, event: EventType) =>
  ({
    low_balance: p.eventLowBalance,
    price_change: p.eventPriceChange,
    deprecation: p.eventDeprecation,
    new_model: p.eventNewModel,
    budget_threshold: p.eventBudgetThreshold,
  })[event];
const channelLabel = (p: PublicText, channel: Channel) =>
  ({ email: p.channelEmail, webhook: p.channelWebhook, telegram: p.channelTelegram })[channel];

const DISMISSED = 'dirouter.portal.announcements.dismissed';
const dismissedIds = (): string[] => {
  try {
    return JSON.parse(sessionStorage.getItem(DISMISSED) ?? '[]') as string[];
  } catch {
    return [];
  }
};

/** The operator's active announcements, on every page; closing one hides it for this session. */
export function AnnouncementBanner() {
  const p = usePublicText();
  const [dismissed, setDismissed] = useState(dismissedIds);
  const active = useQuery({
    queryKey: ['announcements'],
    queryFn: () => api<Announcement[]>('/portal/announcements'),
    refetchInterval: 300_000,
  });
  const look = {
    info: 'border-sky-200 bg-sky-50 text-sky-900',
    warning: 'border-amber-200 bg-amber-50 text-amber-900',
    critical: 'border-red-200 bg-red-50 text-red-900',
  };
  const shown = (active.data ?? []).filter((a) => !dismissed.includes(a.id));
  if (shown.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="announcements">
      {shown.map((a) => (
        <div
          key={a.id}
          role={a.severity === 'critical' ? 'alert' : 'status'}
          className={`flex items-start justify-between gap-4 rounded-lg border px-4 py-3 text-sm ${look[a.severity]}`}
        >
          <div>
            <p className="font-semibold">{a.title}</p>
            {a.body && <p className="mt-0.5 whitespace-pre-wrap">{a.body}</p>}
          </div>
          <button
            type="button"
            aria-label={`${p.dismiss}: ${a.title}`}
            className="shrink-0 opacity-70 hover:opacity-100"
            onClick={() => {
              const next = [...dismissed, a.id];
              sessionStorage.setItem(DISMISSED, JSON.stringify(next));
              setDismissed(next);
            }}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

/** Loads the stored settings, then hands them to the form as its starting values. */
function Settings() {
  const { t } = useI18n();
  const org = orgId();
  const stored = useQuery({
    queryKey: ['notification-preferences', org],
    queryFn: () => api<Preferences>(`/orgs/${org}/notifications/preferences`),
  });
  if (stored.isError) return <Notice tone="error">{stored.error.message}</Notice>;
  if (!stored.data) return <p className="text-sm text-stone-500">{t.loading}</p>;
  return <SettingsForm stored={stored.data} />;
}

function SettingsForm({ stored }: { stored: Preferences }) {
  const p = usePublicText();
  const org = orgId();
  const [form, setForm] = useState({
    events: stored.events,
    webhookUrl: stored.webhookUrl ?? '',
    // The stored secret is never sent to the browser; the placeholder keeps it on save.
    webhookSecret: stored.hasWebhookSecret ? '***' : '',
    telegramChatId: stored.telegramChatId ?? '',
    lowBalanceUsd: stored.lowBalanceUsd ? String(Number(stored.lowBalanceUsd)) : '',
  });
  const save = useMutation({
    mutationFn: () =>
      api<Preferences>(`/orgs/${org}/notifications/preferences`, {
        method: 'PUT',
        body: {
          events: form.events,
          webhookUrl: form.webhookUrl.trim() || null,
          webhookSecret: form.webhookSecret || null,
          telegramChatId: form.telegramChatId.trim() || null,
          lowBalanceUsd: form.lowBalanceUsd.trim() || null,
        },
      }),
  });
  const available = stored.available;
  const toggleChannel = (event: EventType, channel: Channel) => {
    const current = form.events[event];
    const channels = current.channels.includes(channel)
      ? current.channels.filter((c) => c !== channel)
      : [...current.channels, channel];
    setForm({ ...form, events: { ...form.events, [event]: { ...current, channels } } });
  };

  return (
    <Card title={p.notifySettings}>
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-stone-500">
              <tr className="border-b border-stone-200">
                <th className="py-2 text-start font-medium">{p.notifyEvent}</th>
                <th className="py-2 text-start font-medium">{p.channelInbox}</th>
                {CHANNELS.map((channel) => (
                  <th key={channel} className="py-2 text-start font-medium">
                    {channelLabel(p, channel)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {EVENTS.map((event) => (
                <tr key={event} className="border-b border-stone-100 last:border-0">
                  <th scope="row" className="py-2.5 text-start font-normal">
                    {eventLabel(p, event)}
                  </th>
                  <td className="py-2.5">
                    <input
                      type="checkbox"
                      aria-label={`${eventLabel(p, event)}: ${p.channelInbox}`}
                      checked={form.events[event].enabled}
                      onChange={() => {
                        const current = form.events[event];
                        setForm({
                          ...form,
                          events: {
                            ...form.events,
                            [event]: { ...current, enabled: !current.enabled },
                          },
                        });
                      }}
                    />
                  </td>
                  {CHANNELS.map((channel) => (
                    <td key={channel} className="py-2.5">
                      <input
                        type="checkbox"
                        aria-label={`${eventLabel(p, event)}: ${channelLabel(p, channel)}`}
                        disabled={!form.events[event].enabled || !available[channel]}
                        checked={form.events[event].channels.includes(channel)}
                        onChange={() => {
                          toggleChannel(event, channel);
                        }}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-stone-500">
          {p.notifyEmailHint}
          {!available.email && ` ${p.notifyEmailOff}`}
          {!available.telegram && ` ${p.notifyTelegramOff}`}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label={p.webhookUrl}
            type="url"
            dir="ltr"
            placeholder="https://example.com/hooks/dirouter"
            value={form.webhookUrl}
            onChange={(event) => {
              setForm({ ...form, webhookUrl: event.target.value });
            }}
          />
          <Field
            label={p.webhookSecret}
            dir="ltr"
            autoComplete="off"
            value={form.webhookSecret}
            onChange={(event) => {
              setForm({ ...form, webhookSecret: event.target.value });
            }}
          />
          <Field
            label={p.telegramChat}
            dir="ltr"
            placeholder="-1001234567890"
            value={form.telegramChatId}
            onChange={(event) => {
              setForm({ ...form, telegramChatId: event.target.value });
            }}
          />
          <Field
            label={p.lowBalanceThreshold}
            type="number"
            min={0}
            step="any"
            dir="ltr"
            value={form.lowBalanceUsd}
            onChange={(event) => {
              setForm({ ...form, lowBalanceUsd: event.target.value });
            }}
          />
        </div>
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={save.isPending}>
            {p.save}
          </Button>
          {save.isSuccess && <span className="text-sm text-teal-800">{p.saved}</span>}
        </div>
        {save.isError && <Notice tone="error">{save.error.message}</Notice>}
      </form>
    </Card>
  );
}

export function NotificationsPage() {
  const { t, lang } = useI18n();
  const p = usePublicText();
  const org = orgId();
  const qc = useQueryClient();
  const inbox = useQuery({
    queryKey: ['notifications', org, 'list'],
    queryFn: () => api<Inbox>(`/orgs/${org}/notifications`),
    enabled: Boolean(org),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['notifications', org] });
  const read = useMutation({
    mutationFn: (id: string) =>
      api(`/orgs/${org}/notifications/${id}/read`, { method: 'POST', body: {} }),
    onSuccess: refresh,
  });
  const readAll = useMutation({
    mutationFn: () => api(`/orgs/${org}/notifications/read-all`, { method: 'POST', body: {} }),
    onSuccess: refresh,
  });
  const items = inbox.data?.items ?? [];

  return (
    <div className="space-y-6">
      <Card
        title={p.notifications}
        action={
          <Button
            variant="quiet"
            disabled={(inbox.data?.unread ?? 0) === 0 || readAll.isPending}
            onClick={() => {
              readAll.mutate();
            }}
          >
            {p.markAllRead}
          </Button>
        }
      >
        {inbox.isLoading && <p className="text-sm text-stone-500">{t.loading}</p>}
        {inbox.isError && <Notice tone="error">{inbox.error.message}</Notice>}
        {inbox.isSuccess && items.length === 0 && <Notice>{p.inboxEmpty}</Notice>}
        <ul className="divide-y divide-stone-100" data-testid="inbox">
          {items.map((n) => (
            <li key={n.id} className="flex items-start justify-between gap-4 py-3">
              <div className={n.readAt ? 'text-stone-500' : 'text-stone-900'}>
                <p className={`text-sm ${n.readAt ? '' : 'font-semibold'}`}>
                  {!n.readAt && (
                    <span
                      aria-label={p.unread}
                      className="me-2 inline-block size-2 rounded-full bg-teal-600"
                    />
                  )}
                  {n.title}
                </p>
                <p className="mt-0.5 text-sm whitespace-pre-wrap">{n.body}</p>
                <p className="mt-1 text-xs text-stone-400">{date(n.createdAt, lang)}</p>
              </div>
              {!n.readAt && (
                <Button
                  variant="quiet"
                  className="shrink-0 py-1 text-xs"
                  disabled={read.isPending}
                  onClick={() => {
                    read.mutate(n.id);
                  }}
                >
                  {p.markRead}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Settings />
    </div>
  );
}
