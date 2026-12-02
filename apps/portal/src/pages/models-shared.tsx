/** Types and pieces shared by the public model pages (card 36.1): list, model page, comparison. */
import { useState } from 'react';

import {
  type DisplayCurrency,
  estimateCost,
  inDisplayCurrency,
  type ModelPrice,
} from '../lib/cost';
import { count, usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { usePublicText } from '../lib/i18n-public';
import { uptimeTone } from '../lib/model-path';
import { Card, Field, Mono } from '../lib/ui';

export interface ModelStats {
  windowDays: number;
  uptimePercent: number | null;
  samples: number;
  latencyMs: number | null;
  latencyP95Ms: number | null;
  lastCheckedAt: string | null;
  tokensPerSecond: number | null;
  ttftMs: number | null;
}

export interface PublicModel {
  slug: string;
  name: string;
  provider: { name: string; type: string };
  contextWindow: number | null;
  maxOutputTokens: number | null;
  capabilities: string[];
  deprecationDate: string | null;
  price: ModelPrice;
  stats: ModelStats;
}

export function Uptime({ percent }: { percent: number | null }) {
  const p = usePublicText();
  if (percent === null) return <span className="text-stone-400">{p.noData}</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={`inline-block size-2 rounded-full ${uptimeTone(percent)}`} />
      <Mono>{percent.toFixed(2)}%</Mono>
    </span>
  );
}

export function Millis({ value }: { value: number | null }) {
  const p = usePublicText();
  const { lang } = useI18n();
  if (value === null) return <span className="text-stone-400">{p.noData}</span>;
  return (
    <span>
      <Mono>{count(value, lang)}</Mono> {p.ms}
    </span>
  );
}

export function Speed({ value }: { value: number | null }) {
  const p = usePublicText();
  if (value === null) return <span className="text-stone-400">{p.noData}</span>;
  return (
    <span>
      <Mono>{value.toFixed(1)}</Mono> {p.tokensPerSecond}
    </span>
  );
}

/** A USD amount, with the display currency under it when the app provides one. */
export function Money({
  value,
  displayCurrency,
}: {
  value: string | undefined;
  displayCurrency?: DisplayCurrency | undefined;
}) {
  const { lang } = useI18n();
  const converted = inDisplayCurrency(value, displayCurrency, lang);
  return (
    <span>
      <Mono>{usd(value)}</Mono>
      {converted !== undefined && (
        <span className="block text-xs text-stone-500" data-testid="display-currency">
          {converted}
        </span>
      )}
    </span>
  );
}

const DEFAULT_WORKLOAD = {
  requests: 10_000,
  inputTokens: 1000,
  outputTokens: 500,
  cachedTokens: 0,
};

/** Monthly cost of one workload for each given model, at list price. */
export function CostCalculator({
  models,
  displayCurrency,
}: {
  models: Pick<PublicModel, 'slug' | 'name' | 'price'>[];
  displayCurrency?: DisplayCurrency | undefined;
}) {
  const p = usePublicText();
  const [workload, setWorkload] = useState(DEFAULT_WORKLOAD);
  const field = (key: keyof typeof DEFAULT_WORKLOAD, label: string) => (
    <Field
      label={label}
      type="number"
      min={0}
      inputMode="numeric"
      dir="ltr"
      value={String(workload[key])}
      onChange={(event) => {
        setWorkload({ ...workload, [key]: Number(event.target.value) });
      }}
    />
  );
  const hasCachePrice = models.some((m) => 'cacheReadPerMTok' in m.price);
  return (
    <Card title={p.calculator}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {field('requests', p.requestsPerMonth)}
        {field('inputTokens', p.inputPerRequest)}
        {field('outputTokens', p.outputPerRequest)}
        {hasCachePrice && field('cachedTokens', p.cachedPerRequest)}
      </div>
      <ul className="mt-4 divide-y divide-stone-100">
        {models.map((m) => (
          <li key={m.slug} className="flex items-center justify-between gap-4 py-2 text-sm">
            <span>
              <Mono>{m.slug}</Mono>
            </span>
            <span className="text-end text-base font-semibold" data-testid={`cost-${m.slug}`}>
              <Money value={estimateCost(m.price, workload)} displayCurrency={displayCurrency} />
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-stone-500">
        {p.monthlyCost} — {p.listPriceNote}
      </p>
    </Card>
  );
}
