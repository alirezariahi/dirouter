/**
 * The gateway settings are instance-wide (proxy, tracing endpoints, body logging, prices, fail
 * modes), so they belong to the operator. The owner of a customer organization, which every
 * self-service portal sign-up is, can neither read nor change them: not through the settings
 * routes, not through an import or a rollback, and not by reading a version or an export.
 */
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PASSWORD = 'a-long-enough-password';
const PROXY = 'http://proxy-user:proxy-secret@proxy.operator.internal:3128';

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('gateway settings belong to the operator', () => {
  let app: NestFastifyApplication;
  let platformOrg = '';
  const customerOrg = 'org_cfg_customer';
  const tokens: Record<string, string> = {};
  const db = () => app.get(PrismaService).client;
  const http = () => app.getHttpAdapter().getInstance();
  const login = async (email: string) =>
    (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: PASSWORD },
      })
    ).json<{ accessToken: string }>().accessToken;
  const call = (
    method: 'GET' | 'PUT' | 'POST',
    who: string,
    org: string,
    path: string,
    payload?: object,
  ) =>
    http().inject({
      method,
      url: `/api/v1/orgs/${org}/config/${path}`,
      headers: { authorization: `Bearer ${tokens[who] ?? ''}` },
      ...(payload ? { payload } : {}),
    });
  const stored = async () =>
    (await app.get(SnapshotService).gatewaySettings()) as Record<string, unknown>;
  const member = async (id: string, organizationId: string, role: 'OWNER' | 'ADMIN') => {
    await db().user.create({
      data: {
        id: `usr_${id}`,
        email: `${id}@cfg.example.com`,
        name: id,
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    await db().membership.create({
      data: { id: `mem_${id}`, userId: `usr_${id}`, organizationId, role },
    });
    tokens[id] = await login(`${id}@cfg.example.com`);
  };

  beforeAll(async () => {
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY: generateKey(),
        KEY_PEPPER: 'r'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
      }),
    );
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, organizations, gateway_settings CASCADE',
    );
    await app.init();
    await http().ready();
    // The setup organization is the operator's (isPlatform).
    await http().inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        organizationName: 'Operator',
        name: 'O',
        email: 'op@cfg.example.com',
        password: PASSWORD,
      },
    });
    tokens.operator = await login('op@cfg.example.com');
    platformOrg =
      (
        await http().inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${tokens.operator}` },
        })
      ).json<{ organizations: { id: string }[] }>().organizations[0]?.id ?? '';
    // A customer organization as a portal sign-up creates it: prepaid, its user is the OWNER.
    await db().organization.create({
      data: { id: customerOrg, name: 'Customer', slug: 'cfg-customer', prepaid: true },
    });
    await member('customer', customerOrg, 'OWNER');
    await member('opadmin', platformOrg, 'ADMIN');
    // The operator sets a proxy whose URL carries credentials.
    const put = await call('PUT', 'operator', platformOrg, 'settings', {
      proxy: { url: PROXY },
      failMode: 'open',
    });
    expect(put.statusCode).toBe(200);
  });

  afterAll(async () => {
    await db().$executeRawUnsafe('TRUNCATE gateway_settings');
    await app.close();
  });

  it('refuses the customer owner reading or writing the settings', async () => {
    const read = await call('GET', 'customer', customerOrg, 'settings');
    expect(read.statusCode).toBe(403);
    expect(read.body).not.toContain('proxy.operator.internal');
    const write = await call('PUT', 'customer', customerOrg, 'settings', {
      proxy: { url: 'http://attacker.example.com:3128' },
      logBodies: true,
    });
    expect(write.statusCode).toBe(403);
    expect(await stored()).toEqual({ proxy: { url: PROXY }, failMode: 'open' });
    expect(
      await db().auditLog.count({
        where: { organizationId: customerOrg, action: 'config.settings_updated' },
      }),
    ).toBe(0);
  });

  it('leaves the settings out of what the customer reads: versions, diffs and exports', async () => {
    const list = await call('GET', 'customer', customerOrg, 'versions');
    expect(list.statusCode).toBe(200);
    const versions = list.json<{ version: number; reason: string | null }[]>();
    expect(versions.length).toBeGreaterThan(0);
    // Reasons of versions others published are not shown.
    expect(versions.every((row) => row.reason === null)).toBe(true);
    const latest = versions[0]?.version ?? 0;
    const version = await call('GET', 'customer', customerOrg, `versions/${String(latest)}`);
    expect(version.statusCode).toBe(200);
    expect(version.json<{ snapshot: object }>().snapshot).not.toHaveProperty('settings');
    // The latest version is the operator's settings change: nothing of it shows in the diff.
    const diff = await call('GET', 'customer', customerOrg, `versions/${String(latest)}/diff`);
    expect(diff.statusCode).toBe(200);
    expect(
      diff
        .json<{ changes: { path: string }[] }>()
        .changes.filter((c) => c.path.startsWith('settings')),
    ).toEqual([]);
    const exported = await call('GET', 'customer', customerOrg, 'export.yaml');
    expect(exported.statusCode).toBe(200);
    expect(JSON.parse(exported.json<{ yaml: string }>().yaml)).not.toHaveProperty('settings');
    for (const res of [version, diff, exported])
      expect(res.body).not.toContain('proxy.operator.internal');
    // The operator still sees the settings and every reason.
    const own = await call('GET', 'operator', platformOrg, `versions/${String(latest)}`);
    expect(own.body).toContain('proxy.operator.internal');
    const operatorList = await call('GET', 'operator', platformOrg, 'versions');
    expect(
      operatorList.json<{ reason: string | null }[]>().every((row) => row.reason !== null),
    ).toBe(true);
  });

  it('refuses a customer import that carries settings and accepts one without', async () => {
    const exported = await call('GET', 'customer', customerOrg, 'export.yaml');
    const doc = JSON.parse(exported.json<{ yaml: string }>().yaml) as Record<string, unknown>;
    const withSettings = await call('POST', 'customer', customerOrg, 'import.yaml', {
      yaml: JSON.stringify({ ...doc, settings: { proxy: { url: 'http://attacker.example.com' } } }),
    });
    expect(withSettings.statusCode).toBe(403);
    expect(await stored()).toEqual({ proxy: { url: PROXY }, failMode: 'open' });
    const plain = await call('POST', 'customer', customerOrg, 'import.yaml', {
      yaml: exported.json<{ yaml: string }>().yaml,
      reason: 'customer import',
    });
    expect(plain.statusCode).toBe(200);
    const published = await app.get(SnapshotService).latest();
    expect((published?.snapshot as { settings: unknown }).settings).toMatchObject({
      proxy: { url: PROXY },
      failMode: 'open',
    });
    // The customer sees the reason of the version it published itself.
    const list = await call('GET', 'customer', customerOrg, 'versions');
    const imported = plain.json<{ version: number }>().version;
    expect(
      list.json<{ version: number; reason: string | null }[]>().find((r) => r.version === imported)
        ?.reason,
    ).toBe('import: customer import');
  });

  it('keeps the current settings when the customer rolls back to a version with others', async () => {
    const older = (await app.get(SnapshotService).latest())?.version ?? 0;
    const changed = await call('PUT', 'operator', platformOrg, 'settings', {
      proxy: { url: PROXY },
      failMode: 'closed',
    });
    expect(changed.statusCode).toBe(200);
    const rolled = await call(
      'POST',
      'customer',
      customerOrg,
      `versions/${String(older)}/rollback`,
      {
        reason: 'customer rollback',
      },
    );
    expect(rolled.statusCode).toBe(200);
    const published = await app.get(SnapshotService).latest();
    expect((published?.snapshot as { settings: unknown }).settings).toMatchObject({
      proxy: { url: PROXY },
      failMode: 'closed',
    });
    // A document whose settings differ is still refused through the operator-only rule.
    const exported = await call('GET', 'customer', customerOrg, 'export.yaml');
    const doc = JSON.parse(exported.json<{ yaml: string }>().yaml) as Record<string, unknown>;
    const sneaky = await call('POST', 'customer', customerOrg, 'import.yaml', {
      yaml: JSON.stringify({ ...doc, settings: { failMode: 'open' } }),
    });
    expect(sneaky.statusCode).toBe(403);
  });

  it('refuses a platform member who is not the owner a settings change', async () => {
    expect((await call('GET', 'opadmin', platformOrg, 'settings')).statusCode).toBe(200);
    const write = await call('PUT', 'opadmin', platformOrg, 'settings', { failMode: 'open' });
    expect(write.statusCode).toBe(403);
  });

  it('lets the platform owner change the settings, by PUT and by rollback, with checked URLs', async () => {
    const bad = await call('PUT', 'operator', platformOrg, 'settings', {
      proxy: { url: PROXY },
      tracing: { enabled: true, endpoint: 'https://user:pw@collector.example.com/v1/traces' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain('tracing.endpoint');
    const withOpen = await call('PUT', 'operator', platformOrg, 'settings', {
      proxy: { url: PROXY },
      failMode: 'open',
      // The operator may point the gateway at its own collector on the private network.
      tracing: { enabled: true, endpoint: 'http://otel-collector:4318/v1/traces' },
    });
    expect(withOpen.statusCode).toBe(200);
    const openVersion = withOpen.json<{ version: number }>().version;
    await call('PUT', 'operator', platformOrg, 'settings', { proxy: { url: PROXY } });
    const rolled = await call(
      'POST',
      'operator',
      platformOrg,
      `versions/${String(openVersion)}/rollback`,
      { reason: 'operator rollback' },
    );
    expect(rolled.statusCode).toBe(200);
    const published = await app.get(SnapshotService).latest();
    expect((published?.snapshot as { settings: { failMode?: string } }).settings.failMode).toBe(
      'open',
    );
    const read = await call('GET', 'operator', platformOrg, 'settings');
    expect(read.statusCode).toBe(200);
    expect(read.json<{ stored: unknown }>().stored).toMatchObject({ proxy: { url: PROXY } });
  });
});
