/**
 * Sale price of a request (cards 19.4 and 35.6), next to its cost. One function prices every
 * billed path of the gateway (chat, responses, messages, embeddings, media, rerank, batches,
 * videos, realtime and pass-through) and the price preview of the control plane, so what the
 * operator sees is what a ledger gets.
 *
 * 1. The standard price: `cost × sale.multiplier`, or `sale.perRequestUsd` when a fixed price per
 *    request is set. A context tier (`sale.contextTiers`, the highest whose threshold the prompt
 *    exceeds) replaces the multiplier or the fixed price for long prompts.
 * 2. `sale.expression`, when set, computes the price from the request's usage, its cost and the
 *    standard price (price-expr.ts). A result that is not a finite, non-negative number keeps the
 *    standard price; expressions are checked when saved, so that is a last line of defence.
 * 3. × the customer group's multiplier (which already carries the customer's monthly volume
 *    tier), and for an answer from DiRouter's own cache × `sale.cacheMultiplier` (default 0).
 *
 * Without sale settings every multiplier is 1, so the charge equals the cost. Arithmetic is
 * fixed-point (1 USD = 10^8 units) except inside an expression, whose result is rounded once.
 */
import type {
  CanonicalUsage,
  MediaUsage,
  ModelPricing,
  SaleContextTier,
  SalePrice,
  SaleVolumeTier,
} from '@dirouter/contracts';
import { computeCost } from '@dirouter/model-catalog';
import { formatUsd, parseUsd, type UsdUnits } from '@dirouter/shared';

import { cachedPriceExpression, priceExpressionProblem } from './price-expr.js';

const ONE = parseUsd('1');
const UNITS_PER_USD = 100_000_000;

/** units × multiplier, rounded half up. */
function scale(units: UsdUnits, multiplier: string | undefined): UsdUnits {
  if (multiplier === undefined) return units;
  const m = parseUsd(multiplier);
  if (m === ONE) return units;
  return (units * m + ONE / 2n) / ONE;
}

export interface PricedModel {
  pricing: ModelPricing;
  sale?: SalePrice | undefined;
}

export interface ChargeOptions {
  groupMultiplier?: string | undefined;
  cacheHit?: boolean | undefined;
  /** Images, characters or audio seconds of a media request (card 21.1). */
  media?: MediaUsage | undefined;
}

/** The context tier a prompt of this length is sold at, if any. */
export function saleContextTier(
  sale: SalePrice | undefined,
  inputTokens: number,
): SaleContextTier | undefined {
  let found: SaleContextTier | undefined;
  for (const tier of sale?.contextTiers ?? [])
    if (
      inputTokens > tier.aboveInputTokens &&
      (!found || tier.aboveInputTokens > found.aboveInputTokens)
    )
      found = tier;
  return found;
}

const toUsd = (units: UsdUnits) => Number(units) / UNITS_PER_USD;

function expressionPrice(
  source: string,
  usage: CanonicalUsage,
  cost: UsdUnits,
  standard: UsdUnits,
  media: MediaUsage | undefined,
): UsdUnits | undefined {
  const value = cachedPriceExpression(source)?.evaluate({
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_tokens: usage.cacheReadTokens,
      cache_write_tokens: usage.cacheWriteTokens,
      reasoning_tokens: usage.reasoningTokens,
      total_tokens: usage.inputTokens + usage.outputTokens,
    },
    cost: { usd: toUsd(cost) },
    price: { usd: toUsd(standard) },
    media: {
      images: media?.images ?? 0,
      characters: media?.characters ?? 0,
      seconds: media?.seconds ?? 0,
      requests: media?.requests ?? 0,
      searches: media?.searches ?? 0,
    },
  });
  if (value === null || value === undefined || value < 0) return undefined;
  const units = Math.round(value * UNITS_PER_USD);
  return Number.isSafeInteger(units) ? BigInt(units) : undefined;
}

