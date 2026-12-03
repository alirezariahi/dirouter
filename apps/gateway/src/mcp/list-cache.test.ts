/**
 * The bounded list cache of the MCP gateway: lists cached per user no longer grow without limit,
 * and expired entries leave first.
 */
import { describe, expect, it } from 'vitest';

import { ListCache } from './list-cache.js';

describe('ListCache', () => {
  it('never holds more than its bound, dropping the least recently used', () => {
    const cache = new ListCache<string>(3);
    for (const user of ['a', 'b', 'c']) cache.set(`srv|u:${user}|tools/list`, user, 60_000);
    // `a` is used again, so `b` is the least recently used.
    expect(cache.get('srv|u:a|tools/list')).toBe('a');
    cache.set('srv|u:d|tools/list', 'd', 60_000);
    expect(cache.size).toBe(3);
    expect(cache.get('srv|u:b|tools/list')).toBeUndefined();
    expect(cache.get('srv|u:a|tools/list')).toBe('a');
    expect(cache.get('srv|u:d|tools/list')).toBe('d');
    for (let i = 0; i < 1_000; i++) cache.set(`srv|u:user-${String(i)}|tools/list`, 'x', 60_000);
    expect(cache.size).toBe(3);
  });

  it('drops expired entries: on read, and first when it is full', () => {
    let now = 0;
    const cache = new ListCache<string>(3, () => now);
    cache.set('old', 'o', 1_000);
    cache.set('fresh-1', 'f1', 10_000);
    cache.set('fresh-2', 'f2', 10_000);
    now = 2_000;
    // Full: the expired entry goes, not the least recently used fresh one.
    cache.set('new', 'n', 10_000);
    expect(cache.size).toBe(3);
    expect(cache.peek('old')).toBeUndefined();
    expect(cache.get('fresh-1')).toBe('f1');
    now = 20_000;
    expect(cache.get('fresh-1')).toBeUndefined();
    expect(cache.size).toBe(2);
    // What a server listed last stays readable (header checks) until replaced or evicted.
    expect(cache.peek('fresh-2')).toBe('f2');
  });
});
