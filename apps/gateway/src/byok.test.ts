/**
 * Customer BYOK (card 35.8): the customer's own provider key serves its requests for a fee, with
 * optional fallback to the platform's capacity, and never serves anybody else's.
 * The wallet part runs with INTEGRATION_VALKEY_URL.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ConfigSnapshot,
  type ConfigSnapshotInput,
  type UsageEvent,
  usdToUnits,
  walletHoldsKey,
  walletKey,
} from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import type { Candidate, ExecuteResult } from '@dirouter/routing';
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

import { byokFeeUnits, byokKeyOf, byokPlan, executeWithByok } from './byok.js';
import { chargeUnits } from './pricing.js';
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
  close(): Promise<void>;
}

async function harness(
  options: {
    redis?: Redis;
    blockPrivateUpstreams?: boolean;
    wallets?: Partial<Record<Org, string>>;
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
    sale: { multiplier: '1.5', cacheMultiplier: '0' },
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
    })),
    settings: {},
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

describe('BYOK execution order', () => {
  const candidate = { model: { id: 'm' } } as Candidate;
  const plan = (fallback: boolean) => ({ candidates: [candidate], fallback, feePercent: FEE });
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
