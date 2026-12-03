/**
 * Lookup of one request by id (card 36.5): the cost it returns is the `charge_usd` of the
 * request's row in the request log, for the gateway (internal, scoped to a key's project) and for
 * members and management tokens of the organization.
 */
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const INTERNAL_TOKEN = 'i'.repeat(32);
const OTHER = 'org_lookup_other';

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('request lookup by id', () => {
  let app: NestFastifyApplication;
  let org = '';
  let token = '';
  const http = () => app.getHttpAdapter().getInstance();
  const db = () => app.get(PrismaService).client;
  const internal = (id: string, scope: Record<string, string>, bearer = INTERNAL_TOKEN) =>
    http().inject({
      method: 'GET',
      url: `/internal/requests/${id}`,
      query: scope,
      headers: { authorization: `Bearer ${bearer}` },
    });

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
        INTERNAL_TOKEN,
      }),
    );
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, request_log, organizations CASCADE',
    );
    await app.init();
    await http().ready();
    token = (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          organizationName: 'Lookup',
          name: 'O',
          email: 'owner@lookup.example.com',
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
    await db().organization.create({ data: { id: OTHER, name: 'Other', slug: 'lookup-other' } });
    await db().provider.create({
      data: {
        id: 'prv_lookup',
        organizationId: org,
        slug: 'upstream',
        name: 'Upstream',
        type: 'OPENAI',
        baseUrl: 'https://api.openai.com/v1',
      },
    });
    await db().model.create({
      data: {
        id: 'mdl_lookup',
        organizationId: org,
        providerId: 'prv_lookup',
        slug: 'shop/gpt',
        upstreamModel: 'gpt-4.1',
        inputPrice: '2',
        outputPrice: '8',
      },
    });
    const row = (id: string, organizationId: string, projectId: string, chargeUsd: string) => ({
      id,
      createdAt: new Date(Date.now() - (organizationId === OTHER ? 5_000 : 0)),
      organizationId,
      projectId,
      apiKeyId: 'key_lookup',
      inboundApi: 'openai.chat',
      requestedModel: 'gpt',
      modelId: 'mdl_lookup',
      providerId: 'prv_lookup',
      stream: true,
      status: 'success',
      httpStatus: 200,
      inputTokens: 1200,
      outputTokens: 345,
      cacheReadTokens: 200,
      reasoningTokens: 45,
      costUsd: '0.00516000',
      chargeUsd,
      latencyMs: 812,
      ttftMs: 120,
      configVersion: 7,
      gatewayInstance: 'gw-1',
    });
    await db().requestLog.createMany({
      data: [
        row('req_lookup_1', org, 'prj_a', '0.00670800'),
        // The same id sent by another organization's client: ids are only unique per caller.
        row('req_lookup_1', OTHER, 'prj_a', '9.00000000'),
        row('req_lookup_2', org, 'prj_b', '0.00000001'),
        // Three requests sent with the same client `x-request-id`: each has the gateway's own id.
        {
          ...row('req_lookup_c1', org, 'prj_a', '0.00000100'),
          clientRequestId: 'client-trace-1',
          createdAt: new Date(Date.now() - 60_000),
        },
        { ...row('req_lookup_c2', org, 'prj_a', '0.00000200'), clientRequestId: 'client-trace-1' },
        {
          ...row('req_lookup_c3', OTHER, 'prj_a', '7.00000000'),
          clientRequestId: 'client-trace-1',
        },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  it('returns the charge of the request log row, with provider and tokens', async () => {
    const res = await internal('req_lookup_1', { organizationId: org, projectId: 'prj_a' });
    expect(res.statusCode).toBe(200);
    const stored = await db().requestLog.findFirstOrThrow({
      where: { id: 'req_lookup_1', organizationId: org },
    });
    expect(res.json()).toEqual({
      id: 'req_lookup_1',
      object: 'request',
      created_at: stored.createdAt.toISOString(),
      status: 'success',
      http_status: 200,
      error_code: null,
      api: 'openai.chat',
      model: 'gpt',
      resolved_model: 'shop/gpt',
      provider: 'upstream',
      stream: true,
      usage: {
        input_tokens: 1200,
        output_tokens: 345,
        total_tokens: 1545,
        cache_read_tokens: 200,
        cache_write_tokens: 0,
        reasoning_tokens: 45,
        estimated: false,
      },
      // The row's charge_usd, digit for digit; the purchase cost (0.00516) is not in the answer.
      cost_usd: stored.chargeUsd.toFixed(8),
      cost: 0.006708,
      cache_hit: false,
      latency_ms: 812,
      ttft_ms: 120,
      source: 'log',
    });
    expect(res.json<{ cost_usd: string }>().cost_usd).toBe('0.00670800');
    expect(res.body).not.toContain('0.00516');
  });

  it('is scoped to the organization and project of the calling key', async () => {
    // Another project of the same organization, and another organization with the same id.
    expect(
      (await internal('req_lookup_1', { organizationId: org, projectId: 'prj_b' })).statusCode,
    ).toBe(404);
    const other = await internal('req_lookup_1', { organizationId: OTHER, projectId: 'prj_a' });
    expect(other.json<{ cost_usd: string }>().cost_usd).toBe('9.00000000');
    expect(
      (await internal('req_missing', { organizationId: org, projectId: 'prj_a' })).statusCode,
    ).toBe(404);
    // Without the scope, or without the internal token, there is nothing to read.
    expect((await internal('req_lookup_1', { organizationId: org })).statusCode).toBe(422);
    expect(
      (await internal('req_lookup_1', { organizationId: org, projectId: 'prj_a' }, 'wrong'))
        .statusCode,
    ).toBe(404);
  });

  it('finds a request by the id its client sent, within the organization and project', async () => {
    // Not unique: the latest request sent with that id.
    const mine = await internal('client-trace-1', { organizationId: org, projectId: 'prj_a' });
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toMatchObject({ id: 'req_lookup_c2', cost_usd: '0.00000200' });
    // Each of them is still found by the gateway's own id.
    const first = await internal('req_lookup_c1', { organizationId: org, projectId: 'prj_a' });
    expect(first.json()).toMatchObject({ id: 'req_lookup_c1', cost_usd: '0.00000100' });
    // Another organization that sent the same id reads its own request, never this one.
    const other = await internal('client-trace-1', { organizationId: OTHER, projectId: 'prj_a' });
    expect(other.json()).toMatchObject({ id: 'req_lookup_c3', cost_usd: '7.00000000' });
    expect(
      (await internal('client-trace-1', { organizationId: org, projectId: 'prj_b' })).statusCode,
    ).toBe(404);
  });

  it('members read any request of their own organization by id', async () => {
    const get = (organizationId: string, id: string) =>
      http().inject({
        method: 'GET',
        url: `/api/v1/orgs/${organizationId}/requests/${id}`,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await get(org, 'req_lookup_1')).json()).toMatchObject({
      cost_usd: '0.00670800',
      provider: 'upstream',
      usage: { total_tokens: 1545 },
    });
    expect((await get(org, 'req_lookup_2')).json()).toMatchObject({ cost_usd: '0.00000001' });
    expect((await get(org, 'req_missing')).statusCode).toBe(404);
    // Not a member of the other organization.
    expect((await get(OTHER, 'req_lookup_1')).statusCode).toBeGreaterThanOrEqual(403);
  });
});
