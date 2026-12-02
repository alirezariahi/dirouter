/**
 * Public status page (card 36.6): current state, 30-day uptime and latency of every provider and
 * model, the operator's incidents with their timeline, and how to subscribe (RSS, webhook). Opens
 * without a session and refreshes itself every 30 seconds.
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { API_URL } from '../config';
import { api } from '../lib/api';
import { date, day } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { type PublicText, usePublicText } from '../lib/i18n-public';
import { uptimeTone } from '../lib/model-path';
import { usePageMeta } from '../lib/seo';
import { Button, Card, Field, Mono, Notice } from '../lib/ui';
import { Millis, Uptime } from './models-shared';

type ComponentState = 'operational' | 'degraded' | 'outage' | 'unknown';

interface Incident {
  id: string;
  title: string;
  status: 'investigating' | 'identified' | 'monitoring' | 'resolved';
  impact: 'minor' | 'major' | 'critical' | 'maintenance';
  providers: string[];
  models: string[];
  startedAt: string;
  resolvedAt: string | null;
  updates: { id: string; status: Incident['status']; message: string; createdAt: string }[];
}

interface Status {
  generatedAt: string;
  windowDays: number;
  state: 'operational' | 'degraded' | 'outage' | 'maintenance';
  providers: {
    slug: string;
    name: string;
    state: ComponentState;
    since: string | null;
    uptimePercent: number | null;
    latencyMs: number | null;
    daily: { day: string; samples: number; uptimePercent: number | null }[];
  }[];
  models: {
    slug: string;
    name: string;
    provider: string;
    state: ComponentState;
    uptimePercent: number | null;
    latencyMs: number | null;
  }[];
  incidents: { active: Incident[]; recent: Incident[] };
}

const overallLook = {
  operational: 'border-teal-200 bg-teal-50 text-teal-900',
  degraded: 'border-amber-200 bg-amber-50 text-amber-900',
  outage: 'border-red-200 bg-red-50 text-red-900',
  maintenance: 'border-sky-200 bg-sky-50 text-sky-900',
};
const lamp = {
  operational: 'bg-teal-600',
  degraded: 'bg-amber-500',
  outage: 'bg-red-600',
  unknown: 'bg-stone-300',
};

function StateBadge({ state }: { state: ComponentState }) {
  const p = usePublicText();
  const label = {
    operational: p.componentOperational,
    degraded: p.componentDegraded,
    outage: p.componentOutage,
    unknown: p.componentUnknown,
  }[state];
  return (
    <span className="inline-flex items-center gap-1.5 text-sm" data-state={state}>
      <span aria-hidden className={`inline-block size-2.5 rounded-full ${lamp[state]}`} />
      {label}
    </span>
  );
}

const incidentStatusLabel = (p: PublicText, status: Incident['status']) =>
  ({
    investigating: p.incidentInvestigating,
    identified: p.incidentIdentified,
    monitoring: p.incidentMonitoring,
    resolved: p.incidentResolved,
  })[status];

function IncidentCard({ incident }: { incident: Incident }) {
  const p = usePublicText();
  const { lang } = useI18n();
  const impact = {
    minor: p.impactMinor,
    major: p.impactMajor,
    critical: p.impactCritical,
    maintenance: p.impactMaintenance,
  }[incident.impact];
  const affected = [...incident.providers, ...incident.models];
  return (
    <li className="rounded-md border border-stone-200 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-stone-900">{incident.title}</h3>
        <span className="rounded-full border border-stone-300 px-2.5 py-0.5 text-xs text-stone-700">
          {impact} · {incidentStatusLabel(p, incident.status)}
        </span>
      </div>
      {affected.length > 0 && (
        <p className="mt-1 text-xs text-stone-500">
          {p.affected}: <Mono>{affected.join(', ')}</Mono>
        </p>
      )}
      <ol className="mt-3 space-y-2 border-s-2 border-stone-200 ps-3">
        {incident.updates.map((update) => (
          <li key={update.id} className="text-sm">
            <p className="text-xs text-stone-500">
              {incidentStatusLabel(p, update.status)} · {date(update.createdAt, lang)}
            </p>
            <p className="whitespace-pre-wrap text-stone-800">{update.message}</p>
          </li>
        ))}
      </ol>
    </li>
  );
}

function Subscribe() {
  const p = usePublicText();
  const { t } = useI18n();
  const [url, setUrl] = useState('');
  const subscribe = useMutation({
    mutationFn: () =>
      api<{ secret: string; unsubscribeToken: string }>('/portal/status/subscriptions', {
        method: 'POST',
        body: { url: url.trim() },
      }),
  });
  return (
    <Card title={p.subscribeTitle}>
      <p className="text-sm">
        <a
          href={`${API_URL}/portal/status/rss`}
          className="font-medium text-teal-700 hover:underline"
          target="_blank"
          rel="noreferrer"
        >
          {p.rssFeed}
        </a>
      </p>
      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          subscribe.mutate();
        }}
      >
        <div className="min-w-64 flex-1">
          <Field
            label={p.webhookUrl}
            type="url"
            dir="ltr"
            required
            placeholder="https://example.com/hooks/status"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
            }}
          />
        </div>
        <Button type="submit" disabled={subscribe.isPending || !url.trim()}>
          {p.subscribeAction}
        </Button>
      </form>
      {subscribe.isError && (
        <div className="mt-3">
          <Notice tone="error">{subscribe.error.message || t.error}</Notice>
        </div>
      )}
      {subscribe.data && (
        <div className="mt-3 space-y-1 rounded-md border border-teal-200 bg-teal-50 p-3 text-sm text-teal-900">
          <p>{p.subscribedOnce}</p>
          <p>
            {p.signingSecret}: <Mono>{subscribe.data.secret}</Mono>
          </p>
          <p>
            {p.unsubscribeToken}: <Mono>{subscribe.data.unsubscribeToken}</Mono>
          </p>
        </div>
      )}
    </Card>
  );
}

export function StatusPage() {
  const { t, lang } = useI18n();
  const p = usePublicText();
  usePageMeta({
    title: `${p.statusTitle} — ${t.brand}`,
    description: p.statusIntro,
    path: '/status',
  });
  const query = useQuery({
    queryKey: ['public-status'],
    queryFn: () => api<Status>('/portal/status'),
    refetchInterval: 30_000,
  });
  const s = query.data;
  const overall = {
    operational: p.stateOperational,
    degraded: p.stateDegraded,
    outage: p.stateOutage,
    maintenance: p.stateMaintenance,
  };

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold text-stone-900">{p.statusTitle}</h1>
        <p className="text-sm text-stone-600">{p.statusIntro}</p>
      </header>
      {query.isLoading && <p className="text-sm text-stone-500">{t.loading}</p>}
      {query.isError && <Notice tone="error">{query.error.message}</Notice>}
      {s && (
        <>
          <p
            role="status"
            data-testid="overall-state"
            data-state={s.state}
            className={`rounded-lg border px-4 py-3 text-lg font-semibold ${overallLook[s.state]}`}
          >
            {overall[s.state]}
            <span className="ms-3 text-xs font-normal opacity-70">
              {p.updatedAt}: {date(s.generatedAt, lang)}
            </span>
          </p>

          {s.incidents.active.length > 0 && (
            <Card title={p.activeIncidents}>
              <ul className="space-y-3">
                {s.incidents.active.map((incident) => (
                  <IncidentCard key={incident.id} incident={incident} />
                ))}
              </ul>
            </Card>
          )}

          <Card title={p.providers}>
            {s.providers.length === 0 && <Notice>{p.noComponents}</Notice>}
            <ul className="divide-y divide-stone-100">
              {s.providers.map((provider) => (
                <li key={provider.slug} className="py-3" data-testid={`provider-${provider.slug}`}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="font-medium text-stone-900">{provider.name}</span>
                    <span className="flex flex-wrap items-center gap-4 text-sm">
                      <StateBadge state={provider.state} />
                      {provider.since !== null && (
                        <span className="text-xs text-stone-500">
                          {p.since} {date(provider.since, lang)}
                        </span>
                      )}
                      <Uptime percent={provider.uptimePercent} />
                      <Millis value={provider.latencyMs} />
                    </span>
                  </div>
                  {provider.daily.length > 0 && (
                    <ol dir="ltr" className="mt-2 flex h-6 items-stretch gap-0.5">
                      {provider.daily.map((d) => (
                        <li
                          key={d.day}
                          className={`flex-1 rounded-sm ${uptimeTone(d.uptimePercent)}`}
                          title={`${day(d.day, lang)}: ${
                            d.uptimePercent === null ? p.noData : `${d.uptimePercent.toFixed(2)}%`
                          }`}
                        />
                      ))}
                    </ol>
                  )}
                </li>
              ))}
            </ul>
          </Card>

          {s.models.length > 0 && (
            <Card title={p.models}>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-stone-500">
                    <tr className="border-b border-stone-200">
                      <th className="py-2 text-start font-medium">{t.model}</th>
                      <th className="py-2 text-start font-medium">{p.provider}</th>
                      <th className="py-2 text-start font-medium">{t.status}</th>
                      <th className="py-2 text-start font-medium">{p.uptime}</th>
                      <th className="py-2 text-start font-medium">{p.latency}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.models.map((m) => (
                      <tr key={m.slug} className="border-b border-stone-100 last:border-0">
                        <td className="py-2">
                          <Mono>{m.slug}</Mono>
                        </td>
                        <td className="py-2 text-stone-600">
                          {s.providers.find((x) => x.slug === m.provider)?.name ?? m.provider}
                        </td>
                        <td className="py-2">
                          <StateBadge state={m.state} />
                        </td>
                        <td className="py-2">
                          <Uptime percent={m.uptimePercent} />
                        </td>
                        <td className="py-2">
                          <Millis value={m.latencyMs} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          <Card title={p.pastIncidents}>
            {s.incidents.recent.length === 0 ? (
              <p className="text-sm text-stone-500">{p.noIncidents}</p>
            ) : (
              <ul className="space-y-3">
                {s.incidents.recent.map((incident) => (
                  <IncidentCard key={incident.id} incident={incident} />
                ))}
              </ul>
            )}
          </Card>

          <Subscribe />
        </>
      )}
    </div>
  );
}
