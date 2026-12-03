/**
 * Customer BYOK (card 35.8): the customer's own provider key serves its requests for a fee, with
 * optional fallback to the platform's capacity, and never serves anybody else's.
 * The wallet part runs with INTEGRATION_VALKEY_URL.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ConfigSnapshot,
  type ConfigSnapshotInput,
  type UsageEvent,
  usdToUnits,
} from '@dirouter/contracts';
import { walletHoldsKey, walletKey } from '@dirouter/contracts/wallet';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import type { Candidate, ExecuteResult, HealthRegistry, Router } from '@dirouter/routing';
import {
  createLogger,
  encrypt,
  generateKey,
  hashApiKey,
  parseKeyring,
  parseUsd,
} from '@dirouter/shared';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BudgetGuard, ScopedBudget } from './budget-guard.js';
import {
  byokFeeUnits,
  byokKeyOf,
  byokPlan,
  byokWorstCaseUnits,
  executeWithByok,
  outboundProxyFor,
  settleByokPlan,
} from './byok.js';
import { chargeUnits } from './pricing.js';
import { admitRequest } from './spend-guard.js';
import { buildGateway } from './server.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const PEPPER = 'p'.repeat(32);
const PLATFORM = 'org-platform';
const KEYS = {
  platform: 'dr-byok-platform-01',
  a: 'dr-byok-customer-a1',
  b: 'dr-byok-customer-b1',
  c: 'dr-byok-customer-c1',
  d: 'dr-byok-customer-d1',
  e: 'dr-byok-customer-e1',
} as const;
type Org = keyof typeof KEYS;
const orgId = (org: Org) => (org === 'platform' ? PLATFORM : `org-${org}`);
// What the mock sees in `authorization`.
const SECRET = {
  platform: 'sk-platform-capacity',
  platform2: 'sk-platform-second',
  a: 'sk-customer-a',
  e: 'sk-customer-e',
} as const;
const FEE = '5';

interface Harness {
  base: string;
  mockRoot: string;
  usage: UsageEvent[];
  snapshot: ConfigSnapshotInput;
  /** The platform's health registry, to make its providers unhealthy. */
  health: HealthRegistry;
  /** The platform's router of the current snapshot (stats and session pins). */
  router(): Router;
  close(): Promise<void>;
}

async function harness(
  options: {
    redis?: Redis;
    blockPrivateUpstreams?: boolean;
    wallets?: Partial<Record<Org, string>>;
    /** The platform's global outbound proxy (`settings.proxy`). */
    globalProxyUrl?: string;
    /** Turns the exact response cache on, with cached answers sold at this share of the price. */
    cacheMultiplier?: string;
    /** Sticky sessions on the `both` combo, keyed by `x-dirouter-session`. */
    sticky?: boolean;
    /** A daily dollar budget on every virtual key. */
    keyBudgetUsd?: string;
  } = {},
): Promise<Harness> {
  const mock = buildMock();
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const ma = mock.server.address();
  const mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
  const keyring = parseKeyring(generateKey());
  const provider = (id: string, secret: string) => ({
    id,
    organizationId: PLATFORM,
    slug: id,
    type: 'openai-compatible' as const,
    name: id,
    baseUrl: `${mockRoot}/v1`,
    enabled: true,
    options: {},
    credentials: [
      { id: `${id}-k`, name: 'k', secret: encrypt(keyring, secret, `${id}-k`), enabled: true },
    ],
  });
  const model = (slug: string, providerId: string, upstreamModel = 'mock-small') => ({
    id: `m-${slug}`,
    organizationId: PLATFORM,
    slug,
    providerId,
    upstreamModel,
    enabled: true,
    pricing: { inputPerMTok: '10', outputPerMTok: '30' },
    capabilities: { embeddings: true },
    public: true,
    sale: { multiplier: '1.5', cacheMultiplier: options.cacheMultiplier ?? '0' },
  });
  const customerKey = (
    id: string,
    org: Org,
    providerId: string,
    secret: string,
    extra: { fallback?: boolean; baseUrl?: string } = {},
  ) => ({
    id,
    organizationId: orgId(org),
    providerId,
    secret: encrypt(keyring, secret, id),
    ...extra,
  });
  const snapshot: ConfigSnapshotInput = {
    schemaVersion: 1,
    version: 1,
    generatedAt: new Date().toISOString(),
    platformOrganizationId: PLATFORM,
    providers: [provider('plat', SECRET.platform), provider('plat2', SECRET.platform2)],
    models: [model('fast', 'plat'), model('second', 'plat2'), model('embed', 'plat', 'mock-embed')],
    combos: [
      {
        id: 'cmb',
        organizationId: PLATFORM,
        slug: 'both',
        strategy: 'priority',
        ...(options.sticky ? { sticky: true } : {}),
        targets: [
          { modelId: 'm-fast', order: 0 },
          { modelId: 'm-second', order: 1 },
        ],
        public: true,
      },
    ],
    aliases: [],
    virtualKeys: (Object.keys(KEYS) as Org[]).map((org) => ({
      id: `vk-${org}`,
      hash: hashApiKey(KEYS[org], PEPPER),
      prefix: `vk-${org}`,
      organizationId: orgId(org),
      teamId: null,
      projectId: `prj-${org}`,
      enabled: true,
      expiresAt: null,
      ...(org === 'a' ? { priceMultiplier: '0.8' } : {}),
      ...(options.wallets?.[org] ? { walletId: options.wallets[org] } : {}),
      ...(options.keyBudgetUsd
        ? {
            budgets: [
              { id: `kb-${org}-${randomUUID()}`, period: 'daily', limitUsd: options.keyBudgetUsd },
            ],
          }
        : {}),
    })),
    settings: {
      ...(options.globalProxyUrl ? { proxy: { url: options.globalProxyUrl } } : {}),
      ...(options.cacheMultiplier ? { cache: { exact: { enabled: true, ttlSeconds: 60 } } } : {}),
      ...(options.sticky ? { sessionAffinity: { enabled: true } } : {}),
    },
    byok: {
      feePercent: FEE,
      keys: [
        // A: a working key, no fallback.
        customerKey('cpk-a', 'a', 'plat', SECRET.a),
        // B: a key the provider refuses, no fallback.
        customerKey('cpk-b', 'b', 'plat', 'mock:status=401'),
        // C: a key that fails upstream, with fallback to the platform.
        customerKey('cpk-c', 'c', 'plat', 'mock:status=500', { fallback: true }),
        // D: its own endpoint on a private address.
        customerKey('cpk-d', 'd', 'plat', 'sk-customer-d', { baseUrl: `${mockRoot}/v1` }),
        // E: a working key for the second provider only.
        customerKey('cpk-e', 'e', 'plat2', SECRET.e),
      ],
    },
  };
  const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-byok-'));
  await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
  const usage: UsageEvent[] = [];
  const gw = buildGateway({
    logger,
    keyring,
    pepper: PEPPER,
    dataDir,
    emitUsage: (e) => usage.push(e),
    ...(options.redis ? { limiterRedis: options.redis } : {}),
    ...(options.blockPrivateUpstreams ? { blockPrivateUpstreams: true } : {}),
  });
  await gw.start();
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const ga = gw.app.server.address();
  return {
    base: `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`,
    mockRoot,
    usage,
    snapshot,
    health: gw.health,
    router() {
      const router = gw.store.current?.router;
      if (!router) throw new Error('no snapshot');
      return router;
    },
    async close() {
      await gw.app.close();
      await mock.close();
    },
  };
}

