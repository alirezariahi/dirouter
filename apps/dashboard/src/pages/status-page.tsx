/**
 * Status & SLOs (card 36.6): availability objectives of the organization's providers with their
 * error budgets, and — on the platform organization — the incidents of the public status page and
 * the webhooks subscribed to them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PageHeader, Section, selectClass, textareaClass } from '../components/s2/common';
import { Button } from '../components/ui/button';
import { Field, FormError } from '../components/ui/field';
import { ErrorState, Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { formatDate } from '../lib/date';
import { errorMessage } from '../lib/errors';
import { useFormat } from '../lib/s2-format';
import { can, currentOrg } from '../lib/session';

const IMPACTS = ['minor', 'major', 'critical', 'maintenance'] as const;
const STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
type BudgetStatus = 'ok' | 'at_risk' | 'exhausted' | 'no_data';

interface Slo {
  id: string;
  name: string;
  providerId: string | null;
  providerName: string | null;
  targetPercent: number;
  windowDays: number;
  budget: {
    availabilityPercent: number | null;
    remainingPercent: number | null;
    allowedDowntimeMinutes: number;
    usedDowntimeMinutes: number | null;
    burnRate: number | null;
    status: BudgetStatus;
  };
}
interface Incident {
  id: string;
  title: string;
  status: (typeof STATUSES)[number];
  impact: (typeof IMPACTS)[number];
  providers: string[];
  models: string[];
  startedAt: string;
  resolvedAt: string | null;
  updates: { id: string; status: (typeof STATUSES)[number]; message: string; createdAt: string }[];
}
interface Subscription {
  id: string;
  url: string;
  enabled: boolean;
  failures: number;
}

const split = (value: string) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
const budgetTone: Record<BudgetStatus, string> = {
  ok: 'bg-good',
  at_risk: 'bg-warn',
  exhausted: 'bg-danger',
  no_data: 'bg-border',
};

function SloSection({ orgId, canWrite }: { orgId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const { n } = useFormat();
  const qc = useQueryClient();
  const [form, setForm] = useState({ name: '', providerId: '', target: '99.9', window: '30' });
  const slos = useQuery({
    queryKey: ['slos', orgId],
    queryFn: () => api<Slo[]>(`/orgs/${orgId}/slos`),
    refetchInterval: 60_000,
  });
  const providers = useQuery({
    queryKey: ['slo-providers', orgId],
    queryFn: () => api<{ id: string; name: string }[]>(`/orgs/${orgId}/providers`),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['slos', orgId] });
  const create = useMutation({
    mutationFn: () =>
      api<Slo>(`/orgs/${orgId}/slos`, {
        method: 'POST',
        body: {
          name: form.name.trim(),
          providerId: form.providerId || null,
          targetPercent: Number(form.target),
          windowDays: Number(form.window),
        },
      }),
    onSuccess: () => {
      setForm({ ...form, name: '' });
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api<undefined>(`/orgs/${orgId}/slos/${id}`, { method: 'DELETE' }),
    onSuccess: () => void refresh(),
  });

  if (slos.isError) return <ErrorState error={slos.error} onRetry={() => void slos.refetch()} />;
  if (!slos.data) return <Loading />;
  const percent = (value: number | null, digits = 2) =>
    value === null ? t('statusPage.slo.noData') : `${n(value, { maximumFractionDigits: digits })}%`;

  return (
    <Section title={t('statusPage.slo.title')} help={t('statusPage.slo.help')}>
      {slos.data.length === 0 ? (
        <p className="text-sm text-muted">{t('statusPage.slo.empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="slos">
            <thead className="text-start text-[13px] text-fg-2">
              <tr className="border-b border-border">
                <th className="py-2 text-start font-medium">{t('statusPage.slo.name')}</th>
                <th className="py-2 text-start font-medium">{t('statusPage.slo.provider')}</th>
                <th className="py-2 text-start font-medium">{t('statusPage.slo.target')}</th>
                <th className="py-2 text-start font-medium">{t('statusPage.slo.availability')}</th>
                <th className="py-2 text-start font-medium">{t('statusPage.slo.budget')}</th>
                <th className="py-2 text-start font-medium">{t('statusPage.slo.downtime')}</th>
                <th className="py-2 text-start font-medium">{t('statusPage.slo.status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {slos.data.map((slo) => {
                const left = slo.budget.remainingPercent;
                return (
                  <tr key={slo.id} data-testid={`slo-${slo.id}`} className="border-b border-border">
                    <td className="py-2.5">{slo.name}</td>
                    <td className="py-2.5 text-fg-2">
                      {slo.providerId
                        ? (slo.providerName ?? slo.providerId)
                        : t('statusPage.slo.allProviders')}
                    </td>
                    <td className="py-2.5">
                      <bdi>
                        {percent(slo.targetPercent, 3)} / {n(slo.windowDays)}d
                      </bdi>
                    </td>
                    <td className="py-2.5">
                      <bdi>{percent(slo.budget.availabilityPercent)}</bdi>
                    </td>
                    <td className="py-2.5">
                      <div className="flex items-center gap-2">
                        <div
                          className="h-2 w-24 overflow-hidden rounded-full bg-surface-2"
                          role="meter"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.max(0, Math.min(100, left ?? 0))}
                          aria-label={t('statusPage.slo.budget')}
                        >
                          <div
                            className={`h-full ${budgetTone[slo.budget.status]}`}
                            style={{ width: `${String(Math.max(0, Math.min(100, left ?? 0)))}%` }}
                          />
                        </div>
                        <bdi data-testid={`slo-budget-${slo.id}`}>{percent(left)}</bdi>
                      </div>
                    </td>
                    <td className="py-2.5 text-fg-2">
                      <bdi>
                        {t('statusPage.slo.minutes', {
                          allowed: n(slo.budget.allowedDowntimeMinutes, {
                            maximumFractionDigits: 1,
                          }),
                          used:
                            slo.budget.usedDowntimeMinutes === null
                              ? '—'
                              : n(slo.budget.usedDowntimeMinutes, { maximumFractionDigits: 1 }),
                        })}
                      </bdi>
                    </td>
                    <td className="py-2.5">
                      <span className="flex items-center gap-1.5 text-xs">
                        <span aria-hidden className={`lamp ${budgetTone[slo.budget.status]}`} />
                        {t(`statusPage.slo.state.${slo.budget.status}`)}
                      </span>
                    </td>
                    <td className="py-2.5 text-end">
                      {canWrite ? (
                        <Button
                          variant="ghost"
                          className="h-7 px-2 text-xs"
                          disabled={remove.isPending}
                          onClick={() => {
                            if (
                              window.confirm(t('statusPage.slo.confirmRemove', { name: slo.name }))
                            )
                              remove.mutate(slo.id);
                          }}
                        >
                          {t('statusPage.slo.remove')}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {canWrite ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <Field
            label={t('statusPage.slo.name')}
            name="slo-name"
            required
            maxLength={100}
            value={form.name}
            onChange={(event) => {
              setForm({ ...form, name: event.target.value });
            }}
          />
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-[13px] font-medium text-fg-2">
              {t('statusPage.slo.provider')}
            </span>
            <select
              className={selectClass}
              value={form.providerId}
              onChange={(event) => {
                setForm({ ...form, providerId: event.target.value });
              }}
            >
              <option value="">{t('statusPage.slo.allProviders')}</option>
              {(providers.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <Field
            label={t('statusPage.slo.target')}
            name="slo-target"
            type="number"
            required
            min={0.001}
            max={100}
            step="any"
            dir="ltr"
            className="w-28"
            value={form.target}
            onChange={(event) => {
              setForm({ ...form, target: event.target.value });
            }}
          />
          <Field
            label={t('statusPage.slo.window')}
            name="slo-window"
            type="number"
            required
            min={1}
            max={90}
            dir="ltr"
            className="w-24"
            value={form.window}
            onChange={(event) => {
              setForm({ ...form, window: event.target.value });
            }}
          />
          <Button type="submit" disabled={create.isPending}>
            {t('statusPage.slo.add')}
          </Button>
        </form>
      ) : null}
      <FormError
        message={
          create.isError
            ? errorMessage(create.error, t)
            : remove.isError
              ? errorMessage(remove.error, t)
              : undefined
        }
      />
    </Section>
  );
}

function IncidentRow({
  incident,
  orgId,
  canWrite,
  onChanged,
}: {
  incident: Incident;
  orgId: string;
  canWrite: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const [status, setStatus] = useState<(typeof STATUSES)[number]>(
    incident.status === 'resolved' ? 'resolved' : 'monitoring',
  );
  const [message, setMessage] = useState('');
  const base = `/orgs/${orgId}/status/incidents/${incident.id}`;
  const update = useMutation({
    mutationFn: () =>
      api<Incident>(`${base}/updates`, {
        method: 'POST',
        body: { status, message: message.trim() },
      }),
    onSuccess: () => {
      setMessage('');
      onChanged();
    },
  });
  const remove = useMutation({
    mutationFn: () => api<undefined>(base, { method: 'DELETE' }),
    onSuccess: onChanged,
  });
  const when = (value: string) =>
    formatDate(value, { calendar: settings.calendar, lang: settings.lang, time: true });
  return (
    <li className="rounded-lg border border-border p-4" data-testid={`incident-${incident.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{incident.title}</h3>
        <span className="text-xs text-fg-2">
          {t(`statusPage.incidents.impacts.${incident.impact}`)} ·{' '}
          {t(`statusPage.incidents.statuses.${incident.status}`)} ·{' '}
          {t('statusPage.incidents.started')} <bdi>{when(incident.startedAt)}</bdi>
        </span>
      </div>
      {incident.providers.length + incident.models.length > 0 ? (
        <p className="mt-1 text-xs text-muted">
          <bdi>{[...incident.providers, ...incident.models].join(', ')}</bdi>
        </p>
      ) : null}
      <ol className="mt-3 flex flex-col gap-2 border-s-2 border-border ps-3">
        {incident.updates.map((u) => (
          <li key={u.id} className="text-sm">
            <span className="text-xs text-muted">
              {t(`statusPage.incidents.statuses.${u.status}`)} · <bdi>{when(u.createdAt)}</bdi>
            </span>
            <p className="whitespace-pre-wrap">{u.message}</p>
          </li>
        ))}
      </ol>
      {canWrite ? (
        <form
          className="mt-3 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            update.mutate();
          }}
        >
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-[13px] font-medium text-fg-2">
              {t('statusPage.incidents.newStatus')}
            </span>
            <select
              className={selectClass}
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as (typeof STATUSES)[number]);
              }}
            >
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {t(`statusPage.incidents.statuses.${value}`)}
                </option>
              ))}
            </select>
          </label>
          <div className="min-w-64 flex-1">
            <Field
              label={t('statusPage.incidents.message')}
              name={`update-${incident.id}`}
              required
              maxLength={5000}
              value={message}
              onChange={(event) => {
                setMessage(event.target.value);
              }}
            />
          </div>
          <Button type="submit" variant="outline" disabled={update.isPending || !message.trim()}>
            {t('statusPage.incidents.update')}
          </Button>
          <Button
            variant="ghost"
            disabled={remove.isPending}
            onClick={() => {
              if (
                window.confirm(t('statusPage.incidents.confirmRemove', { title: incident.title }))
              )
                remove.mutate();
            }}
          >
            {t('statusPage.incidents.remove')}
          </Button>
        </form>
      ) : null}
      <FormError message={update.isError ? errorMessage(update.error, t) : undefined} />
    </li>
  );
}

function IncidentsSection({ orgId, canWrite }: { orgId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const empty = { title: '', impact: 'minor', message: '', providers: '', models: '' };
  const [form, setForm] = useState(empty);
  const incidents = useQuery({
    queryKey: ['status-incidents', orgId],
    queryFn: () => api<Incident[]>(`/orgs/${orgId}/status/incidents`),
  });
  const subscriptions = useQuery({
    queryKey: ['status-subscriptions', orgId],
    queryFn: () => api<Subscription[]>(`/orgs/${orgId}/status/subscriptions`),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['status-incidents', orgId] });
  const create = useMutation({
    mutationFn: () =>
      api<Incident>(`/orgs/${orgId}/status/incidents`, {
        method: 'POST',
        body: {
          title: form.title.trim(),
          impact: form.impact,
          message: form.message.trim(),
          providers: split(form.providers),
          models: split(form.models),
        },
      }),
    onSuccess: () => {
      setForm(empty);
      refresh();
    },
  });
  const unsubscribe = useMutation({
    mutationFn: (id: string) =>
      api<undefined>(`/orgs/${orgId}/status/subscriptions/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['status-subscriptions', orgId] }),
  });

  if (incidents.isError)
    return <ErrorState error={incidents.error} onRetry={() => void incidents.refetch()} />;
  if (!incidents.data) return <Loading />;

  return (
    <>
      <Section title={t('statusPage.incidents.title')} help={t('statusPage.incidents.help')}>
        {canWrite ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-64 flex-1">
                <Field
                  label={t('statusPage.incidents.newTitle')}
                  name="incident-title"
                  required
                  maxLength={200}
                  value={form.title}
                  onChange={(event) => {
                    setForm({ ...form, title: event.target.value });
                  }}
                />
              </div>
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="text-[13px] font-medium text-fg-2">
                  {t('statusPage.incidents.impact')}
                </span>
                <select
                  className={selectClass}
                  value={form.impact}
                  onChange={(event) => {
                    setForm({ ...form, impact: event.target.value });
                  }}
                >
                  {IMPACTS.map((value) => (
                    <option key={value} value={value}>
                      {t(`statusPage.incidents.impacts.${value}`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="text-[13px] font-medium text-fg-2">
                {t('statusPage.incidents.message')}
              </span>
              <textarea
                className={textareaClass}
                required
                maxLength={5000}
                rows={3}
                value={form.message}
                onChange={(event) => {
                  setForm({ ...form, message: event.target.value });
                }}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={t('statusPage.incidents.providers')}
                name="incident-providers"
                dir="ltr"
                value={form.providers}
                onChange={(event) => {
                  setForm({ ...form, providers: event.target.value });
                }}
              />
              <Field
                label={t('statusPage.incidents.models')}
                name="incident-models"
                dir="ltr"
                value={form.models}
                onChange={(event) => {
                  setForm({ ...form, models: event.target.value });
                }}
              />
            </div>
            <div>
              <Button type="submit" disabled={create.isPending}>
                {t('statusPage.incidents.create')}
              </Button>
            </div>
            <FormError message={create.isError ? errorMessage(create.error, t) : undefined} />
          </form>
        ) : null}
        {incidents.data.length === 0 ? (
          <p className="text-sm text-muted">{t('statusPage.incidents.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {incidents.data.map((incident) => (
              <IncidentRow
                key={incident.id}
                incident={incident}
                orgId={orgId}
                canWrite={canWrite}
                onChanged={refresh}
              />
            ))}
          </ul>
        )}
      </Section>

      <Section
        title={t('statusPage.subscriptions.title')}
        help={t('statusPage.subscriptions.help')}
      >
        {(subscriptions.data ?? []).length === 0 ? (
          <p className="text-sm text-muted">{t('statusPage.subscriptions.empty')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border text-sm">
            {(subscriptions.data ?? []).map((sub) => (
              <li key={sub.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <bdi className="font-mono text-xs">{sub.url}</bdi>
                <span className="flex items-center gap-3 text-xs text-fg-2">
                  {t(
                    sub.enabled
                      ? 'statusPage.subscriptions.enabled'
                      : 'statusPage.subscriptions.disabled',
                  )}{' '}
                  · {t('statusPage.subscriptions.failures')}: {sub.failures}
                  {canWrite ? (
                    <Button
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={unsubscribe.isPending}
                      onClick={() => {
                        unsubscribe.mutate(sub.id);
                      }}
                    >
                      {t('statusPage.subscriptions.remove')}
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

const SEVERITIES = ['info', 'warning', 'critical'] as const;
interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: (typeof SEVERITIES)[number];
  startsAt: string;
  endsAt: string | null;
}

/** The portal's banner (card 36.2): written here, shown to every customer. */
function AnnouncementsSection({ orgId, canWrite }: { orgId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const qc = useQueryClient();
  const empty = { title: '', body: '', severity: 'info', endsAt: '' };
  const [form, setForm] = useState(empty);
  const base = `/orgs/${orgId}/announcements`;
  const list = useQuery({
    queryKey: ['announcements', orgId],
    queryFn: () => api<Announcement[]>(base),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['announcements', orgId] });
  const create = useMutation({
    mutationFn: () =>
      api<Announcement>(base, {
        method: 'POST',
        body: {
          title: form.title.trim(),
          body: form.body.trim(),
          severity: form.severity,
          ...(form.endsAt ? { endsAt: new Date(form.endsAt).toISOString() } : {}),
        },
      }),
    onSuccess: () => {
      setForm(empty);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api<undefined>(`${base}/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const when = (value: string) =>
    formatDate(value, { calendar: settings.calendar, lang: settings.lang, time: true });

  return (
    <Section title={t('statusPage.announcements.title')} help={t('statusPage.announcements.help')}>
      {canWrite ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-1">
              <Field
                label={t('statusPage.announcements.newTitle')}
                name="announcement-title"
                required
                maxLength={200}
                value={form.title}
                onChange={(event) => {
                  setForm({ ...form, title: event.target.value });
                }}
              />
            </div>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="text-[13px] font-medium text-fg-2">
                {t('statusPage.announcements.severity')}
              </span>
              <select
                className={selectClass}
                value={form.severity}
                onChange={(event) => {
                  setForm({ ...form, severity: event.target.value });
                }}
              >
                {SEVERITIES.map((value) => (
                  <option key={value} value={value}>
                    {t(`statusPage.announcements.severities.${value}`)}
                  </option>
                ))}
              </select>
            </label>
            <Field
              label={t('statusPage.announcements.endsAt')}
              name="announcement-ends"
              type="datetime-local"
              dir="ltr"
              value={form.endsAt}
              onChange={(event) => {
                setForm({ ...form, endsAt: event.target.value });
              }}
            />
          </div>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-[13px] font-medium text-fg-2">
              {t('statusPage.announcements.body')}
            </span>
            <textarea
              className={textareaClass}
              maxLength={2000}
              rows={2}
              value={form.body}
              onChange={(event) => {
                setForm({ ...form, body: event.target.value });
              }}
            />
          </label>
          <div>
            <Button type="submit" disabled={create.isPending}>
              {t('statusPage.announcements.create')}
            </Button>
          </div>
          <FormError message={create.isError ? errorMessage(create.error, t) : undefined} />
        </form>
      ) : null}
      {(list.data ?? []).length === 0 ? (
        <p className="text-sm text-muted">{t('statusPage.announcements.empty')}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border text-sm" data-testid="announcements">
          {(list.data ?? []).map((a) => (
            <li key={a.id} className="flex flex-wrap items-start justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <p className="font-medium">{a.title}</p>
                {a.body ? <p className="whitespace-pre-wrap text-fg-2">{a.body}</p> : null}
                <p className="mt-1 text-xs text-muted">
                  {t(`statusPage.announcements.severities.${a.severity}`)} ·{' '}
                  <bdi>{when(a.startsAt)}</bdi> {t('statusPage.announcements.until')}{' '}
                  <bdi>{a.endsAt ? when(a.endsAt) : t('statusPage.announcements.noEnd')}</bdi>
                </p>
              </div>
              {canWrite ? (
                <Button
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={remove.isPending}
                  onClick={() => {
                    remove.mutate(a.id);
                  }}
                >
                  {t('statusPage.announcements.remove')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export default function StatusPage() {
  const { t } = useTranslation();
  const org = currentOrg();
  if (!org) return <Loading />;
  const canWrite = can(org, 'alerts:write');
  return (
    <section className="enter flex flex-col gap-6">
      <PageHeader title={t('statusPage.title')} subtitle={t('statusPage.subtitle')} />
      <SloSection orgId={org.id} canWrite={canWrite} />
      {org.isPlatform ? <IncidentsSection orgId={org.id} canWrite={canWrite} /> : null}
      {org.isPlatform ? <AnnouncementsSection orgId={org.id} canWrite={canWrite} /> : null}
    </section>
  );
}
