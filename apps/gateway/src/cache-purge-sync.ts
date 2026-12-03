/**
 * Cache purges across replicas (card 43.1). control-api deletes the purged entries from Valkey and
 * appends the purge to a log with a sequence number (`purgeExactCache` in @dirouter/shared). Each
 * replica polls the sequence and drops the matching entries of its in-memory cache; if it fell
 * further behind than the log reaches, or the sequence went backwards (Valkey lost its data), it
 * drops its whole in-memory cache (Valkey still has every entry that was not purged). Nothing here
 * runs on the request path.
 */
import { purgesSince } from '@dirouter/shared';
import type { Logger } from '@dirouter/shared';
import type { Redis } from 'ioredis';

import type { ExactCache } from './cache.js';

export const DEFAULT_PURGE_POLL_MS = 1_000;

export class CachePurgeSync {
  #seen: number | undefined;
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  readonly stats = { applied: 0, cleared: 0, errors: 0 };

  constructor(
    private readonly options: {
      cache: ExactCache;
      redis?: Redis | undefined;
      logger: Logger;
      intervalMs?: number;
    },
  ) {}

  /** One poll; applies the purges since the last one. */
  async sync(): Promise<void> {
    const redis = this.options.redis;
    if (!redis || this.#running) return;
    this.#running = true;
    try {
      const since = this.#seen ?? 0;
      const log = await purgesSince(redis, since);
      if (this.#seen === undefined) {
        // At start the in-memory cache is empty: nothing older than now can be in it.
        this.#seen = log.seq;
        this.options.cache.notePurgeSeq(log.seq);
        return;
      }
      if (log.seq < since) {
        // The sequence went backwards: Valkey was flushed or restarted without its data, so the
        // log of the purges in between is gone too. Whatever this replica holds may have been
        // purged meanwhile; drop it all and start counting again.
        this.options.cache.clearLocal(log.seq);
        this.stats.cleared++;
        this.options.logger.info(
          { since, seq: log.seq },
          'cache purge sequence went backwards; in-memory cache cleared',
        );
        this.#seen = log.seq;
        this.options.cache.notePurgeSeq(log.seq);
        return;
      }
      if (log.seq === since) return;
      if (!log.complete) {
        this.options.cache.clearLocal(log.seq);
        this.stats.cleared++;
        this.options.logger.info(
          { since, seq: log.seq },
          'cache purge log fell behind; in-memory cache cleared',
        );
      } else
        for (const purge of log.purges) {
          const dropped = this.options.cache.purgeLocal(purge);
          this.stats.applied++;
          this.options.logger.debug({ purge, dropped }, 'cache purge applied');
        }
      this.#seen = log.seq;
      this.options.cache.notePurgeSeq(log.seq);
    } catch (error) {
      this.stats.errors++;
      this.options.logger.debug({ err: error }, 'cache purge log unavailable');
    } finally {
      this.#running = false;
    }
  }

  start(): void {
    if (!this.options.redis || this.#timer) return;
    void this.sync();
    this.#timer = setInterval(
      () => void this.sync(),
      this.options.intervalMs ?? DEFAULT_PURGE_POLL_MS,
    );
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