const ask = (h: Harness, org: Org, body: Record<string, unknown>, path = '/v1/chat/completions') =>
  fetch(`${h.base}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${KEYS[org]}`,
      'content-type': 'application/json',
      'x-dirouter-cost': 'true',
    },
    body: JSON.stringify(body),
  });
const chat = (model = 'fast') => ({
  model,
  max_tokens: 50,
  messages: [{ role: 'user', content: 'whose key answers this?' }],
});
const eventOf = async (h: Harness, requestId: string | null): Promise<UsageEvent> => {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const event = h.usage.find((e) => e.requestId === requestId);
    if (event) return event;
    if (Date.now() > deadline) throw new Error(`no usage event for ${String(requestId)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
/** How often the mock was called with each provider key since the last reset. */
const calls = async (h: Harness): Promise<Record<string, number>> => {
  const stats = (await (await fetch(`${h.mockRoot}/__mock/stats`)).json()) as {
    byKey: Record<string, number>;
  };
  return Object.fromEntries(
    Object.entries(stats.byKey).map(([key, n]) => [key.replace(/^Bearer /, ''), n]),
  );
};
const reset = (h: Harness) => fetch(`${h.mockRoot}/__mock/reset`, { method: 'POST' });
/** The normal sale price of an event's usage for its organization, in USD units. */
const normalPrice = (event: UsageEvent, groupMultiplier?: string) =>
  chargeUnits(
    event.usage,
    {
      pricing: { inputPerMTok: '10', outputPerMTok: '30' },
      sale: { multiplier: '1.5', cacheMultiplier: '0' },
    },
    { groupMultiplier },
  );

describe('customer BYOK on the request path', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("a request served by the customer's own key is charged the fee only", async () => {
    await reset(h);
    const res = await ask(h, 'a', chat());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-byok')).toBe('true');
    expect(res.headers.get('x-dirouter-provider')).toBe('plat');
    const body = (await res.json()) as { usage: { cost_usd: string } };
    const event = await eventOf(h, res.headers.get('x-request-id'));

    // The provider was called with the customer's key, never with the platform's.
    expect(await calls(h)).toEqual({ [SECRET.a]: 1 });
    expect(event).toMatchObject({
      status: 'success',
      organizationId: 'org-a',
      providerId: 'plat',
      credentialId: 'cpk-a',
      byok: { keyId: 'cpk-a', feePercent: FEE },
      // The platform bought nothing.
      costUsd: '0',
    });
    // 5% of what this customer (group multiplier 0.8) would have paid at the sale price.
    const normal = normalPrice(event, '0.8');
    expect(normal).toBeGreaterThan(0n);
    expect(parseUsd(event.chargeUsd ?? '0')).toBe(byokFeeUnits(normal, FEE));
    expect(parseUsd(event.chargeUsd ?? '0') * 20n).toBe(normal);
    // The cost told to the client is that fee.
    expect(body.usage.cost_usd).toBe(event.chargeUsd);
  });

  it('streams and embeddings are served by the customer key for the fee as well', async () => {
    await reset(h);
    const stream = await ask(h, 'a', { ...chat(), stream: true });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('x-dirouter-byok')).toBe('true');
    await stream.text();
    const streamed = await eventOf(h, stream.headers.get('x-request-id'));
    expect(streamed.byok?.keyId).toBe('cpk-a');
    expect(streamed.costUsd).toBe('0');
    expect(parseUsd(streamed.chargeUsd ?? '0')).toBe(
      byokFeeUnits(normalPrice(streamed, '0.8'), FEE),
    );

    const embed = await ask(h, 'a', { model: 'embed', input: 'mine' }, '/v1/embeddings');
    expect(embed.status).toBe(200);
    expect(embed.headers.get('x-dirouter-byok')).toBe('true');
    await embed.text();
    const embedded = await eventOf(h, embed.headers.get('x-request-id'));
    expect(embedded).toMatchObject({ costUsd: '0', byok: { keyId: 'cpk-a', feePercent: FEE } });
    expect(embed.headers.get('x-dirouter-cost')).toBe(embedded.chargeUsd);
    expect(parseUsd(embedded.chargeUsd ?? '0')).toBe(
      byokFeeUnits(normalPrice(embedded, '0.8'), FEE),
    );
    expect(await calls(h)).toEqual({ [SECRET.a]: 2 });
  });

  it('with fallback off, a failing customer key never reaches the platform capacity', async () => {
    await reset(h);
    for (const body of [chat(), { ...chat(), stream: true }]) {
      const res = await ask(h, 'b', body);
      // The failure of the customer's own key is the answer (an upstream auth failure is a 502).
      expect(res.status).toBe(502);
      expect(res.headers.get('x-dirouter-byok')).toBeNull();
      await res.text();
      const event = await eventOf(h, res.headers.get('x-request-id'));
      expect(event).toMatchObject({ status: 'error', costUsd: '0', chargeUsd: '0.00000000' });
      expect(event.byok).toBeUndefined();
      // Every attempt of the request used the customer key.
      expect(event.attempts.length).toBeGreaterThan(0);
      expect(event.attempts.every((a) => a.credentialId === 'cpk-b')).toBe(true);
    }
    const embed = await ask(h, 'b', { model: 'embed', input: 'x' }, '/v1/embeddings');
    expect(embed.status).toBe(502);
    await embed.text();
    // The platform's credential was not called once.
    const seen = await calls(h);
    expect(seen[SECRET.platform]).toBeUndefined();
    expect(Object.keys(seen)).toEqual(['mock:status=401']);
  });

  it('with fallback on, the platform serves the request at the normal price', async () => {
    await reset(h);
    const res = await ask(h, 'c', chat());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-byok')).toBeNull();
    const body = (await res.json()) as { usage: { cost_usd: string } };
    const event = await eventOf(h, res.headers.get('x-request-id'));
    expect(event.byok).toBeUndefined();
    expect(event.credentialId).toBe('plat-k');
    expect(parseUsd(event.costUsd)).toBeGreaterThan(0n);
    expect(parseUsd(event.chargeUsd ?? '0')).toBe(normalPrice(event));
    expect(body.usage.cost_usd).toBe(event.chargeUsd);
    // The attempts tell the whole story: the customer key first, then the platform credential.
    expect(event.attempts.map((a) => [a.credentialId, a.outcome])).toEqual([
      ...event.attempts.slice(0, -1).map(() => ['cpk-c', 'error']),
      ['plat-k', 'success'],
    ]);
    expect(event.attempts.length).toBeGreaterThan(1);
    const seen = await calls(h);
    expect(seen[SECRET.platform]).toBe(1);
  });

  it("one customer's key is never used for another customer or for the platform", async () => {
    await reset(h);
    const served: Record<string, string | null>[] = [];
    // Every organization asks for the same models, several times and on every path.
    for (let round = 0; round < 3; round++)
      for (const org of ['platform', 'a', 'e', 'c', 'd'] as const)
        for (const request of [
          () => ask(h, org, chat('fast')),
          () => ask(h, org, chat('second')),
          () => ask(h, org, { ...chat('both'), stream: true }),
          () => ask(h, org, { model: 'embed', input: 'x' }, '/v1/embeddings'),
        ]) {
          const res = await request();
          await res.text();
          const event = await eventOf(h, res.headers.get('x-request-id'));
          served.push({ org: event.organizationId, credential: event.credentialId });
          for (const attempt of event.attempts)
            served.push({ org: event.organizationId, credential: attempt.credentialId });
        }
    // A customer key appears only on requests of the organization that owns it.
    const owner: Record<string, string> = {
      'cpk-a': 'org-a',
      'cpk-b': 'org-b',
      'cpk-c': 'org-c',
      'cpk-d': 'org-d',
      'cpk-e': 'org-e',
    };
    const customerKeyUses = served.filter((s) => s.credential?.startsWith('cpk-'));
    expect(customerKeyUses.length).toBeGreaterThan(0);
    for (const use of customerKeyUses) expect(owner[use.credential ?? '']).toBe(use.org);
    // The platform's own requests never touch a customer key.
    expect(
      served.filter((s) => s.org === PLATFORM).every((s) => !s.credential?.startsWith('cpk-')),
    ).toBe(true);

    // And at the provider: A's secret answered only A's calls on `plat` (fast, the combo's first
    // target and embeddings: 3 per round), E's only E's calls on `plat2` (second, and the combo,
    // where E's own key goes before the platform's first target: 2 per round).
    const seen = await calls(h);
    expect(seen[SECRET.a]).toBe(9);
    expect(seen[SECRET.e]).toBe(6);
    const aEvents = h.usage.filter((e) => e.byok?.keyId === 'cpk-a');
    const eEvents = h.usage.filter((e) => e.byok?.keyId === 'cpk-e');
    expect(aEvents.every((e) => e.organizationId === 'org-a')).toBe(true);
    expect(eEvents.every((e) => e.organizationId === 'org-e')).toBe(true);
  });

  it('builds twins only from the keys of the calling organization, for every organization', () => {
    const snapshot = ConfigSnapshot.parse(h.snapshot);
    const candidates: Candidate[] = snapshot.models.flatMap((model) => {
      const provider = snapshot.providers.find((p) => p.id === model.providerId);
      return provider
        ? provider.credentials.map((credential) => ({ model, provider, credential }))
        : [];
    });
    const keys = snapshot.byok?.keys ?? [];
    for (const org of [PLATFORM, 'org-a', 'org-b', 'org-c', 'org-d', 'org-e', 'org-unknown']) {
      const plan = byokPlan(snapshot, { organizationId: org }, candidates);
      const own = keys.filter((k) => k.organizationId === org);
      expect(plan === undefined).toBe(own.length === 0);
      for (const twin of plan?.candidates ?? []) {
        const key = byokKeyOf(twin);
        expect(key?.organizationId).toBe(org);
        expect(twin.credential.id).toBe(key?.id);
        expect(twin.credential.secret).toBe(key?.secret);
        expect(twin.provider.id).toBe(key?.providerId);
        // No platform secret travels with a twin.
        expect(twin.provider.credentials).toEqual([twin.credential]);
      }
      // The platform's candidates are not twins.
      expect(candidates.every((c) => byokKeyOf(c) === undefined)).toBe(true);
    }
    // A snapshot without BYOK has no plan for anyone.
    const off = ConfigSnapshot.parse({ ...h.snapshot, byok: undefined });
    expect(byokPlan(off, { organizationId: 'org-a' }, candidates)).toBeUndefined();
  });
});

describe("customer keys stay out of the platform's routing statistics", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness({ sticky: true });
  });
  afterAll(async () => {
    await h.close();
  });

  it("a request served by a customer key adds nothing to the model's latency and volume", async () => {
    const own = await ask(h, 'a', chat());
    expect(own.status).toBe(200);
    expect(own.headers.get('x-dirouter-byok')).toBe('true');
    await own.text();
    expect(h.router().stats.snapshot('m-fast')).toEqual({ recentRequests: 0, inFlight: 0 });
    // The platform's own traffic is counted as before.
    const platform = await ask(h, 'platform', chat());
    expect(platform.status).toBe(200);
    await platform.text();
    const stats = h.router().stats.snapshot('m-fast');
    expect(stats.recentRequests).toBe(1);
    expect(stats.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("a sticky session served by a customer key pins the model, never the customer's key", async () => {
    const res = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYS.a}`,
        'content-type': 'application/json',
        'x-dirouter-session': 'conv-1',
      },
      body: JSON.stringify(chat('both')),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-byok')).toBe('true');
    await res.text();
    // The pin is per virtual key (so per organization) and holds the model only.
    expect(h.router().sessionModel('cmb', 'vk-a:conv-1')).toBe('m-fast');
    expect(h.router().sessionCredential('cmb', 'vk-a:conv-1')).toBeUndefined();
  });
});

