/**
 * Cost calculator of the public model pages (card 36.1) and the display-currency hook.
 *
 * Amounts are decimal strings and the arithmetic is done in whole units of 1e-8 USD with BigInt,
 * like the server's ledger: per-token prices are tiny and floats would drift.
 */
export type ModelPrice =
  | { perRequestUsd: string }
  | { inputPerMTok: string; outputPerMTok: string; cacheReadPerMTok?: string };

export interface Workload {
  /** Requests in the period being estimated (a month on the page). */
  requests: number;
  /** Tokens of one request. */
  inputTokens: number;
  outputTokens: number;
  /** Part of `inputTokens` read from the provider's prompt cache. */
  cachedTokens?: number;
}

const SCALE = 100_000_000n;

/** `"1.5"` → 150000000n (units of 1e-8); anything unreadable is zero. */
export function toUnits(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,8}))?/.exec(value.trim());
  if (!match) return 0n;
  return BigInt(match[1] ?? '0') * SCALE + BigInt((match[2] ?? '').padEnd(8, '0') || '0');
}

export function fromUnits(units: bigint): string {
  const whole = units / SCALE;
  return `${whole.toString()}.${(units % SCALE).toString().padStart(8, '0')}`;
}

const whole = (value: number) =>
  BigInt(Math.max(0, Math.floor(Number.isFinite(value) ? value : 0)));

/** What the workload costs at list price, in USD, as a decimal string with eight places. */
export function estimateCost(price: ModelPrice, workload: Workload): string {
  const requests = whole(workload.requests);
  if ('perRequestUsd' in price) return fromUnits(toUnits(price.perRequestUsd) * requests);
  const input = whole(workload.inputTokens);
  const cached =
    price.cacheReadPerMTok === undefined
      ? 0n
      : whole(Math.min(workload.cachedTokens ?? 0, workload.inputTokens));
  const perRequest =
    (input - cached) * toUnits(price.inputPerMTok) +
    cached * toUnits(price.cacheReadPerMTok ?? '0') +
    whole(workload.outputTokens) * toUnits(price.outputPerMTok);
  // Prices are per million tokens; round half up to the last unit.
  return fromUnits((perRequest * requests + 500_000n) / 1_000_000n);
}

/**
 * Display currency hook. The pages always show USD (the currency prices are stored in); when the
 * app passes a `DisplayCurrency`, every amount is also shown in it. The rate comes from whoever
 * owns exchange rates (the billing settings), not from these pages.
 */
export interface DisplayCurrency {
  /** Shown after the amount, e.g. `تومان` or `IRT`. */
  label: string;
  /** Units of the currency for one US dollar, as a decimal string. */
  perUsd: string;
  /** Decimal places to show; 0 for toman. */
  decimals?: number;
}

/** `usd` in the display currency (`"1,250,000 تومان"`), or undefined when none is set. */
export function inDisplayCurrency(
  usd: string | undefined,
  currency: DisplayCurrency | undefined,
  lang: 'fa' | 'en',
): string | undefined {
  if (!currency || usd === undefined) return undefined;
  const decimals = currency.decimals ?? 0;
  const amount = Number(fromUnits((toUnits(usd) * toUnits(currency.perUsd)) / SCALE));
  return `${amount.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })} ${currency.label}`;
}

/**
 * The display currency of the public pages. USD only for now: whoever provides the customer's
 * currency and its exchange rate (toman from the billing settings) returns it from here, and every
 * price on the model pages shows it under the USD amount.
 */
export function useDisplayCurrency(): DisplayCurrency | undefined {
  return undefined;
}
