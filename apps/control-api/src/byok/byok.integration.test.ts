/**
 * Customer BYOK over HTTP (card 35.8): the operator's switch and fee, a customer's own provider
 * keys (encrypted, masked, isolated per organization, SSRF-checked endpoint), the config snapshot
 * the gateway routes with, and the BYOK part of the customer's usage.
 */
import { decrypt, generateKey, parseKeyring } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TokenService } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { ENV, type Env, envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';
import { byokBaseUrlProblem, byokSecretProblem } from './byok.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const MASTER_KEY = generateKey();
const A = 'org_byok_a';
const B = 'org_byok_b';
const SECRET_A = 'sk-customer-a-secret-1234';

describe('BYOK endpoint URL form', () => {
  it('accepts http(s) URLs without credentials, and only https in production', () => {
    expect(byokBaseUrlProblem('https://my.openai.azure.com/openai', true)).toBeUndefined();
    expect(byokBaseUrlProblem('http://localhost:8080/v1', false)).toBeUndefined();
    expect(byokBaseUrlProblem('http://example.com/v1', true)).toMatch(/https/);
    expect(byokBaseUrlProblem('ftp://example.com', false)).toMatch(/http\(s\)/);
    expect(byokBaseUrlProblem('https://user:pw@example.com/v1', true)).toMatch(/user name/);
    expect(byokBaseUrlProblem('https://example.com/v1#x', true)).toMatch(/fragment/);
    expect(byokBaseUrlProblem('not a url', true)).toMatch(/valid URL/);
  });
});

describe('BYOK secret form', () => {
  const account = (extra: Record<string, unknown>) =>
    JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: 'k', ...extra });
  it("accepts a service-account key only when its token_uri is Google's token endpoint", () => {
    expect(byokSecretProblem('sk-plain-key-1234')).toBeUndefined();
    expect(byokSecretProblem('{not json')).toBeUndefined();
    expect(byokSecretProblem(account({}))).toBeUndefined();
    expect(
      byokSecretProblem(account({ token_uri: 'https://oauth2.googleapis.com/token' })),
    ).toBeUndefined();
    expect(
      byokSecretProblem(account({ token_uri: 'https://www.googleapis.com/oauth2/v4/token' })),
    ).toBeUndefined();
    for (const tokenUri of [
      'http://169.254.169.254/computeMetadata/v1/',
      'http://control-api:3000/internal/token',
      'https://oauth2.googleapis.com.evil.example/token',
      42,
    ])
      expect(byokSecretProblem(account({ token_uri: tokenUri }))).toMatch(/token_uri/);
  });
});

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('customer BYOK over HTTP', () => {
  let app: NestFastifyApplication;
  let operator = '';
  let platform = '';
  let providerId = '';
  let privateProviderId = '';
  const tokens: Record<string, string> = {};
  let keyId = '';

  const call = (method: string, url: string, t: string, body?: unknown) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url: `/api/v1/${url}`,
        headers: { authorization: `Bearer ${t}` },
        ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
      });
  const admin = (method: string, path: string, body?: unknown) =>
    call(method, `orgs/${platform}/${path}`, operator, body);
  const as = (org: string, method: string, path: string, body?: unknown) =>
    call(method, `orgs/${org}/${path}`, tokens[org] ?? '', body);
  const db = () => app.get(PrismaService).client;
  const snapshot = () => app.get(SnapshotService).build();

  beforeAll(async () => {
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY,
        KEY_PEPPER: 'q'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
      }),
    );
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, customer_provider_keys, byok_settings, wallet_transactions, wallets, request_log, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    operator = (
      await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: {
            organizationName: 'Operator',
            name: 'O',
            email: 'byok-op@example.com',
            password: 'a-long-enough-password',
          },
        })
    ).json<{ accessToken: string }>().accessToken;
    platform =
      (await call('GET', 'auth/me', operator)).json<{ organizations: { id: string }[] }>()
        .organizations[0]?.id ?? '';
    const signer = new TokenService('j'.repeat(32));
    for (const org of [A, B]) {
      const user = await db().user.create({
        data: {
          id: `usr_${org}`,
          email: `${org}@example.com`,
          name: org,
          passwordHash: 'x',
        },
      });
      await db().organization.create({
        data: {
          id: org,
          name: org,
          slug: org.replaceAll('_', '-'),
          memberships: { create: { id: `mem_${org}`, userId: user.id, role: 'OWNER' } },
          projects: { create: { id: `prj_${org}`, name: 'P', slug: 'p' } },
        },
      });
      tokens[org] = await signer.signAccess({ sub: user.id, email: user.email });
    }
    const provider = async (name: string) =>
      (
        await admin('POST', 'providers', {
          name,
          type: 'openai',
          credentials: [{ name: 'k', secret: 'sk-platform-capacity' }],
        })
      ).json<{ id: string }>().id;
    providerId = await provider('Upstream');
    privateProviderId = await provider('Internal only');
    const model = (provider: string, slug: string, isPublic: boolean) =>
      admin('POST', 'models', {
        providerId: provider,
        upstreamModel: 'gpt-4.1',
        slug,
        pricing: { inputPerMTok: '2', outputPerMTok: '8' },
        isPublic,
      });
    await model(providerId, 'shop/gpt', true);
    await model(privateProviderId, 'shop/internal', false);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  it('is off until the operator turns it on, and only the operator sets the fee', async () => {
    expect((await as(A, 'GET', 'byok')).json()).toMatchObject({ enabled: false, keys: [] });
    const refused = await as(A, 'POST', 'byok/keys', { providerId, secret: SECRET_A });
    expect(refused.statusCode).toBe(403);
    expect((await snapshot()).byok).toBeUndefined();

    // A customer cannot reach the operator's settings.
    expect((await as(A, 'GET', 'billing/byok')).statusCode).toBe(404);
    expect((await as(A, 'PUT', 'billing/byok', { enabled: true })).statusCode).toBe(404);
    for (const feePercent of ['101', '-1', '5.12345', 'five'])
      expect((await admin('PUT', 'billing/byok', { enabled: true, feePercent })).statusCode).toBe(
        422,
      );
    const saved = await admin('PUT', 'billing/byok', { enabled: true, feePercent: '7.5' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ enabled: true, feePercent: '7.5', keys: 0, customers: 0 });
    expect((await snapshot()).byok).toEqual({ feePercent: '7.5', keys: [] });
  });

  it('offers the platform providers that serve a public model, without their secrets', async () => {
    const overview = (await as(A, 'GET', 'byok')).json<{
      enabled: boolean;
      feePercent: string;
      providers: { id: string; slug: string; models: string[] }[];
    }>();
    expect(overview).toMatchObject({ enabled: true, feePercent: '7.5' });
    expect(overview.providers).toEqual([
      { id: providerId, slug: 'upstream', name: 'Upstream', type: 'openai', models: ['shop/gpt'] },
    ]);
    expect(JSON.stringify(overview)).not.toContain('sk-platform');
  });

  it("a customer's key is stored encrypted, shown masked, and published for its organization only", async () => {
    const created = await as(A, 'POST', 'byok/keys', {
      providerId,
      name: 'Our OpenAI account',
      secret: SECRET_A,
    });
    expect(created.statusCode).toBe(201);
    const key = created.json<{ id: string }>();
    keyId = key.id;
    expect(key).toMatchObject({
      providerId,
      provider: { slug: 'upstream', name: 'Upstream' },
      name: 'Our OpenAI account',
      secret: '••••1234',
      baseUrl: null,
      enabled: true,
      // Fallback to the platform's capacity is opt-in.
      fallback: false,
    });
    // The plaintext is nowhere: not in the answer, the list, the row or the audit log.
    expect(created.body).not.toContain(SECRET_A);
    expect((await as(A, 'GET', 'byok')).body).not.toContain(SECRET_A);
    const row = await db().customerProviderKey.findUniqueOrThrow({ where: { id: keyId } });
    expect(row.secretEnc).toMatch(/^v\d+\.[A-Za-z0-9_-]+$/);
    expect(row.secretEnc).not.toContain(SECRET_A);
    expect(row.organizationId).toBe(A);
    const audit = await db().auditLog.findMany({ where: { targetId: keyId } });
    expect(audit.map((a) => a.action)).toEqual(['byok.key_created']);
    expect(JSON.stringify(audit)).not.toContain(SECRET_A);

    // The gateway gets the ciphertext, tied to the customer organization and the provider.
    const published = (await snapshot()).byok?.keys ?? [];
    expect(published).toEqual([
      { id: keyId, organizationId: A, providerId, secret: row.secretEnc, fallback: false },
    ]);
    // Only the key's own id opens it (AAD), like a credential.
    const keyring = parseKeyring(MASTER_KEY);
    expect(decrypt(keyring, row.secretEnc, keyId)).toBe(SECRET_A);
    expect(() => decrypt(keyring, row.secretEnc, 'cpk_other')).toThrow();
  });

  it('refuses a second key for one provider, unknown providers and the platform organization', async () => {
    expect(
      (await as(A, 'POST', 'byok/keys', { providerId, secret: 'sk-another-key-9999' })).statusCode,
    ).toBe(409);
    // A provider without public models, a made-up id, a missing or too short secret.
    for (const body of [
      { providerId: privateProviderId, secret: SECRET_A },
      { providerId: 'prv_nope', secret: SECRET_A },
      { providerId },
      { providerId, secret: 'short' },
    ])
      expect((await as(B, 'POST', 'byok/keys', body)).statusCode).toBe(422);
    expect(
      (await admin('POST', 'byok/keys', { providerId, secret: 'sk-operator-key-0000' })).statusCode,
    ).toBe(422);
    // A service-account key that names another token endpoint than Google's, new or rotated.
    const foreign = JSON.stringify({
      type: 'service_account',
      client_email: 'svc@demo.iam.gserviceaccount.com',
      private_key: 'not-checked-here',
      token_uri: 'http://169.254.169.254/computeMetadata/v1/token',
    });
    const created = await as(B, 'POST', 'byok/keys', { providerId, secret: foreign });
    expect(created.statusCode).toBe(400);
    expect(created.json<{ detail: string }>().detail).toMatch(/token_uri/);
    expect((await as(A, 'PATCH', `byok/keys/${keyId}`, { secret: foreign })).statusCode).toBe(400);
    expect(await db().customerProviderKey.count()).toBe(1);
  });

  it("another organization cannot see, change or delete a customer's key", async () => {
    expect((await as(B, 'GET', 'byok')).json<{ keys: unknown[] }>().keys).toEqual([]);
    // Through its own organization the key does not exist; through A's it is not a member.
    expect((await as(B, 'PATCH', `byok/keys/${keyId}`, { fallback: true })).statusCode).toBe(404);
    expect((await as(B, 'DELETE', `byok/keys/${keyId}`)).statusCode).toBe(404);
    for (const res of [
      await call('GET', `orgs/${A}/byok`, tokens[B] ?? ''),
      await call('PATCH', `orgs/${A}/byok/keys/${keyId}`, tokens[B] ?? '', { fallback: true }),
      await call('DELETE', `orgs/${A}/byok/keys/${keyId}`, tokens[B] ?? ''),
    ])
      expect([403, 404]).toContain(res.statusCode);
    const row = await db().customerProviderKey.findUniqueOrThrow({ where: { id: keyId } });
    expect(row).toMatchObject({ organizationId: A, fallback: false });

    // B's own key for the same provider is a separate key, published for B only.
    const own = await as(B, 'POST', 'byok/keys', { providerId, secret: 'sk-customer-b-7777' });
    expect(own.statusCode).toBe(201);
    const published = (await snapshot()).byok?.keys ?? [];
    expect(published.map((k) => [k.organizationId, k.id]).sort()).toEqual(
      [
        [A, keyId],
        [B, own.json<{ id: string }>().id],
      ].sort(),
    );
    expect(new Set(published.map((k) => k.secret)).size).toBe(2);
  });

  it("the customer's own endpoint must be a public https address in production", async () => {
    const bad = (baseUrl: string) => as(A, 'PATCH', `byok/keys/${keyId}`, { baseUrl });
    // The form of the URL is checked everywhere.
    for (const baseUrl of ['ftp://example.com/v1', 'https://user:pw@example.com/v1', 'nonsense'])
      expect((await bad(baseUrl)).statusCode, baseUrl).toBe(422);
    // In production the address itself is checked: loopback, private ranges, link-local (cloud
    // metadata) and plain http are refused before anything is stored.
    const env = app.get<Env>(ENV);
    const before = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
      for (const baseUrl of [
        'https://127.0.0.1/v1',
        'https://localhost/v1',
        'https://10.0.0.5/v1',
        'https://192.168.1.10:8443/v1',
        'https://169.254.169.254/latest/meta-data',
        'https://[::1]/v1',
        'http://8.8.8.8/v1',
      ]) {
        const res = await bad(baseUrl);
        expect(res.statusCode, baseUrl).toBe(422);
      }
      // A public address by literal IP needs no DNS and is accepted.
      const ok = await bad('https://8.8.8.8/v1');
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ baseUrl: 'https://8.8.8.8/v1' });
    } finally {
      env.NODE_ENV = before;
    }
    expect((await snapshot()).byok?.keys?.find((k) => k.id === keyId)).toMatchObject({
      baseUrl: 'https://8.8.8.8/v1',
    });
    const cleared = await as(A, 'PATCH', `byok/keys/${keyId}`, { baseUrl: null });
    expect(cleared.json()).toMatchObject({ baseUrl: null });
    expect((await snapshot()).byok?.keys?.find((k) => k.id === keyId)).not.toHaveProperty(
      'baseUrl',
    );
  });

  it('the endpoint check is enforced unless NODE_ENV is exactly development or test', async () => {
    const patch = (baseUrl: string) => as(A, 'PATCH', `byok/keys/${keyId}`, { baseUrl });
    const env = app.get<Env>(ENV);
    const parsed = env.NODE_ENV;
    const raw = process.env.NODE_ENV;
    try {
      // An unset NODE_ENV: the env schema turns it into `development`, and it still enforces.
      env.NODE_ENV = 'development';
      delete process.env.NODE_ENV;
      for (const baseUrl of ['https://10.0.0.5/v1', 'https://127.0.0.1/v1', 'http://8.8.8.8/v1'])
        expect((await patch(baseUrl)).statusCode, `unset: ${baseUrl}`).toBe(422);
      // A name of the deployment's own enforces as well.
      process.env.NODE_ENV = 'staging';
      expect((await patch('https://10.0.0.5/v1')).statusCode).toBe(422);
      expect((await patch('http://8.8.8.8/v1')).statusCode).toBe(422);
      // Only a stack that says it is a development or test stack may use its local mocks.
      for (const relaxed of ['development', 'test']) {
        process.env.NODE_ENV = relaxed;
        expect((await patch('http://127.0.0.1:8090/v1')).statusCode, relaxed).toBe(200);
      }
    } finally {
      env.NODE_ENV = parsed;
      if (raw === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = raw;
    }
    expect((await patch('https://8.8.8.8/v1')).statusCode).toBe(200);
  });

  it('fallback, a new secret, disabling and deleting reach the next snapshot', async () => {
    const published = async () => (await snapshot()).byok?.keys?.find((k) => k.id === keyId);
    const before = await published();
    const patched = await as(A, 'PATCH', `byok/keys/${keyId}`, {
      fallback: true,
      secret: 'sk-customer-a-rotated-5678',
    });
    expect(patched.json()).toMatchObject({ fallback: true, secret: '••••5678' });
    expect(patched.body).not.toContain('rotated');
    const after = await published();
    expect(after?.fallback).toBe(true);
    expect(after?.secret).not.toBe(before?.secret);
    expect(decrypt(parseKeyring(MASTER_KEY), after?.secret ?? '', keyId)).toBe(
      'sk-customer-a-rotated-5678',
    );
    expect((await as(A, 'PATCH', `byok/keys/${keyId}`, {})).statusCode).toBe(422);

    await as(A, 'PATCH', `byok/keys/${keyId}`, { enabled: false });
    expect(await published()).toBeUndefined();
    await as(A, 'PATCH', `byok/keys/${keyId}`, { enabled: true });
    expect(await published()).toBeDefined();

    // Turning BYOK off takes every key out of the gateway; the keys stay stored.
    await admin('PUT', 'billing/byok', { enabled: false, feePercent: '7.5' });
    expect((await snapshot()).byok).toBeUndefined();
    expect((await admin('GET', 'billing/byok')).json()).toMatchObject({ keys: 2, customers: 2 });
    await admin('PUT', 'billing/byok', { enabled: true, feePercent: '5' });
    expect((await snapshot()).byok?.keys).toHaveLength(2);
  });

  it("the customer's usage shows what its own keys served, apart from the rest", async () => {
    const at = new Date();
    const row = (id: string, organizationId: string, chargeUsd: string, byokKeyId?: string) => ({
      id,
      createdAt: at,
      organizationId,
      projectId: `prj_${organizationId}`,
      apiKeyId: 'key_x',
      inboundApi: 'openai.chat',
      requestedModel: 'shop/gpt',
      providerId,
      stream: false,
      status: 'success',
      httpStatus: 200,
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: byokKeyId ? '0' : '0.0028',
      chargeUsd,
      latencyMs: 10,
      configVersion: 1,
      gatewayInstance: 'gw',
      ...(byokKeyId ? { byokKeyId } : {}),
    });
    await db().requestLog.createMany({
      data: [
        row('req_byok_1', A, '0.00021', keyId),
        row('req_byok_2', A, '0.00021', keyId),
        row('req_full_1', A, '0.0042'),
        row('req_byok_b', B, '0.5', 'cpk_of_b'),
      ],
    });
    const usage = (await as(A, 'GET', 'usage')).json<{
      totals: { requests: number; costUsd: string };
      byok: Record<string, unknown>;
      recent: { requestId: string; byok?: boolean }[];
    }>();
    expect(usage.totals).toMatchObject({ requests: 3, costUsd: '0.00462000' });
    expect(usage.byok).toEqual({
      requests: 2,
      inputTokens: 2000,
      outputTokens: 200,
      feeUsd: '0.00042000',
    });
    expect(
      usage.recent
        .filter((r) => r.byok)
        .map((r) => r.requestId)
        .sort(),
    ).toEqual(['req_byok_1', 'req_byok_2']);
  });

  it('deleting a key removes it for good, and only for its owner', async () => {
    expect((await as(A, 'DELETE', `byok/keys/${keyId}`)).statusCode).toBe(204);
    expect((await as(A, 'DELETE', `byok/keys/${keyId}`)).statusCode).toBe(404);
    const published = (await snapshot()).byok?.keys ?? [];
    expect(published.map((k) => k.organizationId)).toEqual([B]);
  });
});
