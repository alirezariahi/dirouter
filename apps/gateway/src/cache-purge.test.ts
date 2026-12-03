/**
 * Cache purge across replicas (card 43.1): two gateway instances share one Valkey. A purge made
 * the way control-api makes it for the API and the dashboard (`purgeExactCache`) removes the
 * entries from Valkey at once and from each replica's in-memory cache within the poll interval.
 * Also checks the organization's TTL cap on what is stored. Runs with INTEGRATION_VALKEY_URL.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import {
  CACHE_PURGE_SEQ_KEY,
  createLogger,
  EXACT_CACHE_PREFIX,
  encrypt,
  exactCacheEntryKey,
  generateKey,
  hashApiKey,
  parseKeyring,
  purgeExactCache,
  ulid,
} from '@dirouter/shared';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ExactCache } from './cache.js';
import { buildGateway } from './server.js';

const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

describe.skipIf(!VALKEY_URL)('cache purge on every replica (two gateways, one Valkey)', () => {
  const keyring = parseKeyring(generateKey());
  const pepper = 'p'.repeat(32);
  // A fresh organization per run keeps the shared Valkey database clean between runs.
  const org = `org-${ulid().toLowerCase()}`;
  const KEY_A = 'dr-purge-test-key-project-a';
  const KEY_B = 'dr-purge-test-key-project-b';
  const mock = buildMock();
  let mockRoot = '';
  let redis: Redis;
  const gateways: { gw: ReturnType<typeof buildGateway>; base: string; redis: Redis }[] = [];

  beforeAll(async () => {
    redis = new Redis(VALKEY_URL ?? '');
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const model = (id: string) => ({
      id,
      organizationId: org,
      slug: id,
      providerId: 'oa',
      upstreamModel: 'mock-small',
      enabled: true,
      contextWindow: 100_000,
      pricing: { inputPerMTok: '1.00', outputPerMTok: '2.00' },
      capabilities: {},
    });
    const key = (id: string, secret: string, projectId: string) => ({
      id,
      hash: hashApiKey(secret, pepper),
      prefix: id,
      organizationId: org,
      teamId: null,
      projectId,
      enabled: true,
      expiresAt: null,
      // The organization's cap (card 43.1): no answer is kept longer than two minutes.
      cacheMaxTtlSeconds: 120,
    });
    const snapshot: ConfigSnapshotInput = {
      schemaVersion: 1,
      version: 1,
      generatedAt: new Date().toISOString(),
      providers: [
        {
          id: 'oa',
          organizationId: org,
          slug: 'oa',
          type: 'openai-compatible',
          name: 'oa',
          baseUrl: `${mockRoot}/v1`,
          enabled: true,
          options: {},
          credentials: [
            { id: 'oa-k', name: 'oa', secret: encrypt(keyring, 'sk-x', 'oa-k'), enabled: true },
          ],
        },
      ],
      models: [model('model-one'), model('model-two')],
      combos: [],
      aliases: [],
      virtualKeys: [key('vk-a', KEY_A, 'project-a'), key('vk-b', KEY_B, 'project-b')],
      settings: { cache: { exact: { enabled: true, ttlSeconds: 600 } } },
    };
    for (let i = 0; i < 2; i++) {
      const dataDir = await mkdtemp(join(tmpdir(), `dirouter-purge-${String(i)}-`));
      await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
      const own = new Redis(VALKEY_URL ?? '');
      const gw = buildGateway({
        logger: createLogger({ service: 'test', level: 'silent' }),
        keyring,
        pepper,
        dataDir,
        instance: `replica-${String(i)}`,
        emitUsage: () => undefined,
        limiterRedis: own,
        cachePurgePollMs: 100,
      });
      await gw.start();
      await gw.app.listen({ port: 0, host: '127.0.0.1' });
      const ga = gw.app.server.address();
      gateways.push({
        gw,
        base: `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`,
        redis: own,
      });
    }
  });

  afterAll(async () => {
    for (const { gw, redis: own } of gateways) {
      await gw.app.close();
      own.disconnect();
    }
    const left = await redis.keys(`${EXACT_CACHE_PREFIX}${org}|*`);
    if (left.length > 0) await redis.del(...left);
    redis.disconnect();
    await mock.close();
  });

  const answerWith = (text: string) =>
    fetch(`${mockRoot}/__mock/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directives: `text=${text}` }),
    });
  const chat = async (
    replica: number,
    content: string,
    options: { key?: string; model?: string; headers?: Record<string, string> } = {},
  ) => {
    const res = await fetch(`${gateways[replica]?.base ?? ''}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.key ?? KEY_A}`,
        ...options.headers,
      },
      body: JSON.stringify({
        model: options.model ?? 'model-one',
        messages: [{ role: 'user', content }],
      }),
    });
    const json = (await res.json()) as { choices: { message: { content: string } }[] };
    return { cache: res.headers.get('x-dirouter-cache'), text: json.choices[0]?.message.content };
  };
  /** Waits until `check` holds, up to a deadline (purges reach replicas by polling). */
  const eventually = async (check: () => Promise<boolean>, deadlineMs = 5_000) => {
    const until = Date.now() + deadlineMs;
    for (;;) {
      if (await check()) return;
      if (Date.now() > until) throw new Error('condition not met before the deadline');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const entries = () => redis.keys(`${EXACT_CACHE_PREFIX}${org}|*`);

  it('stores answers in Valkey under the organization cap and shares them between replicas', async () => {
    await answerWith('shared');
    expect(await chat(0, 'cap me')).toMatchObject({ cache: null, text: 'shared' });
    // The configured TTL is 600 s; the cap (120 s) wins, and a client cannot ask for more.
    await chat(0, 'cap me too', { headers: { 'x-dirouter-cache-ttl': '86400' } });
    await eventually(async () => (await entries()).length >= 2);
    for (const entry of await entries()) {
      const ttl = await redis.ttl(entry);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(120);
    }
    // The other replica reads the entry from Valkey.
    expect(await chat(1, 'cap me')).toMatchObject({ cache: 'exact', text: 'shared' });
  });

  it('a purge reaches every replica, including what each holds in memory', async () => {
    await answerWith('before-purge');
    // Replica 0 answers and keeps the entry in memory and in Valkey; replica 1 serves it too.
    expect(await chat(0, 'purge me')).toMatchObject({ cache: null, text: 'before-purge' });
    expect(await chat(0, 'purge me')).toMatchObject({ cache: 'exact', text: 'before-purge' });
    expect(await chat(1, 'purge me')).toMatchObject({ cache: 'exact', text: 'before-purge' });
    // Replica 1 also holds its own in-memory copy now (written by its own miss).
    expect(await chat(1, 'purge me in memory too')).toMatchObject({ cache: null });

    await answerWith('after-purge');
    // Deleting the Valkey entries alone is not enough: each replica still answers from memory.
    const stored = await entries();
    expect(stored.length).toBeGreaterThanOrEqual(2);
    await redis.del(...stored);
    expect(await chat(0, 'purge me')).toMatchObject({ cache: 'exact', text: 'before-purge' });
    expect(await chat(1, 'purge me in memory too')).toMatchObject({ cache: 'exact' });

    // The purge the API makes logs itself for the replicas as well as clearing Valkey.
    const result = await purgeExactCache(redis, { organizationId: org, projectId: 'project-a' });
    expect(result.seq).toBeGreaterThan(0);
    expect(await entries()).toEqual([]);

    // Both replicas drop their in-memory copies and go upstream again.
    await eventually(async () => (await chat(0, 'purge me')).text === 'after-purge');
    await eventually(async () => (await chat(1, 'purge me in memory too')).text === 'after-purge');
    expect(await chat(1, 'purge me')).toMatchObject({ cache: 'exact', text: 'after-purge' });
  });

  it('a forced refresh on one replica reaches the in-memory copy of every other replica', async () => {
    await answerWith('stale');
    // Replica 1 answers first and keeps the entry in memory as well as in Valkey.
    expect(await chat(1, 'refresh me')).toMatchObject({ cache: null, text: 'stale' });
    expect(await chat(1, 'refresh me')).toMatchObject({ cache: 'exact', text: 'stale' });
    expect(await chat(0, 'refresh me')).toMatchObject({ cache: 'exact', text: 'stale' });

    // Replica 0 forces a fresh answer and stores it in its memory and in Valkey.
    await answerWith('fresh');
    expect(
      await chat(0, 'refresh me', { headers: { 'x-dirouter-cache': 'refresh' } }),
    ).toMatchObject({ cache: 'refresh', text: 'fresh' });

    // Replica 1 drops its in-memory copy and serves the fresh answer from Valkey; replica 0 keeps
    // serving it too. The provider answers something else from here on, so every 'fresh' below
    // comes from the cache.
    await answerWith('provider-again');
    await eventually(async () => (await chat(1, 'refresh me')).text === 'fresh');
    expect(await chat(1, 'refresh me')).toMatchObject({ cache: 'exact', text: 'fresh' });
    expect(await chat(0, 'refresh me')).toMatchObject({ cache: 'exact', text: 'fresh' });
  }, 15_000);

  it('an answer whose provider call started before a purge is not stored after it', async () => {
    // The provider takes its time, so the purge lands while the call is in flight.
    await fetch(`${mockRoot}/__mock/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directives: 'text=before-race,latency=1500' }),
    });
    const slow = chat(0, 'race me');
    await eventually(
      async () =>
        ((await (await fetch(`${mockRoot}/__mock/stats`)).json()) as { inFlight: number })
          .inFlight >= 1,
    );
    await purgeExactCache(redis, { organizationId: org, projectId: 'project-a' });
    expect(await slow).toMatchObject({ cache: null, text: 'before-race' });

    // The answer predates the purge: it is in neither cache, so the next request goes upstream.
    await answerWith('after-race');
    expect(await chat(0, 'race me')).toMatchObject({ cache: null, text: 'after-race' });
    // A request that started after the purge is stored as usual.
    await eventually(async () => (await chat(1, 'race me')).cache === 'exact');
    expect(await chat(1, 'race me')).toMatchObject({ cache: 'exact', text: 'after-race' });
  }, 15_000);

  it('a purge that lands between the check and the write still removes the entry', async () => {
    const since = Number((await redis.get(CACHE_PURGE_SEQ_KEY)) ?? 0);
    // A Valkey whose SET lets a purge of project-z go first, like a purge right after the check.
    const racing = new Proxy(redis, {
      get(target, prop) {
        if (prop === 'set')
          return async (...args: Parameters<Redis['set']>) => {
            await purgeExactCache(redis, { organizationId: org, projectId: 'project-z' });
            return target.set(...args);
          };
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const cache = new ExactCache({ redis: racing });
    const answer = { id: 'r', model: 'm', content: [], finishReason: 'stop', created: 0 } as never;
    const purged = exactCacheEntryKey(
      { organizationId: org, projectId: 'project-z', modelId: 'm', namespace: '' },
      'race',
    );
    const kept = exactCacheEntryKey(
      { organizationId: org, projectId: 'project-y', modelId: 'm', namespace: '' },
      'race',
    );
    await cache.set(purged, answer, 60, { purgeSeq: since });
    expect(await redis.exists(`${EXACT_CACHE_PREFIX}${purged}`)).toBe(0);
    expect(await cache.get(purged)).toBeUndefined();
    // The purges of project-z do not cover another project's entry.
    await cache.set(kept, answer, 60, { purgeSeq: since });
    expect(await redis.exists(`${EXACT_CACHE_PREFIX}${kept}`)).toBe(1);
    expect(await cache.get(kept)).toBeDefined();
  });

  it('purges by model, project or namespace leave everything else in place', async () => {
    await answerWith('kept');
    await chat(0, 'by model', { model: 'model-one' });
    await chat(0, 'by model', { model: 'model-two' });
    await chat(0, 'by project', { key: KEY_B });
    await chat(0, 'by namespace', { headers: { 'x-dirouter-cache-namespace': 'ns-1' } });
    await chat(0, 'by namespace', { headers: { 'x-dirouter-cache-namespace': 'ns-2' } });

    await answerWith('fresh');
    await purgeExactCache(redis, { organizationId: org, modelId: 'model-two' });
    await purgeExactCache(redis, { organizationId: org, projectId: 'project-b' });
    await purgeExactCache(redis, { organizationId: org, namespace: 'ns-2' });

    for (const replica of [0, 1]) {
      await eventually(
        async () => (await chat(replica, 'by model', { model: 'model-two' })).text === 'fresh',
      );
      expect(await chat(replica, 'by model', { model: 'model-one' })).toMatchObject({
        cache: 'exact',
        text: 'kept',
      });
      await eventually(
        async () => (await chat(replica, 'by project', { key: KEY_B })).text === 'fresh',
      );
      await eventually(
        async () =>
          (
            await chat(replica, 'by namespace', {
              headers: { 'x-dirouter-cache-namespace': 'ns-2' },
            })
          ).text === 'fresh',
      );
      expect(
        await chat(replica, 'by namespace', { headers: { 'x-dirouter-cache-namespace': 'ns-1' } }),
      ).toMatchObject({ cache: 'exact', text: 'kept' });
    }
  });
});
