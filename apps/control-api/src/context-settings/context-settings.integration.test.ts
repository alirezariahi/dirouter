/**
 * Context overflow handling over HTTP (card 43.3): the default is the error, and the
 * organization's choice reaches every one of its keys in the config snapshot.
 */
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('context overflow settings over HTTP', () => {
  let app: NestFastifyApplication;
  let token = '';
  let org = '';

  const http = () => app.getHttpAdapter().getInstance();
  const call = (method: string, url: string, body?: unknown) =>
    http().inject({
      method: method as 'GET',
      url: `/api/v1/orgs/${org}/${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    });
  const keyOf = async () =>
    (await app.get(SnapshotService).build()).virtualKeys.find((k) => k.organizationId === org);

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
      }),
    );
    await app
      .get(PrismaService)
      .client.$executeRawUnsafe(
        'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, organizations CASCADE',
      );
    await app.init();
    await http().ready();
    token = (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          organizationName: 'Overflow',
          name: 'O',
          email: 'overflow@example.com',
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
    const project = (await call('POST', 'projects', { name: 'P' })).json<{ id: string }>().id;
    await call('POST', 'keys', { name: 'k', projectId: project });
  });

  afterAll(async () => {
    await app.close();
  });

  it('defaults to the error, which keys carry as no setting at all', async () => {
    expect((await call('GET', 'context/settings')).json()).toEqual({
      overflow: 'error',
      summaryModel: null,
    });
    const key = await keyOf();
    expect(key).toBeDefined();
    expect(key?.contextOverflow).toBeUndefined();
  });

  it('sets truncate or summarize, and the snapshot gives every key the choice', async () => {
    expect(
      (await call('PUT', 'context/settings', { overflow: 'summarize', summaryModel: null }))
        .statusCode,
    ).toBe(422);
    const truncate = await call('PUT', 'context/settings', {
      overflow: 'truncate',
      summaryModel: null,
    });
    expect(truncate.statusCode).toBe(200);
    expect((await keyOf())?.contextOverflow).toEqual({ mode: 'truncate' });

    const summarize = await call('PUT', 'context/settings', {
      overflow: 'summarize',
      summaryModel: 'openai/gpt-4.1-mini',
    });
    expect(summarize.json()).toEqual({
      overflow: 'summarize',
      summaryModel: 'openai/gpt-4.1-mini',
    });
    expect((await keyOf())?.contextOverflow).toEqual({
      mode: 'summarize',
      summaryModel: 'openai/gpt-4.1-mini',
    });

    await call('PUT', 'context/settings', { overflow: 'error', summaryModel: null });
    expect((await keyOf())?.contextOverflow).toBeUndefined();
    const audit = await app.get(PrismaService).client.auditLog.count({
      where: { organizationId: org, action: 'context.settings_updated' },
    });
    expect(audit).toBe(3);
  });
});
