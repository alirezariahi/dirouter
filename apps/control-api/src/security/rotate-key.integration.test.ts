/**
 * MASTER_KEY rotation re-encrypts the secrets of every organization, so only the owner of the
 * operator's (platform) organization may run it; a customer who owns their own organization may not.
 */
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PASSWORD = 'a-long-enough-password';

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('MASTER_KEY rotation over HTTP', () => {
  let app: NestFastifyApplication;
  let platformOrg = '';
  const customerOrg = 'org_rk_customer';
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
  const rotate = (token: string, org: string) =>
    http().inject({
      method: 'POST',
      url: `/api/v1/orgs/${org}/security/rotate-key`,
      headers: { authorization: `Bearer ${token}` },
    });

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
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, organizations CASCADE',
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
        email: 'op@rk.example.com',
        password: PASSWORD,
      },
    });
    tokens.operator = await login('op@rk.example.com');
    platformOrg =
      (
        await http().inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${tokens.operator}` },
        })
      ).json<{ organizations: { id: string }[] }>().organizations[0]?.id ?? '';
    // A customer who owns their own organization.
    await db().organization.create({
      data: { id: customerOrg, name: 'Customer', slug: 'rk-customer' },
    });
    await db().user.create({
      data: {
        id: 'usr_rk_customer',
        email: 'owner@customer.example.com',
        name: 'C',
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    await db().membership.create({
      data: {
        id: 'mem_rk_customer',
        userId: 'usr_rk_customer',
        organizationId: customerOrg,
        role: 'OWNER',
      },
    });
    tokens.customer = await login('owner@customer.example.com');
  });

  afterAll(async () => {
    await app.close();
  });

  it('refuses the owner of a customer organization and writes no audit row', async () => {
    const res = await rotate(tokens.customer ?? '', customerOrg);
    expect(res.statusCode).toBe(403);
    expect(
      await db().auditLog.count({
        where: { organizationId: customerOrg, action: 'security.master_key_rotated' },
      }),
    ).toBe(0);
  });

  it('lets the owner of the platform organization rotate', async () => {
    const res = await rotate(tokens.operator ?? '', platformOrg);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ keyVersion: expect.any(Number) as number });
  });
});
