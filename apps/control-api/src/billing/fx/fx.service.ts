/**
 * Automatic exchange rate and display currency (card 35.3, ADR-0008).
 *
 * The rate source is behind `FxRateSource`, so it can be replaced: the built-in one reads any JSON
 * endpoint (`FX_RATE_URL`, with the path of the number in the answer and its unit). Every
 * `FX_RATE_REFRESH_MS` one replica reads it and appends the rate to `fx_rates`; which rate is in
 * force (manual, or automatic plus margin) is decided by `effectiveIrrRate` in `@dirouter/db`, the
 * same function the worker's invoices use.
 *
 * When the source is down or answers nonsense, nothing is stored: the last valid rate stays in
 * force, the failure is logged and kept for the operator, and once the rate is older than
 * `fx.staleAfterMinutes` every reader gets it with `stale: true` and a warning.
 */
import {
  applyMargin,
  effectiveIrrRate,
  type EffectiveRate,
  fromUnits,
  fxSettings,
  toUnits,
} from '@dirouter/db';
import { DiRouterError, type Logger, prefixedId } from '@dirouter/shared';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';

import { ENV, type Env } from '../../env.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { LOGGER } from '../../infra/tokens.js';
import { ValkeyService } from '../../infra/valkey.service.js';
import type { OrgContext } from '../../rbac/org.guard.js';

export const DISPLAY_CURRENCIES = ['USD', 'IRT', 'IRR'] as const;
export type DisplayCurrency = (typeof DISPLAY_CURRENCIES)[number];

/** Where an automatic rate comes from. Implement this to plug in another source. */
export interface FxRateSource {
  readonly name: string;
  /** Rials per USD as a decimal string; throws when the source cannot give one. */
  irrPerUsd(): Promise<string>;
}