describe('BYOK does not depend on the health and budgets of the platform', () => {
  let h: Harness;
  const openBreaker = (providerId: string) => {
    for (let i = 0; i < 20; i++) h.health.providerBreaker(providerId).record(false);
    expect(h.health.providerBreaker(providerId).allow()).toBe(false);
  };
  beforeAll(async () => {
    h = await harness();
    // The platform's own account at `plat` is failing; nothing is wrong with the provider for a
    // customer that calls it with its own key.
    openBreaker('plat');
  });
  afterAll(async () => {
    await h.close();
  });

  it('the platform itself cannot serve the model while its breaker is open', async () => {
    await reset(h);
    const res = await ask(h, 'platform', chat());
    expect(res.status).toBe(503);
    await res.text();
    expect(await calls(h)).toEqual({});
  });

  it("the customer's own key still serves chat, streams and embeddings, for the fee", async () => {
    await reset(h);
    for (const request of [
      () => ask(h, 'a', chat()),
      () => ask(h, 'a', { ...chat(), stream: true }),
      () => ask(h, 'a', { model: 'embed', input: 'mine' }, '/v1/embeddings'),
    ]) {
      const res = await request();
      expect(res.status).toBe(200);
      expect(res.headers.get('x-dirouter-byok')).toBe('true');
      await res.text();
      const event = await eventOf(h, res.headers.get('x-request-id'));
      expect(event).toMatchObject({
        status: 'success',
        providerId: 'plat',
        credentialId: 'cpk-a',
        costUsd: '0',
        byok: { keyId: 'cpk-a', feePercent: FEE },
      });
      expect(parseUsd(event.chargeUsd ?? '0')).toBe(byokFeeUnits(normalPrice(event, '0.8'), FEE));
    }
    expect(await calls(h)).toEqual({ [SECRET.a]: 3 });
  });

  it('with fallback off, a combo is not served by another platform provider at full price', async () => {
    await reset(h);
    // `both` is plat then plat2. A has a key for plat only and no fallback: before, the open
    // breaker removed plat from the route and the platform's plat2 answered at the sale price.
    const res = await ask(h, 'a', chat('both'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-byok')).toBe('true');
    expect(res.headers.get('x-dirouter-provider')).toBe('plat');
    await res.text();
    const event = await eventOf(h, res.headers.get('x-request-id'));
    expect(event.byok?.keyId).toBe('cpk-a');
    expect(event.attempts.every((a) => a.credentialId === 'cpk-a')).toBe(true);
    const seen = await calls(h);
    expect(seen[SECRET.platform2]).toBeUndefined();
    expect(seen).toEqual({ [SECRET.a]: 1 });
  });

  it('with fallback off, a failing customer key is the answer and no platform credential runs', async () => {
    await reset(h);
    for (const request of [
      () => ask(h, 'b', chat('both')),
      () => ask(h, 'b', { model: 'embed', input: 'x' }, '/v1/embeddings'),
    ]) {
      const res = await request();
      expect(res.status).toBe(502);
      await res.text();
    }
    expect(Object.keys(await calls(h))).toEqual(['mock:status=401']);
  });

  it('with fallback on and no healthy platform provider, the customer error is the answer', async () => {
    await reset(h);
    const res = await ask(h, 'c', chat());
    // C's key fails with a 500 upstream; the platform has nothing of its own to fall back to.
    expect(res.status).toBe(502);
    await res.text();
    const event = await eventOf(h, res.headers.get('x-request-id'));
    expect(event.status).toBe('error');
    expect(event.attempts.length).toBeGreaterThan(0);
    expect(event.attempts.every((a) => a.credentialId === 'cpk-c')).toBe(true);
    expect((await calls(h))[SECRET.platform]).toBeUndefined();
  });
});

describe('BYOK and the budgets of the platform account', () => {
  const snapshot = (h: Harness) => {
    const parsed = ConfigSnapshot.parse(h.snapshot);
    return {
      ...parsed,
      providers: parsed.providers.map((p) =>
        p.id === 'plat'
          ? {
              ...p,
              budgets: [
                {
                  id: 'plat-budget',
                  period: 'monthly' as const,
                  limitUsd: '1',
                  alertThresholds: [],
                },
              ],
            }
          : p,
      ),
    };
  };
  /** A budget guard in which the platform's account budget on `plat` is used up. */
  const usedUp = () => {
    const recorded: ScopedBudget[][] = [];
    const guard = {
      check: (budgets: ScopedBudget[]) =>
        Promise.resolve({
          ok: true as const,
          exhausted: budgets
            .filter((b) => b.scope === 'provider_account')
            .map((budget) => ({ budget, resetAt: new Date(Date.now() + 60_000) })),
        }),
      record: (budgets: ScopedBudget[]) => void recorded.push(budgets),
    } as unknown as BudgetGuard;
    return { guard, recorded };
  };
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("a used-up platform provider budget leaves the customer's own target in the route", async () => {
    const snap = snapshot(h);
    const key = snap.virtualKeys.find((k) => k.id === 'vk-a');
    const model = snap.models.find((m) => m.id === 'm-fast');
    const provider = snap.providers.find((p) => p.id === 'plat');
    if (!key || !model || !provider) throw new Error('fixture');
    const platform: Candidate[] = provider.credentials.map((credential) => ({
      model,
      provider,
      credential,
    }));
    const own = byokPlan(snap, key, platform)?.candidates ?? [];
    expect(own).toHaveLength(1);
    // The twin does not carry the platform's account budgets.
    expect(own[0]?.provider.budgets).toBeUndefined();

    const input = {
      config: { snapshot: snap },
      key,
      candidates: platform,
      requested: 'fast',
      estimatedTokens: 10,
      requestId: 'r1',
    };
    // Without a key of its own the request is refused: the platform's budget is used up.
    const refused = await admitRequest({ budgets: usedUp().guard }, input);
    expect(refused.ok).toBe(false);

    const { guard, recorded } = usedUp();
    const admitted = await admitRequest({ budgets: guard }, { ...input, own });
    if (!admitted.ok) throw new Error('not admitted');
    expect(admitted.candidates).toEqual([]);
    expect(admitted.own).toEqual(own);
    // Served by the customer's key: the platform's account budget is not counted either.
    admitted.finish({ tokens: 10, costUsd: '0', candidate: own[0] });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.some((b) => b.scope === 'provider_account')).toBe(false);
  });
});

describe('BYOK endpoints under the SSRF guard', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness({ blockPrivateUpstreams: true });
  });
  afterAll(async () => {
    await h.close();
    // The guard is process-wide; leave it off for the suites that follow.
    const off = await harness();
    await off.close();
  });

  it("a customer's own endpoint on a private address is refused at connect", async () => {
    await reset(h);
    // D's key points at a loopback address (the mock). The platform may use private addresses
    // for its own providers; a customer's endpoint may not.
    const res = await ask(h, 'd', chat());
    expect(res.status).toBeGreaterThanOrEqual(500);
    await res.text();
    const event = await eventOf(h, res.headers.get('x-request-id'));
    expect(event.status).toBe('error');
    expect(event.attempts.every((a) => a.credentialId === 'cpk-d')).toBe(true);
    // Nothing was sent: neither with the customer's key nor, without fallback, the platform's.
    expect(await calls(h)).toEqual({});
    // The platform's own provider on the same private address still works for others.
    const ok = await ask(h, 'platform', chat());
    expect(ok.status).toBe(200);
    await ok.text();
    expect(await calls(h)).toEqual({ [SECRET.platform]: 1 });
  });
});

