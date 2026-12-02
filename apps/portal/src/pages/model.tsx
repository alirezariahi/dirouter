/**
 * Public page of one model (card 36.1): price, context window, capabilities, provider, the live
 * statistics of the last 30 days with a bar per day, and the cost calculator. Opens without a
 * session and describes itself to search engines (title, description, canonical, schema.org).
 */
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { api, ApiError } from '../lib/api';
import type { DisplayCurrency } from '../lib/cost';
import { count, date, day, usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { usePublicText } from '../lib/i18n-public';
import { Link } from '../lib/link';
import { modelPath, uptimeTone } from '../lib/model-path';
import { usePageMeta } from '../lib/seo';
import { Card, Mono, Notice } from '../lib/ui';
import { CostCalculator, Millis, Money, type PublicModel, Speed, Uptime } from './models-shared';

interface ModelDetail extends PublicModel {
  daily: { day: string; samples: number; uptimePercent: number | null; latencyMs: number | null }[];
}

function Tile({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-md border border-stone-200 p-3">
      <p className="text-xs text-stone-500">{label}</p>
      <p className="mt-1 text-base font-semibold text-stone-900">{children}</p>
    </div>
  );
}

export function ModelPage({
  slug,
  signedIn,
  displayCurrency,
}: {
  slug: string;
  signedIn: boolean;
  displayCurrency?: DisplayCurrency | undefined;
}) {
  const { t, lang } = useI18n();
  const p = usePublicText();
  const query = useQuery({
    queryKey: ['public-model', slug],
    queryFn: () => api<ModelDetail>(`/portal/models/detail?slug=${encodeURIComponent(slug)}`),
    retry: (failures, error) =>
      !(error instanceof ApiError && error.status === 404) && failures < 2,
  });
  const m = query.data;
  const priceText = !m
    ? ''
    : 'perRequestUsd' in m.price
      ? `${usd(m.price.perRequestUsd)} ${t.perRequest}`
      : `${usd(m.price.inputPerMTok)} / ${usd(m.price.outputPerMTok)}`;
  usePageMeta({
    title: `${m?.name ?? slug} — ${t.brand}`,
    description: m
      ? `${m.slug} (${m.provider.name}): ${priceText}. ${p.uptime}: ${
          m.stats.uptimePercent === null ? p.noData : `${m.stats.uptimePercent.toFixed(2)}%`
        }.`
      : undefined,
    path: modelPath(slug),
    jsonLd: m
      ? {
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: m.name,
          sku: m.slug,
          category: 'AI model',
          brand: { '@type': 'Brand', name: m.provider.name },
          ...('perRequestUsd' in m.price
            ? {
                offers: {
                  '@type': 'Offer',
                  priceCurrency: 'USD',
                  price: m.price.perRequestUsd,
                  description: 'per request',
                },
              }
            : {
                offers: [
                  {
                    '@type': 'Offer',
                    priceCurrency: 'USD',
                    price: m.price.inputPerMTok,
                    description: 'per million input tokens',
                  },
                  {
                    '@type': 'Offer',
                    priceCurrency: 'USD',
                    price: m.price.outputPerMTok,
                    description: 'per million output tokens',
                  },
                ],
              }),
        }
      : undefined,
  });

  if (query.isLoading) return <p className="text-sm text-stone-500">{t.loading}</p>;
  if (!m)
    return (
      <div className="space-y-4">
        <Notice tone="error">
          {query.error instanceof ApiError && query.error.status === 404
            ? p.modelNotFound
            : (query.error?.message ?? t.error)}
        </Notice>
        <Link href="/models" className="text-sm text-teal-700 hover:underline">
          {p.backToModels}
        </Link>
      </div>
    );

  return (
    <article className="space-y-6">
      <header className="space-y-2">
        <Link href="/models" className="text-sm text-teal-700 hover:underline">
          {p.backToModels}
        </Link>
        <h1 className="text-2xl font-bold text-stone-900">{m.name}</h1>
        <p className="text-sm text-stone-600">
          <Mono>{m.slug}</Mono> · {p.provider}: {m.provider.name}
        </p>
        <div className="flex flex-wrap gap-2">
          {m.capabilities.map((name) => (
            <span
              key={name}
              className="rounded-full border border-stone-300 px-2.5 py-0.5 text-xs text-stone-700"
            >
              {name}
            </span>
          ))}
        </div>
        <Link
          href={signedIn ? '/app/keys' : '/signup'}
          className="inline-block rounded-md bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800"
        >
          {p.useModel}
        </Link>
      </header>

      <Card title={t.amount}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {'perRequestUsd' in m.price ? (
            <Tile label={t.perRequest}>
              <Money value={m.price.perRequestUsd} displayCurrency={displayCurrency} />
            </Tile>
          ) : (
            <>
              <Tile label={t.input}>
                <Money value={m.price.inputPerMTok} displayCurrency={displayCurrency} />
              </Tile>
              <Tile label={t.output}>
                <Money value={m.price.outputPerMTok} displayCurrency={displayCurrency} />
              </Tile>
              {m.price.cacheReadPerMTok !== undefined && (
                <Tile label={p.cacheRead}>
                  <Money value={m.price.cacheReadPerMTok} displayCurrency={displayCurrency} />
                </Tile>
              )}
            </>
          )}
          <Tile label={t.context}>
            {m.contextWindow ? `${count(m.contextWindow, lang)} ${p.tokens}` : '—'}
          </Tile>
          {m.maxOutputTokens !== null && (
            <Tile label={p.maxOutput}>
              {count(m.maxOutputTokens, lang)} {p.tokens}
            </Tile>
          )}
          {m.deprecationDate !== null && (
            <Tile label={p.deprecated}>{day(m.deprecationDate, lang)}</Tile>
          )}
        </div>
      </Card>

      <Card title={p.liveStats}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Tile label={p.uptime}>
            <Uptime percent={m.stats.uptimePercent} />
          </Tile>
          <Tile label={p.latency}>
            <Millis value={m.stats.latencyMs} />
          </Tile>
          <Tile label={p.latencyP95}>
            <Millis value={m.stats.latencyP95Ms} />
          </Tile>
          <Tile label={p.speed}>
            <Speed value={m.stats.tokensPerSecond} />
          </Tile>
          <Tile label={p.ttft}>
            <Millis value={m.stats.ttftMs} />
          </Tile>
        </div>
        {m.daily.length > 0 && (
          <figure className="mt-5">
            <figcaption className="mb-2 text-xs text-stone-500">{p.dailyUptime}</figcaption>
            <ol dir="ltr" className="flex h-10 items-stretch gap-0.5" data-testid="daily-uptime">
              {m.daily.map((d) => (
                <li
                  key={d.day}
                  className={`flex-1 rounded-sm ${uptimeTone(d.uptimePercent)}`}
                  title={`${day(d.day, lang)}: ${
                    d.uptimePercent === null ? p.noData : `${d.uptimePercent.toFixed(2)}%`
                  }`}
                />
              ))}
            </ol>
          </figure>
        )}
        <p className="mt-3 text-xs text-stone-500">
          {p.statsSource}
          {m.stats.lastCheckedAt !== null &&
            ` ${p.lastChecked}: ${date(m.stats.lastCheckedAt, lang)}.`}
        </p>
      </Card>

      <CostCalculator models={[m]} displayCurrency={displayCurrency} />
    </article>
  );
}
