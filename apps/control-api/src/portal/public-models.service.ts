/**
 * Public model pages (card 36.1): every public model of the platform with its list price, context
 * window, capabilities and provider, plus live statistics of the last 30 days.
 *
 * Where the numbers come from:
 * - uptime and latency: `provider_health_samples`, the periodic probes of the model's provider
 *   (card 12.3). Uptime is the share of probes that succeeded; latency is that of successful probes.
 * - speed (output tokens per second) and time to first token: the usage rollups (`usage_daily`) of
 *   real requests the model served, over every organization, as totals only.
 *
 * Nothing internal leaves this service: a provider is shown by name and type alone (no id, base
 * URL, proxy or credential), and usage is only ever a ratio, never a request count or an
 * organization. Answers are cached for `PUBLIC_CACHE_TTL_MS` (see public-access.ts).
 */
import { fromUnits, toUnits } from '@dirouter/db';
import { DiRouterError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { ENV, type Env } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { TtlCache } from './public-access.js';

/** Days of history behind every statistic; the worker keeps probe samples this long by default. */
export const STATS_WINDOW_DAYS = 30;
/** Models one comparison may hold. */
export const COMPARE_LIMIT = 4;
const DAY_MS = 86_400_000;

export type PublicPrice =
  | { perRequestUsd: string }
  | { inputPerMTok: string; outputPerMTok: string; cacheReadPerMTok?: string };

export interface PublicModelStats {
  windowDays: number;
  /** Share of the provider's health probes that succeeded, 0–100; null without samples. */
  uptimePercent: number | null;
  samples: number;
  /** Average and 95th percentile of successful probes, in milliseconds. */
  latencyMs: number | null;
  latencyP95Ms: number | null;
  lastCheckedAt: string | null;
  /** Output tokens per second and time to first token of real requests; null without traffic. */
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
  price: PublicPrice;
  stats: PublicModelStats;
}

export interface PublicModelDay {
  day: string;
  samples: number;
  uptimePercent: number | null;
  latencyMs: number | null;
}

export const MODEL_SORTS = ['name', 'price', 'context', 'uptime', 'latency', 'speed'] as const;
export interface ModelFilter {
  q?: string | undefined;
  /** Every listed capability must be present. */
  capabilities?: string[] | undefined;
  /** Provider type, e.g. `openai`. */
  provider?: string | undefined;
  /** Highest input price in USD per million tokens. */
  maxInputPrice?: number | undefined;
  minContext?: number | undefined;
  sort?: (typeof MODEL_SORTS)[number] | undefined;
}

/** Price of `perMTok` USD per million tokens scaled by a multiplier, as a decimal string. */
export function scalePrice(perMTok: string, multiplier: string): string {
  return fromUnits((toUnits(perMTok) * toUnits(multiplier) + 50_000_000n) / 100_000_000n);
}

const percent = (ok: number, samples: number) =>
  samples > 0 ? Math.round((ok / samples) * 10_000) / 100 : null;
const numberOrNull = (value: unknown) =>
  value === null || value === undefined ? null : Math.round(Number(value));

const inputPrice = (m: PublicModel) =>
  'perRequestUsd' in m.price ? null : Number(m.price.inputPerMTok);

/** Search, filter and sort; free of I/O so the page's behaviour is unit tested. */
export function filterModels(models: PublicModel[], filter: ModelFilter): PublicModel[] {
  const q = filter.q?.trim().toLowerCase();
  const wanted = filter.capabilities?.filter(Boolean) ?? [];
  const kept = models.filter((m) => {
    if (q && !m.slug.toLowerCase().includes(q) && !m.name.toLowerCase().includes(q)) return false;
    if (wanted.some((c) => !m.capabilities.includes(c))) return false;
    if (filter.provider && m.provider.type !== filter.provider) return false;
    if (filter.minContext !== undefined && (m.contextWindow ?? 0) < filter.minContext) return false;
    if (filter.maxInputPrice !== undefined) {
      const price = inputPrice(m);
      if (price === null || price > filter.maxInputPrice) return false;
    }
    return true;
  });
  // A model without a value sorts last, whichever direction is the good one.
  const by = (value: (m: PublicModel) => number | null, descending: boolean) => {
    return (a: PublicModel, b: PublicModel) => {
      const x = value(a);
      const y = value(b);
      if (x === null || y === null)
        return x === y ? a.slug.localeCompare(b.slug) : x === null ? 1 : -1;
      return (descending ? y - x : x - y) || a.slug.localeCompare(b.slug);
    };
  };
  switch (filter.sort) {
    case 'price':
      return kept.sort(by(inputPrice, false));
    case 'context':
      return kept.sort(by((m) => m.contextWindow, true));
    case 'uptime':
      return kept.sort(by((m) => m.stats.uptimePercent, true));
    case 'latency':
      return kept.sort(by((m) => m.stats.latencyMs, false));
    case 'speed':
      return kept.sort(by((m) => m.stats.tokensPerSecond, true));
    default:
      return kept.sort((a, b) => a.slug.localeCompare(b.slug));
  }
}

@Injectable()
export class PublicModelsService {
  readonly #cache = new TtlCache();

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  /** Tests change the data and read again at once. */
  clearCache(): void {
    this.#cache.clear();
  }

  /** Every public model with its statistics; the one cached read behind list, compare and detail. */
  catalog(): Promise<PublicModel[]> {
    return this.#cache.get('catalog', () => this.#loadCatalog());
  }

  async #loadCatalog(): Promise<PublicModel[]> {
    const platform = await this.db.organization.findFirst({
      where: { isPlatform: true, deletedAt: null },
      select: { id: true },
    });
    if (!platform) return [];
    const models = await this.db.model.findMany({
      where: { organizationId: platform.id, isPublic: true, enabled: true, deletedAt: null },
      orderBy: { slug: 'asc' },
      include: { provider: { select: { name: true, type: true } } },
    });
    if (models.length === 0) return [];
    const providerIds = [...new Set(models.map((m) => m.providerId))];
    const from = new Date(Date.now() - STATS_WINDOW_DAYS * DAY_MS);
    const [health, usage] = await Promise.all([
      this.db.$queryRaw<Record<string, unknown>[]>`
        SELECT s."provider_id",
               count(*)::int AS samples,
               count(*) FILTER (WHERE s."ok")::int AS ok,
               avg(s."latency_ms") FILTER (WHERE s."ok") AS latency_ms,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY s."latency_ms")
                 FILTER (WHERE s."ok") AS latency_p95_ms,
               max(s."checked_at") AS last_checked_at
        FROM "provider_health_samples" s
        WHERE s."provider_id" = ANY(${providerIds}) AND s."checked_at" >= ${from}
        GROUP BY s."provider_id"`,
      this.db.$queryRaw<Record<string, unknown>[]>`
        SELECT u."provider_id", u."model_slug",
               sum(u."output_tokens") AS output_tokens,
               sum(u."latency_ms_sum") AS latency_ms_sum,
               sum(u."ttft_ms_sum") AS ttft_ms_sum,
               sum(u."ttft_count") AS ttft_count
        FROM "usage_daily" u
        WHERE u."bucket" >= ${from}::date AND u."provider_id" = ANY(${providerIds})
        GROUP BY u."provider_id", u."model_slug"`,
    ]);
    const healthOf = new Map(health.map((row) => [String(row.provider_id), row]));
    const usageOf = new Map(
      usage.map((row) => [`${String(row.provider_id)}|${String(row.model_slug)}`, row]),
    );
    return models.map((m) => {
      const multiplier = m.saleMultiplier.toFixed(8);
      const caps = m.capabilities as Record<string, boolean>;
      const h = healthOf.get(m.providerId);
      const u = usageOf.get(`${m.providerId}|${m.slug}`);
      const samples = Number(h?.samples ?? 0);
      const latencySum = Number(u?.latency_ms_sum ?? 0);
      const ttftCount = Number(u?.ttft_count ?? 0);
      return {
        slug: m.slug,
        name: m.displayName ?? m.slug,
        provider: { name: m.provider.name, type: m.provider.type.toLowerCase() },
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        capabilities: Object.keys(caps)
          .filter((k) => caps[k])
          .sort(),
        deprecationDate: m.deprecationDate ? m.deprecationDate.toISOString().slice(0, 10) : null,
        price: m.salePerRequestUsd
          ? { perRequestUsd: m.salePerRequestUsd.toFixed(8) }
          : {
              inputPerMTok: scalePrice(m.inputPrice.toFixed(8), multiplier),
              outputPerMTok: scalePrice(m.outputPrice.toFixed(8), multiplier),
              ...(m.cacheReadPrice
                ? { cacheReadPerMTok: scalePrice(m.cacheReadPrice.toFixed(8), multiplier) }
                : {}),
            },
        stats: {
          windowDays: STATS_WINDOW_DAYS,
          uptimePercent: percent(Number(h?.ok ?? 0), samples),
          samples,
          latencyMs: numberOrNull(h?.latency_ms),
          latencyP95Ms: numberOrNull(h?.latency_p95_ms),
          lastCheckedAt:
            h?.last_checked_at instanceof Date ? h.last_checked_at.toISOString() : null,
          tokensPerSecond:
            latencySum > 0
              ? Math.round((Number(u?.output_tokens ?? 0) / (latencySum / 1000)) * 10) / 10
              : null,
          ttftMs: ttftCount > 0 ? Math.round(Number(u?.ttft_ms_sum ?? 0) / ttftCount) : null,
        },
      };
    });
  }

  async list(filter: ModelFilter) {
    const all = await this.catalog();
    return {
      windowDays: STATS_WINDOW_DAYS,
      total: all.length,
      // What the filter controls can offer, from the whole catalog rather than the filtered part.
      capabilities: [...new Set(all.flatMap((m) => m.capabilities))].sort(),
      providers: [...new Set(all.map((m) => m.provider.type))].sort(),
      models: filterModels([...all], filter),
    };
  }

  async #find(slug: string): Promise<PublicModel> {
    const model = (await this.catalog()).find((m) => m.slug === slug);
    if (!model) throw new DiRouterError('not_found', { message: 'model not found', status: 404 });
    return model;
  }

  /** One model with a row per day of the window, for the uptime chart. */
  detail(slug: string): Promise<PublicModel & { daily: PublicModelDay[] }> {
    return this.#cache.get(`detail:${slug}`, async () => {
      const model = await this.#find(slug);
      const from = new Date(Date.now() - STATS_WINDOW_DAYS * DAY_MS);
      const rows = await this.db.$queryRaw<Record<string, unknown>[]>`
        SELECT to_char(date_trunc('day', s."checked_at" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
               count(*)::int AS samples,
               count(*) FILTER (WHERE s."ok")::int AS ok,
               avg(s."latency_ms") FILTER (WHERE s."ok") AS latency_ms
        FROM "provider_health_samples" s
        JOIN "models" m ON m."provider_id" = s."provider_id"
        JOIN "organizations" o ON o."id" = m."organization_id" AND o."is_platform"
        WHERE m."slug" = ${slug} AND m."is_public" AND m."enabled" AND m."deleted_at" IS NULL
          AND s."checked_at" >= ${from}
        GROUP BY 1
        ORDER BY 1`;
      return {
        ...model,
        daily: rows.map((row) => ({
          day: String(row.day),
          samples: Number(row.samples),
          uptimePercent: percent(Number(row.ok), Number(row.samples)),
          latencyMs: numberOrNull(row.latency_ms),
        })),
      };
    });
  }

  /** The named models side by side, in the order asked; unknown names are left out. */
  async compare(slugs: string[]) {
    const all = await this.catalog();
    const wanted = [...new Set(slugs)].slice(0, COMPARE_LIMIT);
    return {
      windowDays: STATS_WINDOW_DAYS,
      models: wanted.flatMap((slug) => all.find((m) => m.slug === slug) ?? []),
    };
  }

  /** Every public page of the portal, for search engines. */
  async sitemap(): Promise<string> {
    const base = this.env.PUBLIC_PORTAL_URL.replace(/\/+$/, '');
    const escape = (value: string) =>
      value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const urls = [
      `${base}/`,
      `${base}/models`,
      `${base}/status`,
      ...(await this.catalog()).map(
        (m) => `${base}/models/${m.slug.split('/').map(encodeURIComponent).join('/')}`,
      ),
    ];
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls.map((url) => `  <url><loc>${escape(url)}</loc></url>`),
      '</urlset>',
      '',
    ].join('\n');
  }
}