/** The price before the group and cache multipliers, and the cost it was derived from. */
export function listPriceUnits(
  usage: CanonicalUsage,
  model: PricedModel,
  media?: MediaUsage,
): { cost: UsdUnits; list: UsdUnits; tier?: SaleContextTier; expressionApplied: boolean } {
  const sale = model.sale;
  const tier = saleContextTier(sale, usage.inputTokens);
  // A tier replaces the model's own price: its fixed price when it has one, else its multiplier.
  const perRequest = tier ? tier.perRequestUsd : sale?.perRequestUsd;
  const needsCost = perRequest === undefined || sale?.expression !== undefined;
  const cost = needsCost ? computeCost(usage, model.pricing, media).total : 0n;
  const standard =
    perRequest !== undefined
      ? parseUsd(perRequest)
      : scale(cost, tier ? (tier.multiplier ?? sale?.multiplier) : sale?.multiplier);
  const fromExpression =
    sale?.expression !== undefined
      ? expressionPrice(sale.expression, usage, cost, standard, media)
      : undefined;
  return {
    cost,
    list: fromExpression ?? standard,
    ...(tier ? { tier } : {}),
    expressionApplied: fromExpression !== undefined,
  };
}

export function chargeUnits(
  usage: CanonicalUsage,
  model: PricedModel,
  options: ChargeOptions = {},
): UsdUnits {
  const grouped = scale(listPriceUnits(usage, model, options.media).list, options.groupMultiplier);
  return options.cacheHit ? scale(grouped, model.sale?.cacheMultiplier ?? '0') : grouped;
}

export function chargeUsd(
  usage: CanonicalUsage,
  model: PricedModel,
  options: ChargeOptions = {},
): string {
  return formatUsd(chargeUnits(usage, model, options));
}

/**
 * Validation of sale settings for the control plane (card 35.6): undefined when they can be
 * saved, otherwise what is wrong. Field formats are the schema's job; this checks what a schema
 * cannot: duplicate thresholds and an expression that is invalid or could give a negative price.
 */
export function salePriceProblem(
  sale: Pick<SalePrice, 'contextTiers' | 'expression'>,
): string | undefined {
  const thresholds = (sale.contextTiers ?? []).map((t) => t.aboveInputTokens);
  if (new Set(thresholds).size !== thresholds.length)
    return 'two context tiers have the same threshold';
  if (sale.expression !== undefined) {
    const problem = priceExpressionProblem(sale.expression);
    if (problem) return `price expression: ${problem}`;
  }
  return undefined;
}

/** The volume tier a customer with this much charged in the month is in, if any. */
export function saleVolumeTier(
  tiers: readonly SaleVolumeTier[] | undefined,
  monthlyUsd: string,
): SaleVolumeTier | undefined {
  const spent = parseUsd(monthlyUsd);
  let found: SaleVolumeTier | undefined;
  for (const tier of tiers ?? []) {
    const threshold = parseUsd(tier.aboveMonthlyUsd);
    if (spent > threshold && (!found || threshold > parseUsd(found.aboveMonthlyUsd))) found = tier;
  }
  return found;
}

/** `a × b` of two multipliers as a decimal string with up to 8 decimals, rounded half up. */
export function multiplyMultipliers(a: string, b: string): string {
  const product = (parseUsd(a) * parseUsd(b) + ONE / 2n) / ONE;
  return formatUsd(product).replace(/\.?0+$/, '') || '0';
}

export function volumeTiersProblem(tiers: readonly SaleVolumeTier[]): string | undefined {
  const thresholds = tiers.map((t) => parseUsd(t.aboveMonthlyUsd));
  if (new Set(thresholds).size !== thresholds.length)
    return 'two volume tiers have the same threshold';
  if (tiers.some((t) => parseUsd(t.multiplier) <= 0n))
    return 'a volume tier multiplier must be positive';
  return undefined;
}
