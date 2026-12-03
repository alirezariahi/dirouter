/**
 * Prepaid wallet reservations (card 19.1).
 *
 * Before a request of a prepaid organization reaches a provider, its worst-case charge (input
 * estimate plus the output cap, at the most expensive candidate's price) is reserved atomically in
 * Valkey. Concurrent requests therefore cannot spend the same credit twice. When the response ends
 * the reservation is replaced by the real charge; the worker removes it once the debit is posted to
 * the Postgres ledger. See `@dirouter/contracts` wallet.ts for the key layout and scripts.
 *
 * No hold possible (Valkey down, or none configured): `settings.walletFailMode` decides, apart from
 * the limiter's `failMode`. `closed` (the default) rejects the request; `open` lets it through,
 * up to `walletFailOpenMaxUsd` of worst-case charge, and the worker debits what the wallet holds
 * and books any shortfall to the write-off account, so the balance still never goes negative.
 * Every request let through without a hold is counted (`onUnreserved`) so it can be alerted on.
 */
import { type CanonicalUsage, unitsToUsd, usdToUnits } from '@dirouter/contracts';
import {
  WALLET_HOLD_TTL_MS,
  WALLET_RESERVE_LUA,
  WALLET_SETTLE_LUA,
  WALLET_SETTLED_TTL_MS,
  walletHoldsKey,
  walletKey,
} from '@dirouter/contracts/wallet';
import { formatUsd, type Logger } from '@dirouter/shared';
import type { Redis } from 'ioredis';

import { withTimeout } from './budget-guard.js';
import { chargeUnits, type PricedModel } from './pricing.js';

export type WalletReservation =
  | { ok: true; reserved: boolean }
  | { ok: false; availableUsd: string; neededUsd: string; unavailable?: boolean };

type RedisWithWallet = Redis & {
  walletReserve(...args: (string | number)[]): Promise<[number, number]>;
  walletSettle(...args: (string | number)[]): Promise<number>;
};

/** Output tokens assumed when neither the request nor the model sets a cap. */
export const DEFAULT_OUTPUT_RESERVATION = 4_096;

/**
 * Worst-case charge of a request: the estimated input plus the full output cap, at the sale price
 * of the most expensive candidate (a fallback may land on any of them).
 */
export function worstCaseChargeUsd(
  candidates: readonly {
    model: PricedModel & { maxOutputTokens?: number | undefined };
  }[],
  estimatedInputTokens: number,
  maxOutputTokens: number | undefined,
  groupMultiplier?: string,
): string {
  let worst = 0n;
  for (const { model } of candidates) {
    const usage: CanonicalUsage = {
      inputTokens: Math.max(0, Math.ceil(estimatedInputTokens)),
      outputTokens: maxOutputTokens ?? model.maxOutputTokens ?? DEFAULT_OUTPUT_RESERVATION,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    const charge = chargeUnits(usage, model, { groupMultiplier });
    if (charge > worst) worst = charge;
  }
  return formatUsd(worst);
}

export class WalletGuard {
  readonly #redis: RedisWithWallet | undefined;
  readonly #timeoutMs: number;
  readonly stats = { reserved: 0, rejected: 0, settled: 0, errors: 0, unreserved: 0 };

  constructor(
    private readonly options: {
      redis?: Redis;
      logger: Logger;
      /** `settings.walletFailMode`. */
      failMode: () => 'open' | 'closed';
      /** `settings.walletFailOpenMaxUsd`: in `open` mode, the largest charge let through. */
      failOpenMaxUsd?: () => string | undefined;
      /** Called for every request let through without a hold. */
      onUnreserved?: () => void;
      commandTimeoutMs?: number;
      clock?: () => number;
    },
  ) {
    this.#timeoutMs = options.commandTimeoutMs ?? 100;
    if (options.redis) {
      const redis = options.redis as RedisWithWallet;
      redis.defineCommand('walletReserve', { numberOfKeys: 2, lua: WALLET_RESERVE_LUA });
      redis.defineCommand('walletSettle', { numberOfKeys: 2, lua: WALLET_SETTLE_LUA });
      this.#redis = redis;
    }
  }

  #now(): number {
    return this.options.clock?.() ?? Date.now();
  }

  /** Whether a hold can be placed at all (false: no Valkey configured). */
  get enforcing(): boolean {
    return this.#redis !== undefined;
  }

  /** No hold could be placed: let the request through only in `open` mode and under the cap. */
  #withoutHold(amountUsd: string): WalletReservation {
    if (this.options.failMode() === 'open') {
      const cap = this.options.failOpenMaxUsd?.();
      if (cap === undefined || usdToUnits(amountUsd) <= usdToUnits(cap)) {
        this.stats.unreserved++;
        this.options.onUnreserved?.();
        return { ok: true, reserved: false };
      }
    }
    this.stats.rejected++;
    return { ok: false, availableUsd: '0', neededUsd: amountUsd, unavailable: true };
  }

  async reserve(
    walletId: string,
    requestId: string,
    amountUsd: string,
    /** How long the hold lasts; batches and async tasks (cards 30.1, 30.6) hold for hours. */
    holdMs: number = WALLET_HOLD_TTL_MS,
    /**
     * Ids of the models the request may land on (card 35.2): credit limited to a model list only
     * counts when it allows all of them. Without it such credit is never reserved against.
     */
    modelIds: readonly string[] = [],
    /**
     * The latest time (epoch ms) the charge may be posted at, when that is later than now: a batch
     * or a video task is charged when it ends, and the worker only lets a credit grant pay if it
     * was still valid then. Grants that expire before this time are not reserved against.
     */
    chargedByMs?: number,
  ): Promise<WalletReservation> {
    const redis = this.#redis;
    // Single node without Valkey: nothing to reserve against. Only `walletFailMode: open` serves
    // prepaid keys then; the worker still debits the ledger.
    if (!redis) return this.#withoutHold(amountUsd);
    const units = usdToUnits(amountUsd);
    try {
      const [status, available] = await withTimeout(
        redis.walletReserve(
          walletKey(walletId),
          walletHoldsKey(walletId),
          requestId,
          units,
          this.#now() + holdMs,
          Math.max(this.#now(), chargedByMs ?? 0),
          [...new Set(modelIds)].join(','),
        ),
        this.#timeoutMs,
      );
      if (status === 1) {
        this.stats.reserved++;
        return { ok: true, reserved: true };
      }
      this.stats.rejected++;
      return {
        ok: false,
        availableUsd: unitsToUsd(Math.max(0, status === -1 ? 0 : available)),
        neededUsd: amountUsd,
      };
    } catch (error) {
      this.stats.errors++;
      this.options.logger.warn({ err: error, walletId }, 'wallet reservation failed (Valkey)');
      return this.#withoutHold(amountUsd);
    }
  }

  /** Swaps the reservation for the real charge; never awaited and never throws. */
  settle(walletId: string, requestId: string, chargeUsd: string): void {
    const redis = this.#redis;
    if (!redis) return;
    void redis
      .walletSettle(
        walletKey(walletId),
        walletHoldsKey(walletId),
        requestId,
        Math.max(0, usdToUnits(chargeUsd)),
        this.#now() + WALLET_SETTLED_TTL_MS,
      )
      .then(() => {
        this.stats.settled++;
      })
      .catch((error: unknown) => {
        this.stats.errors++;
        // The hold expires on its own and the worker's reconcile recomputes `held`.
        this.options.logger.warn({ err: error, walletId }, 'wallet settle failed (Valkey)');
      });
  }
}
