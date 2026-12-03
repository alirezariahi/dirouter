/**
 * Response cache (card 43.1): hit rate and savings over the chosen range (exact and semantic
 * caches, from the request log), the organization's TTL cap, and purges by project, model or
 * namespace that reach every gateway replica.
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PageHeader, RangeTabs, Section, Stat, selectClass } from '../components/s2/common';
import { Button } from '../components/ui/button';
import { FormError } from '../components/ui/field';
import { ErrorState, Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import type { SubmitEvent } from '../lib/form';
import { rangeBounds, useRange } from '../lib/range';
import { listOf, useFormat } from '../lib/s2-format';
import { can, currentOrg } from '../lib/session';

interface CacheStats {
  requests: number;
  hits: number;
  hitRate: number;
  kinds: { kind: string; hits: number; hitRate: number; savedUsd: string }[];
}
interface CacheSettings {
  maxTtlSeconds: number | null;
}
interface PurgeResult {
  deletedEntries: number;
}
type PurgeBy = 'project' | 'model' | 'namespace' | 'all';

const NAMESPACE = /^[A-Za-z0-9._-]{1,64}$/;

export default function CachePage() {
  const { t } = useTranslation();
  const { n, usd, percent } = useFormat();
  const org = currentOrg();
  const orgId = org?.id ?? '';
  const base = `/orgs/${orgId}`;
  const canManage = can(org, 'config:write');
  const range = useRange();
  const bounds = rangeBounds(range);
  const qc = useQueryClient();

  const stats = useQuery({
    queryKey: ['cache-page', orgId, 'stats', bounds.from, bounds.to],
    queryFn: () =>
      api<CacheStats>(`${base}/stats/cache`, { query: { from: bounds.from, to: bounds.to } }),
    enabled: Boolean(org),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const settings = useQuery({
    queryKey: ['cache-page', orgId, 'settings'],
    queryFn: () => api<CacheSettings>(`${base}/cache/settings`),
    enabled: Boolean(org),
  });
  const projects = useQuery({
    queryKey: ['cache-page', orgId, 'projects'],
    queryFn: () => api<unknown>(`${base}/projects`),
    enabled: Boolean(org) && canManage,
  });
  const models = useQuery({
    queryKey: ['cache-page', orgId, 'models'],
    queryFn: () => api<unknown>(`${base}/models`),
    enabled: Boolean(org) && canManage,
  });

  const [ttl, setTtl] = useState<string>();
  const [ttlNotice, setTtlNotice] = useState<string>();
  const saveTtl = useMutation({
    mutationFn: (maxTtlSeconds: number | null) =>
      api<CacheSettings>(`${base}/cache/settings`, { method: 'PUT', body: { maxTtlSeconds } }),
    onSuccess: () => {
      setTtl(undefined);
      setTtlNotice(t('cachePage.ttl.saved'));
      void qc.invalidateQueries({ queryKey: ['cache-page', orgId, 'settings'] });
    },
  });

  const [by, setBy] = useState<PurgeBy>('project');
  const [target, setTarget] = useState('');
  const [purgeNotice, setPurgeNotice] = useState<string>();
  const purge = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<PurgeResult>(`${base}/cache/purge`, { method: 'POST', body }),
    onSuccess: (result) => {
      setPurgeNotice(t('cachePage.purge.done', { n: n(result.deletedEntries) }));
      setTarget('');
    },
  });

  if (stats.isError) return <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />;
  if (!stats.data) return <Loading />;
  const data = stats.data;
  const saved = data.kinds.reduce((sum, kind) => sum + Number(kind.savedUsd), 0);
  const cap = settings.data?.maxTtlSeconds ?? null;
  const ttlValue = ttl ?? (cap === null ? '' : String(cap));
  const ttlValid = ttlValue === '' || (/^\d+$/.test(ttlValue) && Number(ttlValue) >= 1);
  const purgeReady =
    by === 'all' || (by === 'namespace' ? NAMESPACE.test(target) : target.length > 0);

  const submitTtl = (event: SubmitEvent) => {
    event.preventDefault();
    setTtlNotice(undefined);
    if (!ttlValid) return;
    saveTtl.mutate(ttlValue === '' ? null : Number(ttlValue));
  };
  const submitPurge = (event: SubmitEvent) => {
    event.preventDefault();
    setPurgeNotice(undefined);
    if (!purgeReady || !window.confirm(t('cachePage.purge.confirm'))) return;
    purge.mutate(
      by === 'all'
        ? { all: true }
        : by === 'project'
          ? { projectId: target }
          : by === 'model'
            ? { model: target }
            : { namespace: target },
    );
  };

  return (
    <section className="enter flex flex-col gap-6">
      <PageHeader title={t('cachePage.title')} subtitle={t('cachePage.subtitle')}>
        <RangeTabs />
      </PageHeader>

      <div className="grid gap-4 md:grid-cols-3">
        <Stat
          size="lg"
          label={t('cachePage.stats.hitRate')}
          value={percent(data.hitRate)}
          hint={t('cachePage.stats.hits', { n: n(data.hits) })}
          testId="cache-hit-rate"
        />
        <Stat size="lg" label={t('cachePage.stats.requests')} value={n(data.requests)} />
        <Stat
          size="lg"
          label={t('cachePage.stats.saved')}
          value={usd(saved)}
          hint={t('cachePage.stats.savedHint')}
          testId="cache-saved"
        />
      </div>

      <Section title={t('cachePage.kinds.title')}>
        {data.kinds.length === 0 ? (
          <p className="text-sm text-muted">{t('cachePage.kinds.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm" data-testid="cache-kinds">
            {data.kinds.map((kind) => (
              <li key={kind.kind}>
                <strong>
                  {kind.kind === 'semantic'
                    ? t('cachePage.kinds.semantic')
                    : t('cachePage.kinds.exact')}
                </strong>
                {': '}
                {t('cachePage.kinds.row', {
                  hits: n(kind.hits),
                  rate: percent(kind.hitRate),
                  saved: usd(kind.savedUsd),
                })}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title={t('cachePage.ttl.title')} help={t('cachePage.ttl.help')}>
        <p className="text-sm" data-testid="cache-ttl-current">
          {t('cachePage.ttl.current', {
            value:
              cap === null ? t('cachePage.ttl.none') : t('cachePage.ttl.seconds', { n: n(cap) }),
          })}
        </p>
        {canManage ? (
          <form
            aria-label={t('cachePage.ttl.title')}
            className="flex flex-wrap items-end gap-3"
            onSubmit={submitTtl}
          >
            <label className="flex flex-col gap-1 text-sm">
              <span>{t('cachePage.ttl.label')}</span>
              <input
                className={selectClass}
                dir="ltr"
                inputMode="numeric"
                placeholder={t('cachePage.ttl.placeholder')}
                value={ttlValue}
                aria-invalid={ttlValid ? undefined : true}
                onChange={(event) => {
                  setTtl(event.target.value.trim());
                }}
              />
            </label>
            <Button type="submit" disabled={!ttlValid || saveTtl.isPending}>
              {t('cachePage.ttl.save')}
            </Button>
          </form>
        ) : null}
        <FormError message={saveTtl.error ? errorMessage(saveTtl.error, t) : undefined} />
        {ttlNotice ? (
          <p role="status" className="text-sm text-good">
            {ttlNotice}
          </p>
        ) : null}
      </Section>

      {canManage ? (
        <Section title={t('cachePage.purge.title')} help={t('cachePage.purge.help')}>
          <form
            aria-label={t('cachePage.purge.title')}
            className="flex flex-wrap items-end gap-3"
            onSubmit={submitPurge}
          >
            <label className="flex flex-col gap-1 text-sm">
              <span>{t('cachePage.purge.by')}</span>
              <select
                className={selectClass}
                value={by}
                onChange={(event) => {
                  setBy(event.target.value as PurgeBy);
                  setTarget('');
                }}
              >
                <option value="project">{t('cachePage.purge.project')}</option>
                <option value="model">{t('cachePage.purge.model')}</option>
                <option value="namespace">{t('cachePage.purge.namespace')}</option>
                <option value="all">{t('cachePage.purge.all')}</option>
              </select>
            </label>
            {by === 'project' || by === 'model' ? (
              <label className="flex flex-col gap-1 text-sm">
                <span>
                  {t(by === 'project' ? 'cachePage.purge.project' : 'cachePage.purge.model')}
                </span>
                <select
                  className={selectClass}
                  value={target}
                  onChange={(event) => {
                    setTarget(event.target.value);
                  }}
                >
                  <option value="">{t('cachePage.purge.pick')}</option>
                  {by === 'project'
                    ? listOf<{ id: string; name: string }>(projects.data).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))
                    : listOf<{ id: string; slug: string }>(models.data).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.slug}
                        </option>
                      ))}
                </select>
              </label>
            ) : by === 'namespace' ? (
              <label className="flex flex-col gap-1 text-sm">
                <span>{t('cachePage.purge.namespace')}</span>
                <input
                  className={selectClass}
                  dir="ltr"
                  placeholder={t('cachePage.purge.namespacePlaceholder')}
                  value={target}
                  onChange={(event) => {
                    setTarget(event.target.value.trim());
                  }}
                />
              </label>
            ) : null}
            <Button type="submit" variant="outline" disabled={!purgeReady || purge.isPending}>
              {t('cachePage.purge.submit')}
            </Button>
          </form>
          <FormError message={purge.error ? errorMessage(purge.error, t) : undefined} />
          {purgeNotice ? (
            <p role="status" className="text-sm text-good">
              {purgeNotice}
            </p>
          ) : null}
        </Section>
      ) : null}

      <Section title={t('cachePage.headers.title')}>
        <p className="text-sm text-fg-2" dir="auto">
          {t('cachePage.headers.body')}
        </p>
      </Section>
    </section>
  );
}