describe("BYOK endpoints and the platform's outbound proxy", () => {
  // A proxy that only records what it is asked to reach, and reaches nothing.
  const asked: string[] = [];
  const proxy = createServer((req, res) => {
    asked.push(req.url ?? '');
    res.writeHead(502).end();
  });
  proxy.on('connect', (req, socket) => {
    asked.push(req.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  let h: Harness;
  beforeAll(async () => {
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const a = proxy.address();
    h = await harness({
      globalProxyUrl: `http://127.0.0.1:${String(typeof a === 'object' && a ? a.port : 0)}`,
    });
  });
  afterAll(async () => {
    await h.close();
    proxy.closeAllConnections();
    await new Promise((r) => proxy.close(r));
  });

  it("a customer's own endpoint is never reached through the global proxy", async () => {
    await reset(h);
    asked.length = 0;
    // The platform's own traffic leaves through the global proxy (which reaches nothing here).
    const viaProxy = await ask(h, 'platform', chat());
    expect(viaProxy.status).toBeGreaterThanOrEqual(500);
    await viaProxy.text();
    expect(asked.length).toBeGreaterThan(0);

    asked.length = 0;
    // D's key has its own endpoint: called directly, for chat and embeddings.
    for (const request of [
      () => ask(h, 'd', chat()),
      () => ask(h, 'd', { model: 'embed', input: 'x' }, '/v1/embeddings'),
    ]) {
      const res = await request();
      expect(res.status).toBe(200);
      expect(res.headers.get('x-dirouter-byok')).toBe('true');
      await res.text();
    }
    expect(asked).toEqual([]);
    expect(await calls(h)).toEqual({ 'sk-customer-d': 2 });
  });

  it('only a twin with its own endpoint leaves the proxies out', () => {
    const snapshot = ConfigSnapshot.parse(h.snapshot);
    const model = snapshot.models.find((m) => m.id === 'm-fast');
    const provider = snapshot.providers.find((p) => p.id === 'plat');
    const credential = provider?.credentials[0];
    if (!model || !provider || !credential) throw new Error('fixture');
    const platform: Candidate = {
      model,
      provider: { ...provider, proxy: { url: 'http://provider-proxy.test:1' } },
      credential,
    };
    const global = 'http://global-proxy.test:1';
    expect(outboundProxyFor(platform, global)).toBe('http://provider-proxy.test:1');
    expect(outboundProxyFor({ ...platform, provider }, global)).toBe(global);
    // A's key calls the platform's endpoint: the way the platform reaches that endpoint.
    const [onPlatformEndpoint] = byokPlan(snapshot, { organizationId: 'org-a' }, [platform])
      ?.candidates ?? [undefined];
    if (!onPlatformEndpoint) throw new Error('no twin');
    expect(outboundProxyFor(onPlatformEndpoint, global)).toBe('http://provider-proxy.test:1');
    // D's key has its own endpoint: no proxy of the platform at all.
    const [ownEndpoint] = byokPlan(snapshot, { organizationId: 'org-d' }, [platform])
      ?.candidates ?? [undefined];
    if (!ownEndpoint) throw new Error('no twin');
    expect(ownEndpoint.provider.proxy).toBeUndefined();
    expect(outboundProxyFor(ownEndpoint, global)).toBeUndefined();
  });
});

describe("a twin carries none of the platform's credentials", () => {
  it('drops every credential-like provider option and keeps the others', () => {
    const snapshot = {
      byok: {
        feePercent: FEE,
        keys: [
          {
            id: 'cpk-x',
            organizationId: 'org-x',
            providerId: 'bedrock',
            secret: 'enc',
            fallback: false,
          },
        ],
      },
    } as unknown as ConfigSnapshot;
    const options = {
      // Credentials of the platform's own account: never with the customer's key.
      sessionToken: 'platform-session-token',
      headers: { 'x-api-key': 'platform-header-secret' },
      apiKey: 'platform-api-key',
      api_key: 'platform-api-key',
      accessKeyId: 'AKIAPLATFORM',
      secretAccessKey: 'platform-secret',
      clientSecret: 'platform-client-secret',
      password: 'platform-password',
      authorization: 'Bearer platform',
      authToken: 'platform-auth-token',
      cookie: 'session=platform',
      privateKey: 'platform-private-key',
      // How the provider is reached: kept.
      region: 'us-east-1',
      preset: 'openai',
      apiVersion: '2024-10-21',
      authMode: 'api-key',
      maxTokensField: 'max_completion_tokens',
      supportsStreamOptions: false,
      structuredOutput: 'tool',
    };
    const platform = {
      model: { id: 'm-x' },
      provider: {
        id: 'bedrock',
        organizationId: PLATFORM,
        type: 'bedrock',
        baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        options,
        credentials: [],
      },
      credential: { id: 'platform-cred', headers: {} },
    } as unknown as Candidate;
    const [twin] = byokPlan(snapshot, { organizationId: 'org-x' }, [platform])?.candidates ?? [];
    if (!twin) throw new Error('no twin');
    expect(twin.provider.options).toEqual({
      region: 'us-east-1',
      preset: 'openai',
      apiVersion: '2024-10-21',
      authMode: 'api-key',
      maxTokensField: 'max_completion_tokens',
      supportsStreamOptions: false,
      structuredOutput: 'tool',
    });
    expect(JSON.stringify(twin)).not.toMatch(/platform-|AKIAPLATFORM/);
    // The platform's own candidate is untouched.
    expect(platform.provider.options.sessionToken).toBe('platform-session-token');
  });
});

describe('BYOK execution order', () => {
  const candidate = { model: { id: 'm' } } as Candidate;
  const plan = (fallback: boolean, platform = fallback) => ({
    candidates: [candidate],
    fallback,
    platform,
    feePercent: FEE,
  });
  const ok: ExecuteResult<string> = { ok: true, value: 'own', candidate, attempts: [] };
  const failed = (
    errorClass: 'auth' | 'bad_request' | 'server' | 'content_filter',
    reason: 'exhausted' | 'committed' | 'aborted' | 'deadline' | 'no_fallback' = 'exhausted',
  ): ExecuteResult<string> => ({
    ok: false,
    reason,
    error: {
      class: errorClass,
      retryable: false,
      fallbackAllowed: errorClass !== 'bad_request' && errorClass !== 'content_filter',
      message: errorClass,
    },
    attempts: [
      {
        providerId: 'p',
        modelId: 'm',
        credentialId: 'cpk',
        attempt: 1,
        outcome: 'error',
        startedAt: 0,
        latencyMs: 1,
      },
    ],
  });
  const platform = (): Promise<ExecuteResult<string>> =>
    Promise.resolve({ ok: true, value: 'platform', candidate, attempts: [] });
  const run = async (
    p: ReturnType<typeof plan> | undefined,
    own: ExecuteResult<string>,
  ): Promise<{ value: string | undefined; platformCalled: boolean; attempts: number }> => {
    let platformCalled = false;
    const result = await executeWithByok(
      p,
      () => Promise.resolve(own),
      () => {
        platformCalled = true;
        return platform();
      },
    );
    return {
      value: result.ok ? result.value : undefined,
      platformCalled,
      attempts: result.attempts.length,
    };
  };

  it('without a plan the platform route runs as before', async () => {
    expect(await run(undefined, ok)).toEqual({
      value: 'platform',
      platformCalled: true,
      attempts: 0,
    });
  });

  it('a served customer key ends the request', async () => {
    expect(await run(plan(true), ok)).toMatchObject({ value: 'own', platformCalled: false });
  });

  it('fallback off: no failure of the customer key calls the platform', async () => {
    for (const result of [failed('auth'), failed('server'), failed('bad_request')])
      expect(await run(plan(false), result)).toMatchObject({
        value: undefined,
        platformCalled: false,
      });
  });

  it('fallback on: the platform takes over failures it could do better on, and keeps the attempts', async () => {
    for (const result of [failed('auth'), failed('server'), failed('server', 'no_fallback')])
      expect(await run(plan(true), result)).toEqual({
        value: 'platform',
        platformCalled: true,
        attempts: 1,
      });
  });

  it('fallback on: a refused request, a started answer and a gone client are not sent again', async () => {
    for (const result of [
      failed('bad_request'),
      failed('content_filter'),
      failed('server', 'committed'),
      failed('server', 'aborted'),
      failed('server', 'deadline'),
    ])
      expect(await run(plan(true), result)).toMatchObject({
        value: undefined,
        platformCalled: false,
      });
  });

  it('fallback on, but the platform has no candidate of its own: the customer error is the answer', async () => {
    for (const result of [failed('auth'), failed('server')])
      expect(await run(plan(true, false), result)).toMatchObject({
        value: undefined,
        platformCalled: false,
        attempts: 1,
      });
  });

  it('the plan falls back only while the platform has a candidate left', () => {
    const twin = { model: { id: 'm' } } as Candidate;
    const base = { candidates: [twin], fallback: true, platform: true, feePercent: FEE };
    expect(settleByokPlan(base, [twin], [candidate])?.platform).toBe(true);
    expect(settleByokPlan(base, [twin], [])?.platform).toBe(false);
    expect(settleByokPlan({ ...base, fallback: false }, [twin], [candidate])?.platform).toBe(false);
    // No target of the customer's own left: there is no BYOK plan to run.
    expect(settleByokPlan(base, [], [candidate])).toBeUndefined();
    expect(settleByokPlan(undefined, [twin], [candidate])).toBeUndefined();
  });

  it('reserves the fee on the own targets, or the platform price while it may still serve', () => {
    const own = parseUsd('2');
    const platformPrice = parseUsd('1');
    const base = { candidates: [candidate], fallback: true, platform: true, feePercent: FEE };
    expect(byokWorstCaseUnits(base, own, platformPrice)).toBe(platformPrice);
    expect(byokWorstCaseUnits({ ...base, platform: false }, own, platformPrice)).toBe(
      parseUsd('0.1'),
    );
    expect(byokWorstCaseUnits({ ...base, feePercent: '100' }, own, platformPrice)).toBe(own);
  });

  it('the fee is a percentage of the price, rounded half up', () => {
    expect(byokFeeUnits(parseUsd('1'), '5')).toBe(parseUsd('0.05'));
    expect(byokFeeUnits(parseUsd('0.00000010'), '5')).toBe(1n);
    expect(byokFeeUnits(parseUsd('0.00000009'), '5')).toBe(0n);
    expect(byokFeeUnits(parseUsd('2'), '0')).toBe(0n);
    expect(byokFeeUnits(parseUsd('2'), '12.5')).toBe(parseUsd('0.25'));
    expect(byokFeeUnits(parseUsd('2'), '100')).toBe(parseUsd('2'));
  });
});

const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

describe.skipIf(!VALKEY_URL)('BYOK and the prepaid wallet on real Valkey', () => {
  const conns: Redis[] = [];
  const conn = () => {
    const r = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: 1 });
    conns.push(r);
    return r;
  };
  const wallets = { a: `w-${randomUUID()}`, c: `w-${randomUUID()}` };
  let h: Harness;
  let admin: Redis;
  const fund = async (walletId: string, usd: string) => {
    await admin.del(walletKey(walletId), walletHoldsKey(walletId));
    await admin.hset(walletKey(walletId), 'balance', usdToUnits(usd), 'version', 1, 'held', 0);
  };
  /** The wallet's hold for a request, once the gateway has settled it. */
  const settled = async (walletId: string, requestId: string, units: number) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const hold = (await admin.hget(walletHoldsKey(walletId), requestId))?.split(':')[0];
      if (hold === String(units)) return hold;
      if (Date.now() > deadline) return hold;
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeAll(async () => {
    admin = conn();
    h = await harness({ redis: conn(), wallets });
  });
  afterAll(async () => {
    await h.close();
    for (const c of conns) c.disconnect();
  });

  it('a BYOK request takes only the fee from the wallet', async () => {
    await fund(wallets.a, '1');
    const res = await ask(h, 'a', chat());
    expect(res.status).toBe(200);
    await res.text();
    const event = await eventOf(h, res.headers.get('x-request-id'));
    expect(event.walletId).toBe(wallets.a);
    expect(event.byok?.keyId).toBe('cpk-a');
    const fee = usdToUnits(event.chargeUsd ?? '0');
    expect(BigInt(fee)).toBe(byokFeeUnits(normalPrice(event, '0.8'), FEE));
    // The wallet holds exactly the fee for this request (the worker turns the hold into the debit).
    expect(await settled(wallets.a, event.requestId, fee)).toBe(String(fee));
    expect(await admin.hget(walletKey(wallets.a), 'held')).toBe(String(fee));
  });

  it('credit for the fee is enough without fallback; with fallback the full price must be covered', async () => {
    // Worst case at the sale price: about 50 output tokens × $30/M × 1.5, well above $0.0002.
    await fund(wallets.a, '0.0002');
    const own = await ask(h, 'a', chat());
    expect(own.status).toBe(200);
    await own.text();
    // C's key allows fallback, so the platform price may still apply: the same credit is too little.
    await fund(wallets.c, '0.0002');
    const fallback = await ask(h, 'c', chat());
    expect(fallback.status).toBe(402);
    await fallback.text();
  });
});

describe.skipIf(!VALKEY_URL)('BYOK and the platform response cache on real Valkey', () => {
  const conns: Redis[] = [];
  const conn = () => {
    const r = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: 1 });
    conns.push(r);
    return r;
  };
  const wallets = { a: `w-${randomUUID()}`, c: `w-${randomUUID()}` };
  let h: Harness;
  let admin: Redis;

  beforeAll(async () => {
    admin = conn();
    // Cached answers sold at the full price, so a cache hit would cost far more than the fee.
    h = await harness({ redis: conn(), wallets, cacheMultiplier: '1' });
  });
  afterAll(async () => {
    await h.close();
    for (const c of conns) c.disconnect();
  });

  it('with fallback off the cache never answers: the hold is the fee and so is the charge', async () => {
    await admin.del(walletKey(wallets.a), walletHoldsKey(wallets.a));
    await admin.hset(walletKey(wallets.a), 'balance', usdToUnits('1'), 'version', 1, 'held', 0);
    const body = { ...chat(), temperature: 0, messages: [{ role: 'user', content: randomUUID() }] };
    await reset(h);
    for (let i = 0; i < 2; i++) {
      const res = await ask(h, 'a', body);
      expect(res.status).toBe(200);
      // Served by the customer's own key both times, never from the platform cache.
      expect(res.headers.get('x-dirouter-cache')).toBeNull();
      expect(res.headers.get('x-dirouter-byok')).toBe('true');
      const answer = (await res.json()) as { usage: { cost_usd: string } };
      const event = await eventOf(h, res.headers.get('x-request-id'));
      expect(event.cacheHit).not.toBe(true);
      expect(parseUsd(event.chargeUsd ?? '0')).toBe(byokFeeUnits(normalPrice(event, '0.8'), FEE));
      expect(answer.usage.cost_usd).toBe(event.chargeUsd);
    }
    expect(await calls(h)).toEqual({ [SECRET.a]: 2 });
  });

  it('with fallback on the reservation covers the platform price, so the cache may answer', async () => {
    await admin.del(walletKey(wallets.c), walletHoldsKey(wallets.c));
    await admin.hset(walletKey(wallets.c), 'balance', usdToUnits('1'), 'version', 1, 'held', 0);
    const body = { ...chat(), temperature: 0, messages: [{ role: 'user', content: randomUUID() }] };
    // C's key fails upstream; the platform serves the first request and it is cached.
    const first = await ask(h, 'c', body);
    expect(first.status).toBe(200);
    await first.text();
    const second = await ask(h, 'c', body);
    expect(second.status).toBe(200);
    expect(second.headers.get('x-dirouter-cache')).toBe('exact');
    const answer = (await second.json()) as { usage: { cost_usd: string } };
    const event = await eventOf(h, second.headers.get('x-request-id'));
    expect(event.cacheHit).toBe(true);
    expect(answer.usage.cost_usd).toBe(event.chargeUsd);
  });
});

