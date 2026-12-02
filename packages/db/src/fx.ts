/**
 * The exchange rate in force (card 35.3, ADR-0008). The ledger is in USD; a rate only turns a USD
 * amount into what a rial gateway charges and into what the portal and invoices show. It lives
 * here so the control-api (top-ups, display) and the worker (monthly invoices) read the same one.
 *
 * `fx.source` in the billing settings chooses it:
 * - `manual`: the operator's `exchangeRates.IRR`, used as typed. Switching to it is the manual
 *   override of the automatic rate.
 * - `auto`: the newest rate the automatic source reported (`fx_rates`), plus the operator's margin.
 *   When the source stops answering, the last rate it gave stays in force and is marked stale once
 *   it is older than `fx.staleAfterMinutes`. Before the first automatic rate arrives the manual one
 *   is used.
 */
import type { PrismaClient } from '../generated/client/index.js';
import { fromUnits, type Tx, toUnits } from './ledger.js';
import { percentToBasisPoints } from './tax.js';

const DECIMAL = /^\d{1,10}(\.\d{1,8})?$/;

export interface FxSettings {
  source: 'manual' | 'auto';
  /** Added to an automatic rate, e.g. `"2.5"` charges 2.5% more rials per USD. */
  marginPercent: string;
  /** An automatic rate older than this is used with a warning. */
  staleAfterMinutes: number;
}

export const FX_DEFAULTS: FxSettings = {
  source: 'manual',
  marginPercent: '0',
  staleAfterMinutes: 120,
};

export interface EffectiveRate {
  currency: 'IRR';
  /** Rials per USD in force, margin included; a decimal string with 8 decimals at most. */
  rate: string;
  /** What the source (or the operator) gave, before the margin. */
  baseRate: string;
  marginPercent: string;
  /** `manual`, or the name of the automatic source. */
  source: string;
  /** When the automatic source reported it; null for a manual rate. */
  fetchedAt: Date | null;
  /** The automatic source has not answered for longer than `staleAfterMinutes`. */
  stale: boolean;
}

/** `rate × (1 + margin/100)`, rounded half up to 8 decimals. */
export function applyMargin(rate: string, marginPercent: string): string {
  const basisPoints = percentToBasisPoints(marginPercent);
  if (basisPoints === 0n) return fromUnits(toUnits(rate));
  return fromUnits((toUnits(rate) * (10_000n + basisPoints) + 5_000n) / 10_000n);
}

/** `fx` from the stored billing settings, with defaults for anything missing or invalid. */
export function fxSettings(settings: unknown): FxSettings {
  const fx = ((settings ?? {}) as { fx?: Record<string, unknown> }).fx ?? {};
  let marginPercent = FX_DEFAULTS.marginPercent;
  if (typeof fx.marginPercent === 'string') {
    try {
      percentToBasisPoints(fx.marginPercent);
      marginPercent = fx.marginPercent.trim();
    } catch {
      // An invalid stored margin is no margin; the settings API validates it anyway.
    }
  }
  const stale = fx.staleAfterMinutes;
  return {
    source: fx.source === 'auto' ? 'auto' : 'manual',
    marginPercent,
    staleAfterMinutes:
      typeof stale === 'number' && Number.isInteger(stale) && stale > 0
        ? stale
        : FX_DEFAULTS.staleAfterMinutes,
  };
}

/** The rial rate in force now, or null when the operator has set none and no source has answered. */
export async function effectiveIrrRate(
  db: PrismaClient | Tx,
  now = new Date(),
): Promise<EffectiveRate | null> {
  const row = await db.billingSetting.findUnique({ where: { id: 'global' } });
  const settings = (row?.settings ?? {}) as { exchangeRates?: Record<string, unknown> };
  const fx = fxSettings(settings);
  const typed = settings.exchangeRates?.IRR;
  const manual =
    typeof typed === 'string' && DECIMAL.test(typed.trim()) && toUnits(typed) > 0n
      ? typed.trim()
      : null;
  const manualRate = (): EffectiveRate | null =>
    manual === null
      ? null
      : {
          currency: 'IRR',
          rate: fromUnits(toUnits(manual)),
          baseRate: fromUnits(toUnits(manual)),
          marginPercent: '0',
          source: 'manual',
          fetchedAt: null,
          stale: false,
        };
  if (fx.source === 'manual') return manualRate();
  const latest = await db.fxRate.findFirst({
    where: { currency: 'IRR' },
    orderBy: { fetchedAt: 'desc' },
  });
  if (!latest) return manualRate();
  const baseRate = latest.rate.toFixed(8);
  return {
    currency: 'IRR',
    rate: applyMargin(baseRate, fx.marginPercent),
    baseRate,
    marginPercent: fx.marginPercent,
    source: latest.source,
    fetchedAt: latest.fetchedAt,
    stale: now.getTime() - latest.fetchedAt.getTime() > fx.staleAfterMinutes * 60_000,
  };
}

/**
 * The USD credit bought by `rials` at `rate` rials per USD, rounded down to the ledger's 8
 * decimals: the customer is never credited more than they paid for.
 */
export function rialsToUsd(rials: bigint, rate: string): string {
  const rateUnits = toUnits(rate);
  if (rateUnits <= 0n) throw new RangeError(`invalid exchange rate: ${rate}`);
  return fromUnits((rials * 10n ** 16n) / rateUnits);
}
