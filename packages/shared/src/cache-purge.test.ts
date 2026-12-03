/** Exact cache keys and purges (card 43.1), against an in-memory stand-in for Valkey. */
import { describe, expect, it } from 'vitest';

import {
  CACHE_PURGE_LOG_SIZE,
  type CachePurgeRedis,
  EXACT_CACHE_PREFIX,
  exactCacheEntryKey,
  invalidateExactCacheEntry,
  parseExactCacheEntryKey,
  purgeExactCache,
  purgeMatches,
  purgeScanPattern,
  purgesSince,
} from './cache-purge.js';

/** Just enough of Valkey: strings, one list, INCR and a glob SCAN. */
class FakeRedis implements CachePurgeRedis {
  readonly strings = new Map<string, string>();
  readonly lists = new Map<string, string[]>();

  incr(key: string) {
    const next = Number(this.strings.get(key) ?? 0) + 1;
    this.strings.set(key, String(next));
    return Promise.resolve(next);
  }
  lpush(key: string, ...values: string[]) {
    const list = this.lists.get(key) ?? [];
    list.unshift(...values.reverse());
    this.lists.set(key, list);
    return Promise.resolve(list.length);
  }
  ltrim(key: string, start: number, stop: number) {
    this.lists.set(key, (this.lists.get(key) ?? []).slice(start, stop + 1));
    return Promise.resolve('OK');
  }
  lrange(key: string, start: number, stop: number) {
    return Promise.resolve((this.lists.get(key) ?? []).slice(start, stop + 1));
  }
  get(key: string) {
    return Promise.resolve(this.strings.get(key) ?? null);
  }
  scan(_cursor: string, _match: 'MATCH', pattern: string) {
    const source = pattern
      .replace(/\\(.)|([.+^${}()|[\]])|(\*)|(\?)/g, (_m, escaped, special, star, q) =>
        escaped
          ? `\\${String(escaped)}`
          : special
            ? `\\${String(special)}`
            : star
              ? '.*'
              : q
                ? '.'
                : '',
      )
      .replace(/^/, '^')
      .concat('$');
    const re = new RegExp(source);
    return Promise.resolve<[string, string[]]>([
      '0',
      [...this.strings.keys()].filter((k) => re.test(k)),
    ]);
  }
  unlink(...keys: string[]) {
    let n = 0;
    for (const k of keys) if (this.strings.delete(k)) n++;
    return Promise.resolve(n);
  }
}

const key = (projectId: string, modelId: string, namespace: string, hash = 'h') =>
  exactCacheEntryKey({ organizationId: 'org', projectId, modelId, namespace }, hash);

describe('exact cache entry keys', () => {
  it('round-trip their scope', () => {
    expect(parseExactCacheEntryKey(key('p1', 'm1', 'ns'))).toEqual({
      organizationId: 'org',
      projectId: 'p1',
      modelId: 'm1',
      namespace: 'ns',
    });
    expect(parseExactCacheEntryKey('legacy-hash')).toBeUndefined();
  });

  it('match a purge by organization, project, model and namespace', () => {
    expect(purgeMatches(key('p1', 'm1', ''), { organizationId: 'org' })).toBe(true);
    expect(purgeMatches(key('p1', 'm1', ''), { organizationId: 'other' })).toBe(false);
    expect(purgeMatches(key('p1', 'm1', ''), { organizationId: 'org', projectId: 'p2' })).toBe(
      false,
    );
    expect(purgeMatches(key('p1', 'm1', ''), { organizationId: 'org', modelId: 'm1' })).toBe(true);
    expect(purgeMatches(key('p1', 'm1', 'a'), { organizationId: 'org', namespace: 'b' })).toBe(
      false,
    );
    expect(purgeMatches(key('p1', 'm1', 'a'), { organizationId: 'org', namespace: 'a' })).toBe(
      true,
    );
  });

  it('escape glob characters in the SCAN pattern', () => {
    expect(purgeScanPattern({ organizationId: 'o*', modelId: 'm' })).toBe(
      `${EXACT_CACHE_PREFIX}o\\*|*|m|*|*`,
    );
  });
});

describe('purgeExactCache', () => {
  it('deletes only the matching Valkey entries and logs the purge', async () => {
    const redis = new FakeRedis();
    for (const k of [key('p1', 'm1', ''), key('p1', 'm2', ''), key('p2', 'm1', 'ns')])
      redis.strings.set(`${EXACT_CACHE_PREFIX}${k}`, '{}');
    redis.strings.set(
      `${EXACT_CACHE_PREFIX}${exactCacheEntryKey({ organizationId: 'x', projectId: 'p1', modelId: 'm1', namespace: '' }, 'h')}`,
      '{}',
    );
    const first = await purgeExactCache(redis, { organizationId: 'org', modelId: 'm1' });
    expect(first).toEqual({ seq: 1, deleted: 2 });
    expect([...redis.strings.keys()].filter((k) => k.startsWith(EXACT_CACHE_PREFIX))).toEqual([
      `${EXACT_CACHE_PREFIX}${key('p1', 'm2', '')}`,
      `${EXACT_CACHE_PREFIX}x|p1|m1||h`,
    ]);
    const log = await purgesSince(redis, 0);
    expect(log).toMatchObject({ seq: 1, complete: true });
    expect(log.purges[0]).toMatchObject({ seq: 1, organizationId: 'org', modelId: 'm1' });
  });

  it('logs a single refreshed entry for the replicas without deleting it from Valkey', async () => {
    const redis = new FakeRedis();
    const refreshed = key('p1', 'm1', '', 'fresh');
    redis.strings.set(`${EXACT_CACHE_PREFIX}${refreshed}`, '{"fresh":true}');
    expect(await invalidateExactCacheEntry(redis, refreshed)).toBe(1);
    expect(await invalidateExactCacheEntry(redis, 'legacy-hash')).toBeUndefined();
    expect(redis.strings.get(`${EXACT_CACHE_PREFIX}${refreshed}`)).toBe('{"fresh":true}');
    const [record] = (await purgesSince(redis, 0)).purges;
    expect(record).toMatchObject({ seq: 1, organizationId: 'org', key: refreshed });
    // Only that entry matches: not its neighbours in the same project and model.
    expect(purgeMatches(refreshed, record ?? { organizationId: '' })).toBe(true);
    expect(purgeMatches(key('p1', 'm1', '', 'other'), record ?? { organizationId: '' })).toBe(
      false,
    );
    expect(purgeScanPattern({ organizationId: 'org', key: 'org|p|m||h*' })).toBe(
      `${EXACT_CACHE_PREFIX}org|p|m||h\\*`,
    );
  });

  it('reports an incomplete log once more purges happened than it keeps', async () => {
    const redis = new FakeRedis();
    await purgeExactCache(redis, { organizationId: 'org', namespace: 'a' });
    await purgeExactCache(redis, { organizationId: 'org', projectId: 'p1' });
    const since1 = await purgesSince(redis, 1);
    expect(since1.purges.map((p) => p.seq)).toEqual([2]);
    expect(since1.complete).toBe(true);
    expect(await purgesSince(redis, 2)).toEqual({ seq: 2, purges: [], complete: true });
    redis.strings.set('dirouter:cache:purge:seq', String(CACHE_PURGE_LOG_SIZE + 10));
    expect((await purgesSince(redis, 0)).complete).toBe(false);
  });
});