describe.skipIf(!VALKEY_URL)('BYOK and dollar budgets on real Valkey', () => {
  let h: Harness;
  let redis: Redis;
  beforeAll(async () => {
    redis = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: 1 });
    // A dollar budget far below one request's price on every key.
    h = await harness({ redis, keyBudgetUsd: '0.00000001' });
  });
  afterAll(async () => {
    await h.close();
    redis.disconnect();
  });

  // Dollar budgets count what a request costs the platform (docs/concepts/byok.md, Billing). A
  // customer key costs the platform nothing, so the fee is not counted, on chat and on the
  // metered paths (embeddings, media) alike: the two paths record the same `costUsd` 0.
  it('the BYOK fee counts toward no dollar budget, on chat and on embeddings alike', async () => {
    const asks = [
      () => ask(h, 'a', chat()),
      () => ask(h, 'a', { model: 'embed', input: 'mine' }, '/v1/embeddings'),
    ];
    for (const send of asks)
      for (let i = 0; i < 3; i++) {
        const res = await send();
        expect(res.status).toBe(200);
        expect(res.headers.get('x-dirouter-byok')).toBe('true');
        await res.text();
        const event = await eventOf(h, res.headers.get('x-request-id'));
        expect(event.costUsd).toBe('0');
        expect(parseUsd(event.chargeUsd ?? '0')).toBeGreaterThan(0n);
      }
    // The platform's own traffic costs something and uses the same budget up at once.
    const first = await ask(h, 'platform', chat());
    expect(first.status).toBe(200);
    await first.text();
    const deadline = Date.now() + 5_000;
    let refused = false;
    while (!refused && Date.now() < deadline) {
      const res = await ask(h, 'platform', chat());
      await res.text();
      refused = res.status === 429;
    }
    expect(refused).toBe(true);
  });
});
