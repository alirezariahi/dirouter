/**
 * Model comparison (card 36.1): the models named in `?models=a,b,c` side by side — price, context,
 * capabilities, provider and live statistics — with one cost calculator for the same workload.
 */
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { api } from '../lib/api';
import type { DisplayCurrency } from '../lib/cost';
import { count } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { usePublicText } from '../lib/i18n-public';
import { Link } from '../lib/link';
import { modelPath } from '../lib/model-path';
import { query } from '../lib/router';
import { usePageMeta } from '../lib/seo';
import { Card, Mono, Notice } from '../lib/ui';
import { CostCalculator, Millis, Money, type PublicModel, Speed, Uptime } from './models-shared';

export function ComparePage({
  displayCurrency,
}: {
  displayCurrency?: DisplayCurrency | undefined;
}) {
  const { t, lang } = useI18n();
  const p = usePublicText();
  const slugs = (query('models') ?? '')
    .split(',')
    .map((slug) => slug.trim())
    .filter(Boolean);
  usePageMeta({ title: `${p.compareTitle} — ${t.brand}`, path: '/compare' });
  const compared = useQuery({
    queryKey: ['public-compare', slugs.join(',')],
    queryFn: () =>
      api<{ models: PublicModel[] }>(
        `/portal/models/compare?slugs=${encodeURIComponent(slugs.join(','))}`,
      ),
    enabled: slugs.length > 0,
  });
  const models = compared.data?.models ?? [];
  const rows: [string, (m: PublicModel) => ReactNode][] = [
    [p.provider, (m) => m.provider.name],
    [
      t.input,
      (m) =>
        'perRequestUsd' in m.price ? (
          '—'
        ) : (
          <Money value={m.price.inputPerMTok} displayCurrency={displayCurrency} />
        ),
    ],
    [
      t.output,
      (m) =>
        'perRequestUsd' in m.price ? (
          '—'
        ) : (
          <Money value={m.price.outputPerMTok} displayCurrency={displayCurrency} />
        ),
    ],
    [
      t.perRequest,
      (m) =>
        'perRequestUsd' in m.price ? (
          <Money value={m.price.perRequestUsd} displayCurrency={displayCurrency} />
        ) : (
          '—'
        ),
    ],
    [t.context, (m) => (m.contextWindow ? count(m.contextWindow, lang) : '—')],
    [p.maxOutput, (m) => (m.maxOutputTokens ? count(m.maxOutputTokens, lang) : '—')],
    [p.capabilities, (m) => m.capabilities.join(', ') || '—'],
    [p.uptime, (m) => <Uptime percent={m.stats.uptimePercent} />],
    [p.latency, (m) => <Millis value={m.stats.latencyMs} />],
    [p.latencyP95, (m) => <Millis value={m.stats.latencyP95Ms} />],
    [p.speed, (m) => <Speed value={m.stats.tokensPerSecond} />],
    [p.ttft, (m) => <Millis value={m.stats.ttftMs} />],
  ];

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <Link href="/models" className="text-sm text-teal-700 hover:underline">
          {p.backToModels}
        </Link>
        <h1 className="text-2xl font-bold text-stone-900">{p.compareTitle}</h1>
      </header>
      {compared.isLoading && <p className="text-sm text-stone-500">{t.loading}</p>}
      {compared.isError && <Notice tone="error">{compared.error.message}</Notice>}
      {!compared.isLoading && models.length === 0 && <Notice>{p.compareEmpty}</Notice>}
      {models.length > 0 && (
        <>
          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-stone-200">
                    <th className="py-2 text-start font-medium text-stone-500">{t.model}</th>
                    {models.map((m) => (
                      <th key={m.slug} scope="col" className="py-2 text-start font-medium">
                        <Link href={modelPath(m.slug)} className="text-teal-800 hover:underline">
                          <Mono>{m.slug}</Mono>
                        </Link>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(([label, cell]) => (
                    <tr key={label} className="border-b border-stone-100 align-top last:border-0">
                      <th scope="row" className="py-2.5 pe-4 text-start font-normal text-stone-500">
                        {label}
                      </th>
                      {models.map((m) => (
                        <td key={m.slug} className="py-2.5 pe-4">
                          {cell(m)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <CostCalculator models={models} displayCurrency={displayCurrency} />
        </>
      )}
    </div>
  );
}
