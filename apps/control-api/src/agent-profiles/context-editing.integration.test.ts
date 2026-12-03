/**
 * Provider context editing from an agent profile (card 43.2): the profile's setting reaches the
 * keys its one-click setup created, through the config snapshot, and follows later changes.
 */
import { isDeepStrictEqual } from 'node:util';

import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { profileContextEditing, SnapshotService } from '../snapshot/snapshot.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

describe('profileContextEditing', () => {
  it('is off unless enabled, and fills Anthropic’s defaults', () => {
    expect(profileContextEditing({})).toBeUndefined();
    expect(profileContextEditing({ contextEditing: { enabled: false } })).toBeUndefined();
    expect(profileContextEditing({ contextEditing: { enabled: true } })).toEqual({
      triggerInputTokens: 100_000,
      keepToolUses: 3,
    });
    expect(
      profileContextEditing({ contextEditing: { enabled: true, keepToolUses: 'many' } }),
    ).toBeUndefined();
  });
});

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('context editing from agent profiles', () => {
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
  const snapshotKey = async (keyId: string) =>
    (await app.get(SnapshotService).build()).virtualKeys.find((k) => k.id === keyId);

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
        PUBLIC_GATEWAY_URL: 'https://api.example.com',
      }),
    );
    await app
      .get(PrismaService)
      .client.$executeRawUnsafe(
        'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, agent_profiles, organizations CASCADE',
      );
    await app.init();
    await http().ready();
    token = (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          organizationName: 'Editing',
          name: 'O',
          email: 'editing@example.com',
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
  });

  afterAll(async () => {
    await app.close();
  });

  it('gives the profile’s keys its context editing, and follows later changes', async () => {
    const project = (await call('POST', 'projects', { name: 'Agents' })).json<{ id: string }>().id;
    const invalid = await call('POST', 'agent-profiles', {
      name: 'Bad',
      tool: 'claude-code',
      mainModel: 'claude',
      options: { contextEditing: { enabled: true, keepToolUses: -1 } },
    });
    expect(invalid.statusCode).toBe(422);
    const created = await call('POST', 'agent-profiles', {
      name: 'Long sessions',
      tool: 'claude-code',
      mainModel: 'claude',
      options: {
        contextEditing: { enabled: true, triggerInputTokens: 50_000, keepToolUses: 4 },
      },
    });
    expect(created.statusCode).toBe(201);
    const profile = created.json<{ id: string; options: unknown }>();
    expect(profile.options).toEqual({
      contextEditing: { enabled: true, triggerInputTokens: 50_000, keepToolUses: 4 },
    });

    const setup = await call('POST', `agent-profiles/${profile.id}/setup`, { projectId: project });
    expect(setup.statusCode).toBe(201);
    const keyId = setup.json<{ keyId: string }>().keyId;
    expect((await snapshotKey(keyId))?.contextEditing).toEqual({
      triggerInputTokens: 50_000,
      keepToolUses: 4,
    });

    // A key made by hand does not get it.
    const own = await call('POST', 'keys', { name: 'by hand', projectId: project });
    expect((await snapshotKey(own.json<{ id: string }>().id))?.contextEditing).toBeUndefined();

    // Switching it off on the profile reaches the key with the next snapshot.
    await call('PATCH', `agent-profiles/${profile.id}`, {
      options: { contextEditing: { enabled: false } },
    });
    expect((await snapshotKey(keyId))?.contextEditing).toBeUndefined();

    // Deleting the profile keeps the key, without the option.
    await call('PATCH', `agent-profiles/${profile.id}`, {
      options: { contextEditing: { enabled: true } },
    });
    expect((await snapshotKey(keyId))?.contextEditing).toEqual({
      triggerInputTokens: 100_000,
      keepToolUses: 3,
    });
    expect((await call('DELETE', `agent-profiles/${profile.id}`)).statusCode).toBe(204);
    const kept = await snapshotKey(keyId);
    expect(kept).toBeDefined();
    expect(kept?.contextEditing).toBeUndefined();
  });

  it('every profile change reaches the published snapshot at once, not with the periodic rebuild', async () => {
    // The published version (what gateways load), never a fresh build(): each change must have
    // scheduled a rebuild by itself. The periodic safety net runs every 30 s; the deadline here
    // is far shorter.
    const published = async (keyId: string) => {
      const latest = await app.get(SnapshotService).latest();
      const snapshot = latest?.snapshot as {
        virtualKeys?: { id: string; contextEditing?: unknown }[];
      };
      return snapshot.virtualKeys?.find((k) => k.id === keyId);
    };
    const eventually = async (check: () => Promise<boolean>, deadlineMs = 5_000) => {
      const until = Date.now() + deadlineMs;
      for (;;) {
        if (await check()) return;
        if (Date.now() > until) throw new Error('the published snapshot did not follow in time');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const project = (await call('POST', 'projects', { name: 'Published' })).json<{ id: string }>()
      .id;
    const profile = (
      await call('POST', 'agent-profiles', {
        name: 'Published profile',
        tool: 'claude-code',
        mainModel: 'claude',
        options: { contextEditing: { enabled: true, keepToolUses: 5 } },
      })
    ).json<{ id: string }>();

    // Setup creates the key and then links it to the profile: the version published afterwards
    // has the key with the profile's option.
    const keyId = (
      await call('POST', `agent-profiles/${profile.id}/setup`, { projectId: project })
    ).json<{ keyId: string }>().keyId;
    await eventually(async () =>
      isDeepStrictEqual((await published(keyId))?.contextEditing, {
        triggerInputTokens: 100_000,
        keepToolUses: 5,
      }),
    );

    // An update.
    await call('PATCH', `agent-profiles/${profile.id}`, {
      options: { contextEditing: { enabled: true, keepToolUses: 2 } },
    });
    await eventually(async () =>
      isDeepStrictEqual((await published(keyId))?.contextEditing, {
        triggerInputTokens: 100_000,
        keepToolUses: 2,
      }),
    );

    // A removal: the key stays, without the option.
    expect((await call('DELETE', `agent-profiles/${profile.id}`)).statusCode).toBe(204);
    await eventually(async () => {
      const key = await published(keyId);
      return key !== undefined && key.contextEditing === undefined;
    });
  }, 30_000);
});
