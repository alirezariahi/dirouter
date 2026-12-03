/**
 * Public model pages against real Postgres and Valkey (card 36.1): statistics come from
 * `provider_health_samples` and the usage rollups, the endpoints open without a session, expose
 * nothing internal, are rate limited, and stay fast with a month of probe history.
 */
import {
  PublicModelCompare,
  PublicModelDetail,
  PublicModelList,
} from '@dirouter/contracts/public-models';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { PUBLIC_REQUESTS_PER_MINUTE } from './public-access.js';
import { type PublicModel, PublicModelsService } from './public-models.service.js';

/** The schema with every nested object strict, so an extra field fails as well as a missing one. */
function strict(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject)
    return z.strictObject(
      Object.fromEntries(
        Object.entries(schema.shape as Record<string, z.ZodType>).map(([k, v]) => [k, strict(v)]),
      ),
    );
  if (schema instanceof z.ZodArray) return z.array(strict(schema.element as z.ZodType));
  if (schema instanceof z.ZodNullable) return strict(schema.unwrap() as z.ZodType).nullable();
  if (schema instanceof z.ZodOptional) return strict(schema.unwrap() as z.ZodType).optional();
  if (schema instanceof z.ZodUnion)
    return z.union((schema.options as z.ZodType[]).map(strict) as [z.ZodType, z.ZodType]);
  return schema;
}

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PW = 'a-long-enough-password';
const SECRET = 'sk-upstream-secret-value';

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('public model pages over HTTP', () => {
  let app: NestFastifyApplication;
  let operator = '';
  let platform = '';
  let fast = '';
  let slow = '';
  let db: PrismaService['client'];
  let models: PublicModelsService;

  const inject = (
    method: string,
    url: string,
    opts: { token?: string; body?: unknown; ip?: string } = {},
  ) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url: `/api/v1/${url}`,
        remoteAddress: opts.ip ?? '10.36.1.1',
        headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
        ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
      });
  /** A fresh read: what the page shows once the cache has expired. */
  const list = async (query = '') => {
    models.clearCache();
    return (await inject('GET', `portal/models${query}`)).json<{
      total: number;
      capabilities: string[];
      providers: string[];
      models: PublicModel[];
    }>();
  };
  /** `count` probe samples of a provider, one a minute, ending now. */
  const samples = (providerId: string, count: number, ok: boolean, latencyMs: number) =>
    db.$executeRaw`
      INSERT INTO "provider_health_samples" ("id", "provider_id", "ok", "status", "latency_ms", "checked_at")
      SELECT gen_random_uuid()::text, ${providerId}, ${ok}, ${ok ? 200 : 503}, ${latencyMs},
             now() - (n * interval '1 minute')
      FROM generate_series(1, ${count}::int) AS n`;
  const provider = async (name: string, type: string) =>
    (
      await inject('POST', `orgs/${platform}/providers`, {
        token: operator,
        body: {
          name,
          type,
          baseUrl: `https://${name.toLowerCase()}.internal.example.test/v1`,
          credentials: [{ name: 'k', secret: SECRET }],
        },
      })
    ).json<{ id: string }>().id;

  beforeAll(async () => {
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY: generateKey(),
        KEY_PEPPER: 'q'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
        PUBLIC_PORTAL_URL: 'https://portal.example.test',
      }),
    );
    db = app.get(PrismaService).client;
    models = app.get(PublicModelsService);
    await db.$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, provider_health_samples, usage_daily, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const valkey = app.get(ValkeyService).client;
    const stale = await valkey.keys('portal:public:*');
    if (stale.length > 0) await valkey.del(...stale);
    operator = (
      await inject('POST', 'auth/setup', {
        body: { organizationName: 'Operator', name: 'O', email: 'pm-op@example.com', password: PW },
      })
    ).json<{ accessToken: string }>().accessToken;
    platform =
      (await inject('GET', 'auth/me', { token: operator })).json<{
        organizations: { id: string }[];
      }>().organizations[0]?.id ?? '';
    fast = await provider('Fast', 'openai');
    slow = await provider('Slow', 'anthropic');
    const model = (body: Record<string, unknown>) =>
      inject('POST', `orgs/${platform}/models`, { token: operator, body });
    await model({
      providerId: fast,
      upstreamModel: 'gpt-fast',
      slug: 'shop/fast',
      displayName: 'Fast One',
      isPublic: true,
      contextWindow: 128_000,
      capabilities: { streaming: true, tools: true, vision: true },
      pricing: { inputPerMTok: '2', outputPerMTok: '8' },
      sale: { multiplier: '1.5' },
    });
    await model({
      providerId: slow,
      upstreamModel: 'claude-slow',
      slug: 'shop/slow',
      isPublic: true,
      contextWindow: 200_000,
      capabilities: { streaming: true },
      pricing: { inputPerMTok: '10', outputPerMTok: '30' },
    });
    await model({
      providerId: slow,
      upstreamModel: 'hidden',
      slug: 'shop/private',
      isPublic: false,
      pricing: { inputPerMTok: '1', outputPerMTok: '1' },
    });
    // Probes: Fast answered 90 of 100 in 200 ms; Slow answered all 50 in 900 ms.
    await samples(fast, 90, true, 200);
    await db.$executeRaw`
      INSERT INTO "provider_health_samples" ("id", "provider_id", "ok", "status", "latency_ms", "checked_at")
      SELECT gen_random_uuid()::text, ${fast}, false, 503, 5000, now() - (n * interval '1 hour')
      FROM generate_series(1, 10) AS n`;
    await samples(slow, 50, true, 900);
    // Real traffic of two customers on shop/fast: 60 000 output tokens in 1 200 seconds.
    for (const org of ['org_customer_a', 'org_customer_b'])
      await db.$executeRaw`
        INSERT INTO "usage_daily" ("bucket", "organization_id", "project_id", "api_key_id", "model_slug",
          "provider_id", "requests", "output_tokens", "latency_ms_sum", "ttft_ms_sum", "ttft_count")
        VALUES (current_date - 1, ${org}, 'prj_x', 'key_x', 'shop/fast', ${fast}, 100, 30000, 600000, 40000, 100)`;
  });

  afterAll(async () => {
    await app.close();
  });

  it('uptime and latency are read from the health samples, speed from the usage rollups', async () => {
    const before = await list();
    const fastModel = before.models.find((m) => m.slug === 'shop/fast');
    expect(fastModel?.stats).toMatchObject({
      windowDays: 30,
      samples: 100,
      uptimePercent: 90,
      latencyMs: 200,
      latencyP95Ms: 200,
      tokensPerSecond: 50,
      ttftMs: 400,
    });
    expect(before.models.find((m) => m.slug === 'shop/slow')?.stats).toMatchObject({
      samples: 50,
      uptimePercent: 100,
      latencyMs: 900,
      tokensPerSecond: null,
      ttftMs: null,
    });
    // New failed probes of the provider move the page's uptime: the page reads the samples table.
    await samples(fast, 100, false, 5000);
    const after = (await list()).models.find((m) => m.slug === 'shop/fast');
    expect(after?.stats).toMatchObject({ samples: 200, uptimePercent: 45, latencyMs: 200 });
    // Samples older than the 30-day window do not count.
    await db.$executeRaw`
      INSERT INTO "provider_health_samples" ("id", "provider_id", "ok", "latency_ms", "checked_at")
      VALUES ('old-sample', ${slow}, false, 1, now() - interval '31 days')`;
    expect((await list()).models.find((m) => m.slug === 'shop/slow')?.stats.uptimePercent).toBe(
      100,
    );
  });

  it('opens without a session, at list price, and exposes nothing internal', async () => {
    models.clearCache();
    const res = await inject('GET', 'portal/models');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    const body = res.json<{ total: number; models: PublicModel[] }>();
    expect(body.total).toBe(2);
    expect(body.models.map((m) => m.slug)).toEqual(['shop/fast', 'shop/slow']);
    expect(body.models[0]).toMatchObject({
      name: 'Fast One',
      provider: { name: 'Fast', type: 'openai' },
      contextWindow: 128_000,
      capabilities: ['streaming', 'tools', 'vision'],
      price: { inputPerMTok: '3.00000000', outputPerMTok: '12.00000000' },
    });
    const detail = await inject('GET', 'portal/models/detail?slug=shop%2Ffast');
    // What the routes send is exactly the contract the portal is typed against (strict: no
    // field the schema does not name).
    expect(() => strict(PublicModelList).parse(res.json())).not.toThrow();
    expect(() => strict(PublicModelDetail).parse(detail.json())).not.toThrow();
    const everything = res.body + detail.body;
    for (const internal of [
      fast,
      slow,
      platform,
      SECRET,
      'internal.example.test',
      'shop/private',
      'org_customer_a',
      'baseUrl',
      'upstreamModel',
      'gpt-fast',
      'saleMultiplier',
    ])
      expect(everything).not.toContain(internal);
    // A private model has no public page either.
    expect((await inject('GET', 'portal/models/detail?slug=shop%2Fprivate')).statusCode).toBe(404);
    expect((await inject('GET', 'portal/models/detail?slug=nope')).statusCode).toBe(404);
  });

  it('searches, filters and sorts', async () => {
    expect((await list('?q=FAST')).models.map((m) => m.slug)).toEqual(['shop/fast']);
    expect((await list('?capabilities=tools,vision')).models.map((m) => m.slug)).toEqual([
      'shop/fast',
    ]);
    expect((await list('?provider=anthropic')).models.map((m) => m.slug)).toEqual(['shop/slow']);
    expect((await list('?maxInputPrice=5')).models.map((m) => m.slug)).toEqual(['shop/fast']);
    expect((await list('?minContext=150000')).models.map((m) => m.slug)).toEqual(['shop/slow']);
    expect((await list('?sort=uptime')).models.map((m) => m.slug)).toEqual([
      'shop/slow',
      'shop/fast',
    ]);
    const all = await list('?q=nothing-matches');
    expect(all.models).toEqual([]);
    // The filter controls keep offering everything the catalog has.
    expect(all.capabilities).toEqual(['streaming', 'tools', 'vision']);
    expect(all.providers).toEqual(['anthropic', 'openai']);
    expect((await inject('GET', 'portal/models?sort=secret')).statusCode).toBe(422);
  });

  it('the model page has a daily uptime series, and the comparison puts models side by side', async () => {
    models.clearCache();
    const detail = (await inject('GET', 'portal/models/detail?slug=shop%2Fslow')).json<
      PublicModel & { daily: { day: string; samples: number; uptimePercent: number }[] }
    >();
    expect(detail.slug).toBe('shop/slow');
    expect(detail.daily.reduce((sum, d) => sum + d.samples, 0)).toBe(50);
    expect(detail.daily.every((d) => d.uptimePercent === 100)).toBe(true);
    expect(detail.daily.at(-1)?.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const compared = (
      await inject('GET', 'portal/models/compare?slugs=shop%2Fslow,shop%2Fprivate,shop%2Ffast')
    ).json<{ models: PublicModel[] }>();
    expect(() => strict(PublicModelCompare).parse(compared)).not.toThrow();
    expect(compared.models.map((m) => m.slug)).toEqual(['shop/slow', 'shop/fast']);
  });

  it('the sitemap lists every public model page for search engines', async () => {
    models.clearCache();
    const res = await inject('GET', 'portal/sitemap.xml');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/xml');
    expect(res.body).toContain('<loc>https://portal.example.test/models/shop/fast</loc>');
    expect(res.body).toContain('<loc>https://portal.example.test/models</loc>');
    expect(res.body).not.toContain('shop/private');
  });

  it('answers a cold, unauthenticated request in under 2 seconds with a month of samples', async () => {
    // 200 public models on 5 providers, each probed once a minute for 30 days: 216 000 samples.
    const providers: string[] = [];
    for (let i = 0; i < 5; i++) providers.push(await provider(`Bulk${String(i)}`, 'openai'));
    for (const [index, id] of providers.entries()) {
      await db.$executeRaw`
        INSERT INTO "models" ("id", "organization_id", "provider_id", "slug", "upstream_model",
          "input_price", "output_price", "is_public", "updated_at")
        SELECT 'mdl_bulk_' || ${index}::text || '_' || n, ${platform}, ${id},
               'bulk/p' || ${index}::text || '-m' || n, 'up-' || n, 1, 2, true, now()
        FROM generate_series(1, 40) AS n`;
      await db.$executeRaw`
        INSERT INTO "provider_health_samples" ("id", "provider_id", "ok", "status", "latency_ms", "checked_at")
        SELECT gen_random_uuid()::text, ${id}, (n % 50 <> 0), 200, 100 + (n % 400),
               now() - (n * interval '1 minute')
        FROM generate_series(1, 43200) AS n`;
    }
    await db.$executeRawUnsafe('ANALYZE provider_health_samples');
    const timed = async (url: string) => {
      models.clearCache();
      const started = performance.now();
      const res = await inject('GET', url);
      const ms = performance.now() - started;
      expect(res.statusCode).toBe(200);
      return { ms, res };
    };
    const listed = await timed('portal/models');
    expect(listed.res.json<{ total: number }>().total).toBe(202);
    const detail = await timed('portal/models/detail?slug=bulk%2Fp0-m1');
    expect(detail.res.json<{ daily: unknown[] }>().daily.length).toBeGreaterThanOrEqual(30);
    // Cached: what every visitor after the first gets for the next 30 seconds.
    const warmStarted = performance.now();
    await inject('GET', 'portal/models');
    const warm = performance.now() - warmStarted;
    // eslint-disable-next-line no-console -- the measurement is the evidence for the criterion
    console.info(
      `[36.1] cold list ${listed.ms.toFixed(0)} ms, cold detail ${detail.ms.toFixed(0)} ms, cached list ${warm.toFixed(1)} ms (202 models, 216 000+ samples)`,
    );
    expect(listed.ms).toBeLessThan(2000);
    expect(detail.ms).toBeLessThan(2000);
    expect(warm).toBeLessThan(listed.ms);
  }, 120_000);

  it('limits each client address per minute', async () => {
    const valkey = app.get(ValkeyService).client;
    const stale = await valkey.keys('portal:public:*');
    if (stale.length > 0) await valkey.del(...stale);
    const ip = '10.36.1.99';
    // Pinned inside one minute bucket, so the count cannot be split by the clock.
    const minute = Math.floor(Date.now() / 60_000);
    await valkey.set(`portal:public:${ip}:${String(minute)}`, String(PUBLIC_REQUESTS_PER_MINUTE));
    await valkey.set(
      `portal:public:${ip}:${String(minute + 1)}`,
      String(PUBLIC_REQUESTS_PER_MINUTE),
    );
    const refused = await inject('GET', 'portal/models', { ip });
    expect(refused.statusCode).toBe(429);
    // Another visitor is not affected.
    expect((await inject('GET', 'portal/models', { ip: '10.36.1.100' })).statusCode).toBe(200);
  });
});
