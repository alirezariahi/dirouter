/**
 * Cache control over HTTP (card 43.1): the organization's TTL cap reaches every key in the
 * snapshot, and a purge by project, model or namespace deletes the matching Valkey entries and is
 * logged for the gateway replicas (which the gateway's cache-purge test follows from there).
 */
import {
  CACHE_PURGE_LOG_KEY,
  EXACT_CACHE_PREFIX,
  exactCacheEntryKey,
  generateKey,
  purgesSince,
} from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('cache control over HTTP', () => {
  let app: NestFastifyApplication;
  let redis: Redis;
  let token = '';
  let org = '';
  let project = '';

  const http = () => app.getHttpAdapter().getInstance();
  const call = (method: string, url: string, body?: unknown) =>
    http().inject({
      method: method as 'GET',
      url: `/api/v1/orgs/${org}/${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    });

  beforeAll(async () => {
    redis = new Redis(VALKEY_URL ?? '');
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
      }),
    );
    await app
      .get(PrismaService)
      .client.$executeRawUnsafe(
        'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, organizations CASCADE',
      );
    await app.init();
    await http().ready();
    token = (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          organizationName: 'Cache',
          name: 'O',
          email: 'cache@example.com',
          password: 'a-long-enough-password',
        },
      })
    ).json<{ accessToken: string }>().accessToken;
    org =
      (
        await http().inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${token}` },
        })
      ).json<{ organizations: { id: string }[] }>().organizations[0]?.id ?? '';
    project = (await call('POST', 'projects', { name: 'Cache project' })).json<{ id: string }>().id;
  });

  afterAll(async () => {
    const left = await redis.keys(`${EXACT_CACHE_PREFIX}${org}|*`);
    if (left.length > 0) await redis.del(...left);
    redis.disconnect();
    await app.close();
  });

  it('sets the TTL cap, which every key of the organization carries in the snapshot', async () => {
    expect((await call('GET', 'cache/settings')).json()).toEqual({ maxTtlSeconds: null });
    expect((await call('PUT', 'cache/settings', { maxTtlSeconds: 0 })).statusCode).toBe(422);
    const set = await call('PUT', 'cache/settings', { maxTtlSeconds: 900 });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({ maxTtlSeconds: 900 });
    expect((await call('POST', 'keys', { name: 'k', projectId: project })).statusCode).toBe(201);
    const snapshot = await app.get(SnapshotService).build();
    const keys = snapshot.virtualKeys.filter((k) => k.organizationId === org);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key.cacheMaxTtlSeconds).toBe(900);

    await call('PUT', 'cache/settings', { maxTtlSeconds: null });
    const cleared = await app.get(SnapshotService).build();
    expect(
      cleared.virtualKeys.find((k) => k.organizationId === org)?.cacheMaxTtlSeconds,
    ).toBeUndefined();
  });

  it('purges by project, model or namespace and logs each purge for the gateways', async () => {
    const entry = (projectId: string, modelId: string, namespace: string) =>
      `${EXACT_CACHE_PREFIX}${exactCacheEntryKey({ organizationId: org, projectId, modelId, namespace }, 'h')}`;
    const other = `${EXACT_CACHE_PREFIX}${exactCacheEntryKey({ organizationId: 'someone-else', projectId: project, modelId: 'm', namespace: '' }, 'h')}`;
    const seed = [
      entry(project, 'm1', ''),
      entry(project, 'm2', 'ns-a'),
      entry('prj_other', 'm1', 'ns-b'),
      other,
    ];
    for (const key of seed) await redis.set(key, '{}', 'EX', 60);
    const before = Number((await redis.get('dirouter:cache:purge:seq')) ?? 0);

    // Nothing named: refused rather than purging everything by accident.
    expect((await call('POST', 'cache/purge', {})).statusCode).toBe(422);
    expect((await call('POST', 'cache/purge', { namespace: 'bad ns' })).statusCode).toBe(422);
    expect((await call('POST', 'cache/purge', { projectId: 'prj_nope' })).statusCode).toBe(404);
    expect((await call('POST', 'cache/purge', { model: 'no-such-model' })).statusCode).toBe(404);

    const byNamespace = await call('POST', 'cache/purge', { namespace: 'ns-a' });
    expect(byNamespace.statusCode).toBe(200);
    expect(byNamespace.json()).toMatchObject({ purged: { namespace: 'ns-a' }, deletedEntries: 1 });
    expect(await redis.exists(entry(project, 'm2', 'ns-a'))).toBe(0);

    const byProject = await call('POST', 'cache/purge', { projectId: project });
    expect(byProject.json()).toMatchObject({ purged: { projectId: project }, deletedEntries: 1 });
    expect(await redis.exists(entry(project, 'm1', ''))).toBe(0);
    expect(await redis.exists(entry('prj_other', 'm1', 'ns-b'))).toBe(1);

    const everything = await call('POST', 'cache/purge', { all: true });
    expect(everything.json()).toMatchObject({ deletedEntries: 1 });
    // Another organization's entry is never touched.
    expect(await redis.exists(other)).toBe(1);
    await redis.del(other);

    const log = await purgesSince(redis, before);
    expect(log.complete).toBe(true);
    expect(log.purges.map((p) => ({ ...p, at: undefined, seq: undefined }))).toEqual([
      { organizationId: org, namespace: 'ns-a', at: undefined, seq: undefined },
      { organizationId: org, projectId: project, at: undefined, seq: undefined },
      { organizationId: org, at: undefined, seq: undefined },
    ]);
    expect(await redis.llen(CACHE_PURGE_LOG_KEY)).toBeGreaterThanOrEqual(3);

    const audit = await app.get(PrismaService).client.auditLog.findMany({
      where: { organizationId: org, action: 'cache.purged' },
    });
    expect(audit).toHaveLength(3);
  });

  it('purges a model by slug', async () => {
    const db = app.get(PrismaService).client;
    await db.provider.create({
      data: {
        id: 'prv_cache',
        organizationId: org,
        slug: 'mock',
        name: 'Mock',
        type: 'MOCK',
        baseUrl: 'http://mock.invalid',
      },
    });
    const modelId = 'mdl_cache';
    await db.model.create({
      data: {
        id: modelId,
        organizationId: org,
        providerId: 'prv_cache',
        slug: 'cache-model',
        upstreamModel: 'mock-small',
        inputPrice: '1',
        outputPrice: '1',
        capabilities: {},
      },
    });
    const key = `${EXACT_CACHE_PREFIX}${exactCacheEntryKey({ organizationId: org, projectId: project, modelId, namespace: '' }, 'h')}`;
    await redis.set(key, '{}', 'EX', 60);
    const res = await call('POST', 'cache/purge', { model: 'cache-model' });
    expect(res.json()).toMatchObject({ purged: { modelId }, deletedEntries: 1 });
    expect(await redis.exists(key)).toBe(0);
  });

  it('purges the semantic cache too: everything, by project and by model, never by namespace', async (ctx) => {
    const db = app.get(PrismaService).client;
    const [table] = await db.$queryRaw<{ present: boolean }[]>`
      SELECT to_regclass('semantic_cache_entries') IS NOT NULL AS present`;
    // Without pgvector the migration skips the semantic table and there is nothing to purge.
    if (!table?.present) {
      ctx.skip();
      return;
    }
    let n = 0;
    const seed = async (organizationId: string, projectId: string, modelId: string) => {
      n++;
      await db.$executeRaw`
        INSERT INTO semantic_cache_entries
          (id, organization_id, project_id, embedding_model, model_id, model_slug, prompt_hash,
           text, embedding, response, expires_at)
        VALUES (${`sc_purge_${String(n)}`}, ${organizationId}, ${projectId}, 'e', ${modelId},
          'slug', ${`h${String(n)}`}, 'question',
          array_fill(0.1::real, ARRAY[1536])::vector, '{}'::jsonb, now() + interval '1 hour')`;
    };
    const left = async (organizationId: string) =>
      (
        await db.$queryRaw<{ project_id: string; model_id: string }[]>`
          SELECT project_id, model_id FROM semantic_cache_entries
          WHERE organization_id = ${organizationId} ORDER BY project_id, model_id`
      ).map((r) => `${r.project_id}/${r.model_id}`);
    await db.$executeRaw`DELETE FROM semantic_cache_entries WHERE id LIKE 'sc_purge_%'`;
    await seed(org, project, 'mdl_cache');
    await seed(org, project, 'mdl_kept');
    await seed(org, 'prj_other', 'mdl_kept');
    await seed(org, 'prj_third', 'mdl_kept');
    await seed('someone-else', project, 'mdl_cache');

    // A namespace purge never touches semantic entries: they have no namespace.
    const byNamespace = await call('POST', 'cache/purge', { namespace: 'ns-z' });
    expect(byNamespace.json()).toMatchObject({ deletedSemanticEntries: 0 });
    expect(await left(org)).toHaveLength(4);

    const byModel = await call('POST', 'cache/purge', { model: 'cache-model' });
    expect(byModel.json()).toMatchObject({
      purged: { modelId: 'mdl_cache' },
      deletedSemanticEntries: 1,
    });
    expect(await left(org)).toEqual([
      `${project}/mdl_kept`,
      'prj_other/mdl_kept',
      'prj_third/mdl_kept',
    ]);

    const byProject = await call('POST', 'cache/purge', { projectId: project });
    expect(byProject.json()).toMatchObject({ deletedSemanticEntries: 1 });
    expect(await left(org)).toEqual(['prj_other/mdl_kept', 'prj_third/mdl_kept']);

    const everything = await call('POST', 'cache/purge', { all: true });
    expect(everything.json()).toMatchObject({ deletedSemanticEntries: 2 });
    expect(await left(org)).toEqual([]);
    // Another organization's entry is never touched.
    expect(await left('someone-else')).toEqual([`${project}/mdl_cache`]);
    await db.$executeRaw`DELETE FROM semantic_cache_entries WHERE id LIKE 'sc_purge_%'`;
  });

  it('needs config:write', async () => {
    const res = await http().inject({
      method: 'POST',
      url: `/api/v1/orgs/${org}/cache/purge`,
      payload: { all: true },
    });
    expect(res.statusCode).toBe(401);
  });
});
