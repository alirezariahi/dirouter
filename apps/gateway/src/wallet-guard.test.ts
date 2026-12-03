/**
 * Prepaid wallet reservations (card 19.1). The Valkey part runs with INTEGRATION_VALKEY_URL.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type ConfigSnapshotInput, type UsageEvent, usdToUnits } from '@dirouter/contracts';
import { walletHoldsKey, walletKey } from '@dirouter/contracts/wallet';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, encrypt, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';

import { buildGateway } from './server.js';
import { DEFAULT_OUTPUT_RESERVATION, WalletGuard, worstCaseChargeUsd } from './wallet-guard.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const model = (inputPerMTok: string, outputPerMTok: string, maxOutputTokens?: number) => ({
  model: { pricing: { inputPerMTok, outputPerMTok }, maxOutputTokens },
});

describe('worst-case charge', () => {
  it('prices the input estimate plus the output cap at the most expensive candidate', () => {
    // 1000 in × $3/M + 500 out × $15/M = 0.003 + 0.0075
    expect(worstCaseChargeUsd([model('3', '15'), model('1', '2')], 1_000, 500)).toBe('0.01050000');
  });

  it('falls back to the model cap, then to the default reservation', () => {
    expect(worstCaseChargeUsd([model('0', '1', 2_000)], 0, undefined)).toBe('0.00200000');
    expect(worstCaseChargeUsd([model('0', '1')], 0, undefined)).toBe(
      (DEFAULT_OUTPUT_RESERVATION / 1_000_000).toFixed(8),
    );
  });

  it('prices at the sale price with the group multiplier', () => {
    const sold = {
      model: {
        pricing: { inputPerMTok: '1', outputPerMTok: '1' },
        sale: { multiplier: '1.5', cacheMultiplier: '0' },
      },
    };
    // 1M tokens × $1/M × 1.5 × 2
    expect(worstCaseChargeUsd([sold], 1_000_000, 0, '2')).toBe('3.00000000');
  });
});

describe('Valkey outage', () => {
  const dead = () =>
    new Redis('redis://127.0.0.1:1', {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => 1_000,
    }).on('error', () => undefined);

  it('fail-open lets the request through, fail-closed rejects as unavailable', async () => {
    const open = new WalletGuard({ redis: dead(), logger, failMode: () => 'open' });
    expect(await open.reserve('w', 'r1', '1')).toEqual({ ok: true, reserved: false });
    const closed = new WalletGuard({ redis: dead(), logger, failMode: () => 'closed' });
    expect(await closed.reserve('w', 'r2', '1')).toMatchObject({ ok: false, unavailable: true });
  });

  it('open mode lets through only charges under the cap, and counts every request without a hold', async () => {
    let unreserved = 0;
    const open = new WalletGuard({
      redis: dead(),
      logger,
      failMode: () => 'open',
      failOpenMaxUsd: () => '0.50',
      onUnreserved: () => {
        unreserved++;
      },
    });
    expect(await open.reserve('w', 'r1', '0.5')).toEqual({ ok: true, reserved: false });
    expect(await open.reserve('w', 'r2', '0.50000001')).toMatchObject({
      ok: false,
      unavailable: true,
    });
    expect(unreserved).toBe(1);
    expect(open.stats).toMatchObject({ unreserved: 1, rejected: 1 });
  });

  it('without Valkey at all, a prepaid request is refused unless the operator chose open', async () => {
    const closed = new WalletGuard({ logger, failMode: () => 'closed' });
    expect(closed.enforcing).toBe(false);
    expect(await closed.reserve('w', 'r1', '1')).toMatchObject({ ok: false, unavailable: true });
    const open = new WalletGuard({ logger, failMode: () => 'open' });
    expect(await open.reserve('w', 'r2', '1')).toEqual({ ok: true, reserved: false });
  });
});

const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

describe.skipIf(!VALKEY_URL)('wallet reservations on real Valkey', () => {
  const conns: Redis[] = [];
  const conn = () => {
    const r = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: 1 });
    conns.push(r);
    return r;
  };
  afterAll(() => {
    for (const c of conns) c.disconnect();
  });
  const fund = async (redis: Redis, walletId: string, usd: string) => {
    await redis.del(walletKey(walletId), walletHoldsKey(walletId));
    await redis.hset(walletKey(walletId), 'balance', usdToUnits(usd), 'version', 1, 'held', 0);
  };

  it('concurrent requests from several replicas never reserve more than the balance', async () => {
    const admin = conn();
    const walletId = `w-${randomUUID()}`;
    await fund(admin, walletId, '1');
    const guards = [1, 2, 3].map(
      () => new WalletGuard({ redis: conn(), logger, failMode: () => 'open' }),
    );
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        (guards[i % 3] ?? guards[0])!.reserve(walletId, `req-${String(i)}`, '0.1'),
      ),
    );
    expect(results.filter((r) => r.ok).length).toBe(10);
    expect(await admin.hget(walletKey(walletId), 'held')).toBe(String(usdToUnits('1')));
    const rejected = results.find((r) => !r.ok);
    expect(rejected).toMatchObject({ ok: false, availableUsd: '0.00000000', neededUsd: '0.1' });
  });

  it('settle swaps the reservation for the real charge, or drops it when nothing is charged', async () => {
    const redis = conn();
    const walletId = `w-${randomUUID()}`;
    await fund(redis, walletId, '1');
    const guard = new WalletGuard({ redis, logger, failMode: () => 'open' });
    expect((await guard.reserve(walletId, 'a', '0.5')).ok).toBe(true);
    expect((await guard.reserve(walletId, 'b', '0.5')).ok).toBe(true);
    expect((await guard.reserve(walletId, 'c', '0.01')).ok).toBe(false);
    guard.settle(walletId, 'a', '0.02');
    guard.settle(walletId, 'b', '0');
    await new Promise((r) => setTimeout(r, 50));
    expect(await redis.hget(walletKey(walletId), 'held')).toBe(String(usdToUnits('0.02')));
    expect(await redis.hkeys(walletHoldsKey(walletId))).toEqual(['a']);
    expect((await guard.reserve(walletId, 'c', '0.9')).ok).toBe(true);
  });

  it('credit limited to some models is reserved only for requests on those models', async () => {
    const redis = conn();
    const walletId = `w-${randomUUID()}`;
    // 3 in the wallet: 1 plain and 2 in a package for model a and b (card 35.2).
    await fund(redis, walletId, '3');
    await redis.hset(
      walletKey(walletId),
      'grants',
      JSON.stringify([[usdToUnits('2'), 0, ['a', 'b']]]),
    );
    const guard = new WalletGuard({ redis, logger, failMode: () => 'open' });
    // Another model, a fallback outside the list, or no model at all: only the plain 1 counts.
    expect(await guard.reserve(walletId, 'other', '1.5', undefined, ['c'])).toMatchObject({
      ok: false,
      availableUsd: '1.00000000',
    });
    expect((await guard.reserve(walletId, 'mixed', '1.5', undefined, ['a', 'c'])).ok).toBe(false);
    expect((await guard.reserve(walletId, 'none', '1.5')).ok).toBe(false);
    expect((await guard.reserve(walletId, 'listed', '2.5', undefined, ['a', 'b'])).ok).toBe(true);
    // The package pays 2 of it and the plain credit 0.5: 0.5 plain is left for other models.
    expect(await guard.reserve(walletId, 'other-2', '0.6', undefined, ['c'])).toMatchObject({
      ok: false,
      availableUsd: '0.50000000',
    });
    expect((await guard.reserve(walletId, 'other-3', '0.5', undefined, ['c'])).ok).toBe(true);
    expect((await guard.reserve(walletId, 'other-4', '0.00000001', undefined, ['a'])).ok).toBe(
      false,
    );
  });

  it("a hold on one model's credit does not use up another model's credit", async () => {
    const redis = conn();
    const walletId = `w-${randomUUID()}`;
    // Nothing plain: 10 for model A and 10 for model C.
    await fund(redis, walletId, '20');
    await redis.hset(
      walletKey(walletId),
      'grants',
      JSON.stringify([
        [usdToUnits('10'), 0, ['A']],
        [usdToUnits('10'), 0, ['C']],
      ]),
    );
    const guard = new WalletGuard({ redis, logger, failMode: () => 'open' });
    expect((await guard.reserve(walletId, 'on-a', '10', undefined, ['A'])).ok).toBe(true);
    // The worker pays this one from grant(C): it is not refused for lack of credit.
    expect((await guard.reserve(walletId, 'on-c', '10', undefined, ['C'])).ok).toBe(true);
    // Every unit is now held: nothing more, whatever the model.
    for (const models of [['A'], ['C'], []])
      expect(
        await guard.reserve(walletId, `more-${models.join()}`, '0.00000001', undefined, models),
      ).toMatchObject({ ok: false, availableUsd: '0.00000000' });
    expect(await redis.hget(walletKey(walletId), 'held')).toBe(String(usdToUnits('20')));
    // A settled hold keeps its models: settling A's hold lower frees credit for model A only.
    guard.settle(walletId, 'on-a', '4');
    await expect
      .poll(() => redis.hget(walletKey(walletId), 'held'), { timeout: 5_000 })
      .toBe(String(usdToUnits('14')));
    expect((await guard.reserve(walletId, 'c-again', '0.01', undefined, ['C'])).ok).toBe(false);
    expect((await guard.reserve(walletId, 'a-again', '6', undefined, ['A'])).ok).toBe(true);
  });

  it('total holds never exceed the spendable credit, nor what each pool can pay', async () => {
    const redis = conn();
    const walletId = `w-${randomUUID()}`;
    const now = 1_800_000_000_000;
    // Plain 3, model packages, one dated grant and one already expired (it pays nobody).
    const grants: [number, number, string[]][] = [
      [usdToUnits('4'), 0, ['a']],
      [usdToUnits('2'), 0, ['a', 'b']],
      [usdToUnits('3'), 0, ['c']],
      [usdToUnits('1'), now + 60_000, []],
      [usdToUnits('5'), now - 1, []],
    ];
    const plain = usdToUnits('3');
    await fund(redis, walletId, '18');
    await redis.hset(walletKey(walletId), 'grants', JSON.stringify(grants));
    const guards = [1, 2, 3].map(
      () => new WalletGuard({ redis: conn(), logger, failMode: () => 'open', clock: () => now }),
    );
    // A fixed pseudo-random mix of model sets and amounts, from several replicas at once.
    const sets = [['a'], ['b'], ['c'], ['a', 'b'], ['a', 'c'], [], ['d']];
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
    const asks = Array.from({ length: 120 }, (_, i) => ({
      id: `r-${String(i)}`,
      models: sets[next() % sets.length] ?? [],
      units: 1 + (next() % 90_000_000),
    }));
    const results = await Promise.all(
      asks.map((a, i) =>
        (guards[i % 3] ?? guards[0])!.reserve(
          walletId,
          a.id,
          (a.units / 1e8).toFixed(8),
          undefined,
          a.models,
        ),
      ),
    );
    const holds = asks.filter((_, i) => results[i]?.ok);
    expect(holds.length).toBeGreaterThan(0);
    expect(holds.length).toBeLessThan(asks.length);
    const held = holds.reduce((sum, h) => sum + h.units, 0);
    expect(await redis.hget(walletKey(walletId), 'held')).toBe(String(held));
    // Spendable: everything but the expired grant.
    expect(held).toBeLessThanOrEqual(usdToUnits('13'));
    // Pools: plain (with the dated grant, which anybody may use) and the model packages. Hall's
    // condition: the holds that can only use a set of pools never exceed what those pools hold.
    const pools = [
      { units: plain + usdToUnits('1'), pays: () => true },
      { units: usdToUnits('4'), pays: (m: string[]) => m.length > 0 && m.every((x) => x === 'a') },
      {
        units: usdToUnits('2'),
        pays: (m: string[]) => m.length > 0 && m.every((x) => x === 'a' || x === 'b'),
      },
      { units: usdToUnits('3'), pays: (m: string[]) => m.length > 0 && m.every((x) => x === 'c') },
    ];
    for (let mask = 1; mask < 1 << pools.length; mask++) {
      const inside = pools.filter((_, i) => mask & (1 << i));
      const capacity = inside.reduce((sum, p) => sum + p.units, 0);
      const bound = holds
        .filter((h) => pools.every((p, i) => mask & (1 << i) || !p.pays(h.models)))
        .reduce((sum, h) => sum + h.units, 0);
      expect(bound).toBeLessThanOrEqual(capacity);
    }
  });

  it('expired credit is not reserved against, even before the worker has posted the expiry', async () => {
    const redis = conn();
    const walletId = `w-${randomUUID()}`;
    await fund(redis, walletId, '5');
    const expiresAt = 1_800_000_000_000;
    await redis.hset(
      walletKey(walletId),
      'grants',
      JSON.stringify([[usdToUnits('4'), expiresAt, []]]),
    );
    let now = expiresAt - 1;
    const guard = new WalletGuard({ redis, logger, failMode: () => 'open', clock: () => now });
    expect((await guard.reserve(walletId, 'before', '2')).ok).toBe(true);
    guard.settle(walletId, 'before', '0');
    await expect.poll(() => redis.hget(walletKey(walletId), 'held'), { timeout: 5_000 }).toBe('0');
    now = expiresAt;
    expect(await guard.reserve(walletId, 'after', '2')).toMatchObject({
      ok: false,
      availableUsd: '1.00000000',
    });
    expect((await guard.reserve(walletId, 'plain', '1')).ok).toBe(true);
  });

  it('a hold whose charge comes later leaves out credit that expires before then', async () => {
    const redis = conn();
    const walletId = `w-${randomUUID()}`;
    const now = 1_800_000_000_000;
    // 1 plain and 4 that expire in an hour.
    await fund(redis, walletId, '5');
    await redis.hset(
      walletKey(walletId),
      'grants',
      JSON.stringify([[usdToUnits('4'), now + 3_600_000, []]]),
    );
    const guard = new WalletGuard({ redis, logger, failMode: () => 'open', clock: () => now });
    // Charged within the hour: the grant pays.
    expect((await guard.reserve(walletId, 'soon', '2', 60_000, [], now + 60_000)).ok).toBe(true);
    guard.settle(walletId, 'soon', '0');
    await expect.poll(() => redis.hget(walletKey(walletId), 'held'), { timeout: 5_000 }).toBe('0');
    // A batch charged up to a day later: the grant will have expired, only the plain 1 counts.
    expect(
      await guard.reserve(walletId, 'batch', '2', 86_400_000, [], now + 86_400_000),
    ).toMatchObject({ ok: false, availableUsd: '1.00000000' });
    expect(
      (await guard.reserve(walletId, 'batch-1', '1', 86_400_000, [], now + 86_400_000)).ok,
    ).toBe(true);
  });

  it('an unknown wallet has no credit', async () => {
    const guard = new WalletGuard({ redis: conn(), logger, failMode: () => 'open' });
    expect(await guard.reserve(`missing-${randomUUID()}`, 'r', '0.01')).toMatchObject({
      ok: false,
      availableUsd: '0.00000000',
    });
  });

  it('end to end: an empty wallet gets 402 insufficient_credit, a funded one is served', async () => {
    const keyring = parseKeyring(generateKey());
    const pepper = 'p'.repeat(32);
    const KEY = 'dr-wallet-e2e-0001';
    const walletId = `w-${randomUUID()}`;
    const admin = conn();
    await fund(admin, walletId, '0');
    const mock = buildMock();
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    const mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const snapshot: ConfigSnapshotInput = {
      schemaVersion: 1,
      version: 1,
      generatedAt: new Date().toISOString(),
      providers: [
        {
          id: 'p',
          organizationId: 'org',
          slug: 'p',
          type: 'openai-compatible',
          name: 'p',
          baseUrl: `${mockRoot}/v1`,
          enabled: true,
          options: {},
          credentials: [
            { id: 'k', name: 'k', secret: encrypt(keyring, 'sk-x', 'k'), enabled: true },
          ],
        },
      ],
      models: [
        {
          id: 'm',
          organizationId: 'org',
          slug: 'm',
          providerId: 'p',
          upstreamModel: 'mock-small',
          enabled: true,
          pricing: { inputPerMTok: '10', outputPerMTok: '10' },
          capabilities: {},
        },
      ],
      combos: [],
      aliases: [],
      virtualKeys: [
        {
          id: 'vk',
          hash: hashApiKey(KEY, pepper),
          prefix: 'dr-wall',
          organizationId: 'org',
          teamId: null,
          projectId: 'prj',
          enabled: true,
          expiresAt: null,
          walletId,
        },
      ],
      settings: {},
    };
    const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-wallet-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
    const events: UsageEvent[] = [];
    const gw = buildGateway({
      logger,
      keyring,
      pepper,
      dataDir,
      emitUsage: (e) => events.push(e),
      limiterRedis: conn(),
    });
    await gw.start();
    await gw.app.listen({ port: 0, host: '127.0.0.1' });
    const ga = gw.app.server.address();
    const base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;
    const ask = () =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'm',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
    try {
      const empty = await ask();
      expect(empty.status).toBe(402);
      expect(await empty.json()).toMatchObject({
        error: { type: 'insufficient_quota', code: 'insufficient_credit' },
      });

      await fund(admin, walletId, '1');
      const ok = await ask();
      expect(ok.status).toBe(200);
      await ok.text();
      await new Promise((r) => setTimeout(r, 50));
      const event = events.at(-1);
      expect(event?.walletId).toBe(walletId);
      // The hold now carries the real charge, waiting for the worker to post the debit.
      const holds = await admin.hgetall(walletHoldsKey(walletId));
      expect(Object.keys(holds)).toEqual([event?.requestId]);
      expect(holds[event?.requestId ?? '']?.split(':')[0]).toBe(
        String(usdToUnits(event?.costUsd ?? '0')),
      );
    } finally {
      await gw.app.close();
      await mock.close();
    }
  });
});
