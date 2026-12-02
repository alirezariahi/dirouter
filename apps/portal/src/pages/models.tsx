/**
 * Public model directory (card 36.1): every public model with its price and live statistics,
 * searchable and filterable, without signing in. Up to four models can be picked for comparison.
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../lib/api';
import type { DisplayCurrency } from '../lib/cost';
import { count } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { usePublicText } from '../lib/i18n-public';
import { Link } from '../lib/link';
import { modelPath } from '../lib/model-path';
import { navigate } from '../lib/router';
import { usePageMeta } from '../lib/seo';
import { Button, Card, Mono, Notice } from '../lib/ui';
import { Millis, Money, type PublicModel, Speed, Uptime } from './models-shared';

const COMPARE_LIMIT = 4;
const SORTS = ['name', 'price', 'context', 'uptime', 'latency', 'speed'] as const;
type Sort = (typeof SORTS)[number];

interface ModelList {
  total: number;
  capabilities: string[];
  providers: string[];
  models: PublicModel[];
}

export function ModelsPage({ displayCurrency }: { displayCurrency?: DisplayCurrency | undefined }) {
  const { t, lang } = useI18n();
  const p = usePublicText();
  const [q, setQ] = useState('');
  const [provider, setProvider] = useState('');
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [sort, setSort] = useState<Sort>('name');
  const [selected, setSelected] = useState<string[]>([]);
  usePageMeta({
    title: `${p.modelsTitle} — ${t.brand}`,
    description: p.modelsIntro,
    path: '/models',
  });

  const params = new URLSearchParams();
  if (q.trim()) params.set('q', q.trim());
  if (provider) params.set('provider', provider);
  if (capabilities.length > 0) params.set('capabilities', capabilities.join(','));
  if (sort !== 'name') params.set('sort', sort);
  const search = params.toString();
  const list = useQuery({
    queryKey: ['public-models', search],
    queryFn: () => api<ModelList>(`/portal/models${search ? `?${search}` : ''}`),
    placeholderData: keepPreviousData,
  });
  const models = list.data?.models ?? [];
  const sortLabel: Record<Sort, string> = {
    name: p.sortName,
    price: p.sortPrice,
    context: p.sortContext,
    uptime: p.sortUptime,
    latency: p.sortLatency,
    speed: p.sortSpeed,
  };
  const toggle = (items: string[], value: string) =>
    items.includes(value) ? items.filter((item) => item !== value) : [...items, value];
  const selectClass =
    'rounded-md border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 outline-none focus:border-teal-600';

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold text-stone-900">{p.modelsTitle}</h1>
        <p className="text-sm text-stone-600">{p.modelsIntro}</p>
      </header>

      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-56 flex-1 text-sm">
            <span className="mb-1 block text-stone-600">{p.search}</span>
            <input
              type="search"
              dir="ltr"
              value={q}
              onChange={(event) => {
                setQ(event.target.value);
              }}
              className="w-full rounded-md border border-stone-300 px-3 py-2 text-stone-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20"
            />
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-stone-600">{p.provider}</span>
            <select
              className={selectClass}
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value);
              }}
            >
              <option value="">{p.allProviders}</option>
              {list.data?.providers.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-stone-600">{p.sortBy}</span>
            <select
              className={selectClass}
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as Sort);
              }}
            >
              {SORTS.map((value) => (
                <option key={value} value={value}>
                  {sortLabel[value]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {(list.data?.capabilities.length ?? 0) > 0 && (
          <fieldset className="mt-3 flex flex-wrap items-center gap-2 text-sm">
            <legend className="mb-1 text-stone-600">{p.capabilities}</legend>
            {list.data?.capabilities.map((name) => (
              <label
                key={name}
                className={`cursor-pointer rounded-full border px-3 py-1 ${
                  capabilities.includes(name)
                    ? 'border-teal-700 bg-teal-50 text-teal-900'
                    : 'border-stone-300 text-stone-600'
                }`}
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={capabilities.includes(name)}
                  onChange={() => {
                    setCapabilities(toggle(capabilities, name));
                  }}
                />
                {name}
              </label>
            ))}
          </fieldset>
        )}
      </Card>

      <Card
        title={
          list.data
            ? `${count(models.length, lang)} ${p.shown} ${count(list.data.total, lang)}`
            : p.modelsTitle
        }
        action={
          <Button
            disabled={selected.length < 2}
            title={p.compareHint}
            onClick={() => {
              navigate(`/compare?models=${selected.map(encodeURIComponent).join(',')}`);
            }}
          >
            {p.compareSelected} ({count(selected.length, lang)})
          </Button>
        }
      >
        {list.isLoading && <p className="text-sm text-stone-500">{t.loading}</p>}
        {list.isError && <Notice tone="error">{list.error.message}</Notice>}
        {list.isSuccess && models.length === 0 && <Notice>{p.noMatches}</Notice>}
        {models.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-stone-500">
                <tr className="border-b border-stone-200">
                  <th className="py-2 text-start font-medium">
                    <span className="sr-only">{p.compare}</span>
                  </th>
                  <th className="py-2 text-start font-medium">{t.model}</th>
                  <th className="py-2 text-start font-medium">{t.input}</th>
                  <th className="py-2 text-start font-medium">{t.output}</th>
                  <th className="py-2 text-start font-medium">{t.context}</th>
                  <th className="py-2 text-start font-medium">{p.uptime}</th>
                  <th className="py-2 text-start font-medium">{p.latency}</th>
                  <th className="py-2 text-start font-medium">{p.speed}</th>
                </tr>
              </thead>
              <tbody>
                {models.map((m) => (
                  <tr key={m.slug} className="border-b border-stone-100 align-top last:border-0">
                    <td className="py-2.5 pe-2">
                      <input
                        type="checkbox"
                        aria-label={`${p.selectForCompare}: ${m.slug}`}
                        checked={selected.includes(m.slug)}
                        disabled={!selected.includes(m.slug) && selected.length >= COMPARE_LIMIT}
                        onChange={() => {
                          setSelected(toggle(selected, m.slug));
                        }}
                      />
                    </td>
                    <td className="py-2.5">
                      <Link href={modelPath(m.slug)} className="text-teal-800 hover:underline">
                        <Mono>{m.slug}</Mono>
                      </Link>
                      <span className="block text-xs text-stone-500">{m.provider.name}</span>
                    </td>
                    {'perRequestUsd' in m.price ? (
                      <td colSpan={2} className="py-2.5">
                        <Money value={m.price.perRequestUsd} displayCurrency={displayCurrency} />{' '}
                        {t.perRequest}
                      </td>
                    ) : (
                      <>
                        <td className="py-2.5">
                          <Money value={m.price.inputPerMTok} displayCurrency={displayCurrency} />
                        </td>
                        <td className="py-2.5">
                          <Money value={m.price.outputPerMTok} displayCurrency={displayCurrency} />
                        </td>
                      </>
                    )}
                    <td className="py-2.5 text-stone-600">
                      {m.contextWindow ? count(m.contextWindow, lang) : '—'}
                    </td>
                    <td className="py-2.5">
                      <Uptime percent={m.stats.uptimePercent} />
                    </td>
                    <td className="py-2.5">
                      <Millis value={m.stats.latencyMs} />
                    </td>
                    <td className="py-2.5">
                      <Speed value={m.stats.tokensPerSecond} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
