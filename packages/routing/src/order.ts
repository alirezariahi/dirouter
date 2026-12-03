/**
 * Target order of a combo for the strategies that depend only on the saved combo and the request:
 * priority, weighted, round-robin, cost and headroom. The router uses it on the request path and
 * the dashboard's combo editor uses it for its preview, so the two cannot drift. Latency and
 * least-used need live statistics and stay in the router.
 *
 * Browser-safe: type imports only. Exported as `@dirouter/routing/order`.
 */
import type { ComboStrategy } from '@dirouter/contracts';

export type Random = () => number;

/** What the static strategies read of a model. */
export interface OrderModel {
  contextWindow?: number | null | undefined;
  pricing: { inputPerMTok?: string | undefined; outputPerMTok?: string | undefined };
}

/** A combo target with its model, sorted by `order` before it is passed in. */
export interface OrderEntry<M extends OrderModel> {
  order: number;
  weight: number;
  model: M;
}

export interface StaticOrderOptions {
  random: Random;
  /** Requests already served for this combo and key (round-robin). */
  rotation: number;
  estimatedInputTokens: number;
  maxOutputTokens: number;
}

export const LIVE_STRATEGIES: readonly ComboStrategy[] = ['latency', 'least-used'];

/** Weighted random ordering without replacement. */
export function weightedOrder<T>(items: T[], weight: (t: T) => number, random: Random): T[] {
  const pool = items.map((item) => ({ item, w: Math.max(0, weight(item)) }));
  const out: T[] = [];
  while (pool.length > 0) {
    const total = pool.reduce((s, p) => s + p.w, 0);
    let pick = 0;
    if (total > 0) {
      let r = random() * total;
      for (; pick < pool.length - 1; pick++) {
        r -= pool[pick]?.w ?? 0;
        if (r < 0) break;
      }
    }
    const [chosen] = pool.splice(pick, 1);
    if (chosen) out.push(chosen.item);
  }
  return out;
}

/** Stable: equal keys keep their order (Array.prototype.sort is stable). */
export function orderBy<T>(items: T[], key: (item: T) => number): T[] {
  return [...items].sort((a, b) => key(a) - key(b));
}

/** Estimated cost of a request in micro-dollars, for the cost strategy. */
export function estimateMicroUsd(
  model: OrderModel,
  inputTokens: number,
  outputTokens: number,
): number {
  const perM = (value: string | undefined) => (value ? Number(value) : 0);
  const input = (inputTokens / 1_000_000) * perM(model.pricing.inputPerMTok);
  const output = (outputTokens / 1_000_000) * perM(model.pricing.outputPerMTok);
  return Math.round((input + output) * 1_000_000);
}

/** Remaining context capacity after the request (negative means it does not fit). */
export function headroom(model: OrderModel, neededTokens: number): number {
  if (model.contextWindow === undefined || model.contextWindow === null)
    return Number.MAX_SAFE_INTEGER;
  return model.contextWindow - neededTokens;
}

/**
 * The order of `byOrder` (already sorted by `order`) for a static strategy; undefined for the live
 * ones (latency, least-used), which the router orders from its statistics.
 */
export function staticOrder<M extends OrderModel, E extends OrderEntry<M>>(
  strategy: ComboStrategy,
  byOrder: E[],
  options: StaticOrderOptions,
): E[] | undefined {
  switch (strategy) {
    case 'weighted':
      return weightedOrder(byOrder, (x) => x.weight, options.random);
    case 'round-robin': {
      const start = byOrder.length ? options.rotation % byOrder.length : 0;
      return [...byOrder.slice(start), ...byOrder.slice(0, start)];
    }
    case 'cost':
      return orderBy(byOrder, (x) =>
        estimateMicroUsd(x.model, options.estimatedInputTokens, options.maxOutputTokens),
      );
    case 'headroom': {
      const needed = options.estimatedInputTokens + options.maxOutputTokens;
      return orderBy(byOrder, (x) => -headroom(x.model, needed));
    }
    case 'latency':
    case 'least-used':
      return undefined;
    default:
      return byOrder;
  }
}
