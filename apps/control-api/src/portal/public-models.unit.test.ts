import { describe, expect, it } from 'vitest';

import { TtlCache } from './public-access.js';
import { filterModels, type PublicModel, scalePrice } from './public-models.service.js';

const model = (slug: string, over: Partial<PublicModel> = {}): PublicModel => ({
  slug,
  name: slug,
  provider: { name: 'P', type: 'openai' },
  contextWindow: 8000,
  maxOutputTokens: null,
  capabilities: ['streaming'],
  deprecationDate: null,
  price: { inputPerMTok: '1.00000000', outputPerMTok: '2.00000000' },
  stats: {
    windowDays: 30,
    uptimePercent: 99,
    samples: 10,
    latencyMs: 100,
    latencyP95Ms: 150,
    lastCheckedAt: null,
    tokensPerSecond: 40,
    ttftMs: 300,
  },
  ...over,
});
const slugs = (list: PublicModel[]) => list.map((m) => m.slug);

describe('public model filter', () => {
  const noStats = { ...model('x').stats, uptimePercent: null, latencyMs: null };
  const catalog = [
    model('b/cheap', { price: { inputPerMTok: '0.50000000', outputPerMTok: '1.00000000' } }),
    model('a/vision', {
      name: 'Eagle',
      capabilities: ['streaming', 'vision'],
      contextWindow: 200_000,
      stats: { ...model('x').stats, uptimePercent: 99.9, latencyMs: 50 },
    }),
    model('c/image', { price: { perRequestUsd: '0.04000000' }, stats: noStats }),
  ];

  it('matches the search text against the slug and the display name', () => {
    expect(slugs(filterModels([...catalog], { q: 'eagle' }))).toEqual(['a/vision']);
    expect(slugs(filterModels([...catalog], { q: ' CHEAP ' }))).toEqual(['b/cheap']);
  });

  it('requires every capability and keeps per-request models out of a token price limit', () => {
    expect(slugs(filterModels([...catalog], { capabilities: ['streaming', 'vision'] }))).toEqual([
      'a/vision',
    ]);
    expect(slugs(filterModels([...catalog], { maxInputPrice: 1 }))).toEqual([
      'a/vision',
      'b/cheap',
    ]);
    expect(slugs(filterModels([...catalog], { minContext: 100_000 }))).toEqual(['a/vision']);
  });

  it('sorts by the better value first and puts models without a value last', () => {
    expect(slugs(filterModels([...catalog], {}))).toEqual(['a/vision', 'b/cheap', 'c/image']);
    expect(slugs(filterModels([...catalog], { sort: 'price' }))).toEqual([
      'b/cheap',
      'a/vision',
      'c/image',
    ]);
    expect(slugs(filterModels([...catalog], { sort: 'uptime' }))).toEqual([
      'a/vision',
      'b/cheap',
      'c/image',
    ]);
    expect(slugs(filterModels([...catalog], { sort: 'latency' }))).toEqual([
      'a/vision',
      'b/cheap',
      'c/image',
    ]);
  });

  it('scales a price by the sale multiplier without floating point', () => {
    expect(scalePrice('2.00000000', '1.25000000')).toBe('2.50000000');
    expect(scalePrice('0.10000000', '3.00000000')).toBe('0.30000000');
  });
});

describe('public answer cache', () => {
  it('computes once per lifetime, shares concurrent computations and forgets failures', async () => {
    let now = 1000;
    let calls = 0;
    const cache = new TtlCache(30_000, () => now);
    const compute = () => {
      calls++;
      return Promise.resolve(calls);
    };
    expect(await Promise.all([cache.get('k', compute), cache.get('k', compute)])).toEqual([1, 1]);
    now += 29_999;
    expect(await cache.get('k', compute)).toBe(1);
    now += 2;
    expect(await cache.get('k', compute)).toBe(2);

    await expect(cache.get('bad', () => Promise.reject(new Error('db down')))).rejects.toThrow(
      'db down',
    );
    expect(await cache.get('bad', () => Promise.resolve('ok'))).toBe('ok');
  });
});