/** Reads `a.b.0.c` out of a JSON value. */
export function pickPath(body: unknown, path: string): unknown {
  let value = body;
  for (const key of path.split('.').filter(Boolean)) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** A source's number (or numeric string, possibly with thousands separators) as rials per USD. */
export function toIrrRate(value: unknown, unit: 'IRR' | 'IRT'): string {
  const text = (typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '')
    .replace(/,/g, '')
    .trim();
  if (!/^\d{1,9}(\.\d{1,8})?$/.test(text)) throw new Error('the source gave no usable number');
  const rials = toUnits(text) * (unit === 'IRT' ? 10n : 1n);
  if (rials <= 0n) throw new Error('the source gave a zero rate');
  return fromUnits(rials);
}

/** Any HTTP endpoint that answers JSON with the rate somewhere in it. */
export class HttpFxSource implements FxRateSource {
  readonly name: string;

  constructor(
    private readonly options: {
      url: string;
      /** Dot path of the number in the answer, e.g. `usd.sell` or `data.0.price`. */
      jsonPath: string;
      /** Whether the number is rials or tomans per USD. */
      unit: 'IRR' | 'IRT';
      timeoutMs?: number;
    },
  ) {
    this.name = new URL(options.url).host;
  }

  async irrPerUsd(): Promise<string> {
    const response = await fetch(this.options.url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
    let body: unknown;
    try {
      body = JSON.parse(await response.text()) as unknown;
    } catch {
      throw new Error('the source did not answer JSON');
    }
    return toIrrRate(pickPath(body, this.options.jsonPath), this.options.unit);
  }
}

/** A new rate more than this many times above or below the last one is refused as a mistake. */
const PLAUSIBLE_FACTOR = 3n;
const LAST_ERROR_KEY = 'dirouter:billing:fx:last-error';
const REFRESH_LOCK = 'dirouter:billing:fx:refresh';

export function rateView(rate: EffectiveRate | null) {
  if (!rate) return null;
  return {
    currency: rate.currency,
    /** Rials per USD in force, margin included. */
    irrPerUsd: rate.rate,
    tomanPerUsd: fromUnits(toUnits(rate.rate) / 10n),
    baseRate: rate.baseRate,
    marginPercent: rate.marginPercent,
    source: rate.source,
    fetchedAt: rate.fetchedAt?.toISOString() ?? null,
    stale: rate.stale,
  };
}

@Injectable()
export class FxService implements OnModuleInit, OnApplicationShutdown {
  #source: FxRateSource | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
  ) {
    if (env.FX_RATE_URL)
      this.#source = new HttpFxSource({
        url: env.FX_RATE_URL,
        jsonPath: env.FX_RATE_JSON_PATH,
        unit: env.FX_RATE_UNIT,
      });
  }

  get db() {
    return this.prisma.client;
  }

  /** Replaces the rate source (another implementation, or a fake in tests). */
  useSource(source: FxRateSource | undefined): void {
    this.#source = source;
  }

  onModuleInit(): void {
    if (this.env.NODE_ENV === 'test') return;
    this.#timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'exchange rate refresh failed');
      });
    }, this.env.FX_RATE_REFRESH_MS);
    this.#timer.unref();
    void this.tick().catch(() => undefined);
  }

  onApplicationShutdown(): void {
    clearInterval(this.#timer);
  }

  /** The scheduled refresh: only when the operator chose the automatic rate; one replica. */
  async tick() {
    if (!this.#source) return { skipped: 'no_source' as const };
    const row = await this.db.billingSetting.findUnique({ where: { id: 'global' } });
    if (fxSettings(row?.settings).source !== 'auto') return { skipped: 'manual' as const };
    const locked = await this.valkey.client
      .set(REFRESH_LOCK, '1', 'PX', Math.max(1_000, this.env.FX_RATE_REFRESH_MS - 1_000), 'NX')
      .catch(() => null);
    if (locked !== 'OK') return { skipped: 'locked' as const };
    return this.refresh();
  }

  /**
   * Reads the source once. A failure (unreachable, not a number, or a jump that can only be a
   * mistake such as tomans for rials) stores nothing, so the last valid rate stays in force.
   * `acceptAnyChange` is the operator saying a large jump is real.
   */
  async refresh(
    options: { acceptAnyChange?: boolean } = {},
  ): Promise<{ ok: true; rate: string; source: string } | { ok: false; error: string }> {
    const source = this.#source;
    if (!source) return this.#failed('no exchange rate source is configured (FX_RATE_URL)');
    let rate: string;
    try {
      rate = await source.irrPerUsd();
    } catch (error) {
      return this.#failed(error instanceof Error ? error.message : String(error), source.name);
    }
    const last = await this.db.fxRate.findFirst({
      where: { currency: 'IRR' },
      orderBy: { fetchedAt: 'desc' },
    });
    if (last && !options.acceptAnyChange) {
      const before = toUnits(last.rate.toFixed(8));
      const now = toUnits(rate);
      if (now > before * PLAUSIBLE_FACTOR || now * PLAUSIBLE_FACTOR < before)
        return this.#failed(
          `implausible rate ${rate} (the last one was ${last.rate.toFixed(8)})`,
          source.name,
        );
    }
    await this.db.fxRate.create({
      data: { id: prefixedId('fxr'), currency: 'IRR', rate, source: source.name },
    });
    await this.valkey.client.del(LAST_ERROR_KEY).catch(() => 0);
    return { ok: true, rate, source: source.name };
  }

  async #failed(error: string, source?: string) {
    this.logger.warn({ source, error }, 'exchange rate source failed; the last valid rate stays');
    await this.valkey.client
      .set(LAST_ERROR_KEY, JSON.stringify({ at: new Date().toISOString(), error, source }))
      .catch(() => null);
    return { ok: false as const, error };
  }

  current(now = new Date()): Promise<EffectiveRate | null> {
    return effectiveIrrRate(this.db, now);
  }

  /** The operator's view: the rate in force, why, what the source last said and any warning. */
  async status(now = new Date()) {
    const row = await this.db.billingSetting.findUnique({ where: { id: 'global' } });
    const fx = fxSettings(row?.settings);
    const rate = await this.current(now);
    const history = await this.db.fxRate.findMany({
      where: { currency: 'IRR' },
      orderBy: { fetchedAt: 'desc' },
      take: 10,
    });
    const raw = await this.valkey.client.get(LAST_ERROR_KEY).catch(() => null);
    let lastError: { at: string; error: string } | null;
    try {
      lastError = raw ? (JSON.parse(raw) as { at: string; error: string }) : null;
    } catch {
      lastError = null;
    }
    return {
      fx,
      sourceConfigured: this.#source?.name ?? null,
      rate: rateView(rate),
      warning: this.warning(fx.source, rate),
      lastError,
      history: history.map((h) => ({
        rate: h.rate.toFixed(8),
        withMargin: applyMargin(h.rate.toFixed(8), fx.marginPercent),
        source: h.source,
        fetchedAt: h.fetchedAt.toISOString(),
      })),
    };
  }

  warning(source: 'manual' | 'auto', rate: EffectiveRate | null): string | null {
    if (source === 'manual') return null;
    if (!this.#source) return 'The automatic rate is on but FX_RATE_URL is not set.';
    if (!rate)
      return 'The exchange rate source has not given a rate yet and no manual rate is set.';
    if (rate.source === 'manual')
      return 'The exchange rate source has not given a rate yet; the manual rate is in use.';
    if (rate.stale)
      return `The exchange rate source has not answered since ${rate.fetchedAt?.toISOString() ?? '?'}; the last valid rate is still in use.`;
    return null;
  }

  // ───────────── Display currency of an organization ─────────────

  async displayCurrency(organizationId: string) {
    const org = await this.db.organization.findUnique({
      where: { id: organizationId },
      select: { displayCurrency: true },
    });
    const rate = await this.current();
    return {
      displayCurrency: (org?.displayCurrency ?? 'USD') as DisplayCurrency,
      currencies: DISPLAY_CURRENCIES,
      /** null when no rial rate is known: amounts can then only be shown in USD. */
      rate: this.#publicRate(rate),
    };
  }

  async setDisplayCurrency(ctx: OrgContext, displayCurrency: DisplayCurrency) {
    if (!DISPLAY_CURRENCIES.includes(displayCurrency))
      throw new DiRouterError('validation_failed', { message: 'unknown display currency' });
    await this.db.organization.update({
      where: { id: ctx.organizationId },
      data: { displayCurrency },
    });
    return this.displayCurrency(ctx.organizationId);
  }

  /** The rate as anyone may see it (visitors of the model market too): no margin breakdown. */
  async publicRate() {
    return { rate: this.#publicRate(await this.current()) };
  }

  #publicRate(rate: EffectiveRate | null) {
    const view = rateView(rate);
    return view
      ? {
          irrPerUsd: view.irrPerUsd,
          tomanPerUsd: view.tomanPerUsd,
          fetchedAt: view.fetchedAt,
          stale: view.stale,
        }
      : null;
  }
}
