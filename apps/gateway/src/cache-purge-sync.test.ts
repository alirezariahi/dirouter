/**
 * The purge poller of one replica (card 43.1) against a fake Valkey: purges it reads from the log,
 * and a sequence that goes backwards (Valkey flushed or restarted empty).
 */
import { CACHE_PURGE_LOG_KEY, CACHE_PURGE_SEQ_KEY, createLogger } from '@dirouter/shared';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

import { ExactCache } from './cache.js';
import { CachePurgeSync } from './cache-purge-sync.js';

/** Just the two reads the poller makes. */
function fakeValkey() {
  const state = { seq: 0, log: [] as string[] };
  const redis = {
    get: (key: string) => Promise.resolve(key === CACHE_PURGE_SEQ_KEY ? String(state.seq) : null),
    lrange: (key: string, start: number, stop: number) =>
      Promise.resolve(key === CACHE_PURGE_LOG_KEY ? state.log.slice(start, stop + 1) : []),
  };
  const purge = (record: Record<string, unknown>) => {
    state.seq++;
    state.log.unshift(JSON.stringify({ seq: state.seq, at: new Date().toISOString(), ...record }));
  };
  return { state, purge, redis: redis as unknown as Redis };
}

const answer = { id: 'r', model: 'm', content: [], finishReason: 'stop', created: 0 } as never;
const entry = (project: string) => `org|${project}|model|ns|hash`;

describe('CachePurgeSync', () => {
  const logger = createLogger({ service: 'test', level: 'silent' });

  it('drops the purged entries it reads from the log', async () => {
    const valkey = fakeValkey();
    valkey.state.seq = 7;
    const cache = new ExactCache();
    const sync = new CachePurgeSync({ cache, redis: valkey.redis, logger });
    await sync.sync();
    await cache.set(entry('a'), answer, 60);
    await cache.set(entry('b'), answer, 60);
    valkey.purge({ organizationId: 'org', projectId: 'a' });
    await sync.sync();
    expect(await cache.get(entry('a'))).toBeUndefined();
    expect(await cache.get(entry('b'))).toBeDefined();
    expect(sync.stats).toMatchObject({ applied: 1, cleared: 0 });
  });

  it('clears the in-memory cache when the sequence goes backwards (Valkey lost its data)', async () => {
    const valkey = fakeValkey();
    valkey.state.seq = 41;
    const cache = new ExactCache();
    const sync = new CachePurgeSync({ cache, redis: valkey.redis, logger });
    await sync.sync();
    await cache.set(entry('a'), answer, 60);
    // Nothing new: the entry stays.
    await sync.sync();
    expect(await cache.get(entry('a'))).toBeDefined();
    expect(sync.stats.cleared).toBe(0);

    // Valkey restarts empty: the purges in between are lost with it, and the sequence starts
    // again below what this replica has seen. A purge made after the restart has seq 1.
    valkey.state.seq = 0;
    valkey.state.log = [];
    valkey.purge({ organizationId: 'org', projectId: 'other' });
    await sync.sync();
    expect(await cache.get(entry('a'))).toBeUndefined();
    expect(sync.stats.cleared).toBe(1);

    // From there on it counts from the new sequence.
    await cache.set(entry('a'), answer, 60);
    valkey.purge({ organizationId: 'org', projectId: 'a' });
    await sync.sync();
    expect(await cache.get(entry('a'))).toBeUndefined();
    expect(sync.stats).toMatchObject({ cleared: 1, applied: 1 });
  });
});
