/**
 * What every unauthenticated read endpoint of the portal shares (cards 36.1 and 36.6): a per-client
 * rate limit and a short in-process cache.
 *
 * - `PublicRateLimitGuard`: at most `PUBLIC_REQUESTS_PER_MINUTE` requests per client address per
 *   minute, counted in Valkey so replicas share it. Without Valkey the request is let through: a
 *   public page must not go down with the cache.
 * - `TtlCache`: answers are computed once per `PUBLIC_CACHE_TTL_MS` per replica, and concurrent
 *   requests for the same key share one computation, so a burst of visitors costs one query.
 */
import { RateLimitError } from '@dirouter/shared';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ValkeyService } from '../infra/valkey.service.js';

export const PUBLIC_REQUESTS_PER_MINUTE = 120;
export const PUBLIC_CACHE_TTL_MS = 30_000;
/** `Cache-Control` of a public answer: browsers and a CDN may reuse it for the cache's lifetime. */
export const PUBLIC_CACHE_CONTROL = `public, max-age=${String(PUBLIC_CACHE_TTL_MS / 1000)}`;

@Injectable()
export class PublicRateLimitGuard implements CanActivate {
  constructor(@Inject(ValkeyService) private readonly valkey: ValkeyService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const minute = Math.floor(Date.now() / 60_000);
    const key = `portal:public:${request.ip}:${String(minute)}`;
    const count = await this.valkey.client.incr(key).catch(() => 0);
    if (count === 1) await this.valkey.client.expire(key, 120).catch(() => undefined);
    if (count > PUBLIC_REQUESTS_PER_MINUTE)
      throw new RateLimitError({
        message: 'Too many requests from this address; try again in a minute',
        retryAfterMs: 60_000,
      });
    return true;
  }
}

export class TtlCache {
  readonly #entries = new Map<string, { expires: number; value: Promise<unknown> }>();

  constructor(
    private readonly ttlMs = PUBLIC_CACHE_TTL_MS,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 500,
  ) {}

  get<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.#entries.get(key);
    if (hit && hit.expires > this.now()) return hit.value as Promise<T>;
    if (this.#entries.size >= this.maxEntries) this.#prune();
    const value = compute();
    this.#entries.set(key, { expires: this.now() + this.ttlMs, value });
    // A failed computation is not kept: the next request tries again.
    value.catch(() => {
      if (this.#entries.get(key)?.value === value) this.#entries.delete(key);
    });
    return value;
  }

  clear(): void {
    this.#entries.clear();
  }

  /** Drops what has expired; if everything is still fresh, drops the oldest entries. */
  #prune(): void {
    const now = this.now();
    for (const [key, entry] of this.#entries) if (entry.expires <= now) this.#entries.delete(key);
    for (const key of this.#entries.keys()) {
      if (this.#entries.size < this.maxEntries) break;
      this.#entries.delete(key);
    }
  }
}
