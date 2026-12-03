/**
 * Controls on MCP tools over HTTP (epic 38): virtual servers (card 38.2), validated, audited and
 * published in the snapshot.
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

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('MCP tool controls over HTTP', () => {
  let app: NestFastifyApplication;
  let token = '';
  let org = '';
  let userId = '';
  const ids = { github: '', files: '', agent: '', team: '', project: '', key: '' };

  const http = () => app.getHttpAdapter().getInstance();
  const call = (method: string, url: string, body?: unknown, bearer = token) =>
    http().inject({
      method: method as 'GET',
      url: `/api/v1/orgs/${org}/${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    });
  const db = () => app.get(PrismaService).client;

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
        'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, teams, mcp_servers, mcp_tool_calls, mcp_virtual_servers, wallet_transactions, wallets, organizations CASCADE',
      );
    await app.init();
    await http().ready();
    token = (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          organizationName: 'Tools',
          name: 'O',
          email: 'tools@example.com',
          password: 'a-long-enough-password',
        },
      })
    ).json<{ accessToken: string }>().accessToken;
    const me = (
      await http().inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${token}` },
      })
    ).json<{ id: string; organizations: { id: string }[] }>();
    org = me.organizations[0]?.id ?? '';
    userId = me.id;
    for (const [name, slug, transport] of [
      ['GitHub', 'github', 'streamable-http'],
      ['Files', 'files', 'streamable-http'],
      ['Agent', 'agent', 'a2a'],
    ] as const) {
      const res = await call('POST', 'mcp/servers', {
        name,
        slug,
        transport,
        url: `http://mcp.internal/${slug}`,
      });
      ids[slug] = res.json<{ id: string }>().id;
    }
    const team = await db().team.create({
      data: { id: 'team_tools', organizationId: org, name: 'Dev', slug: 'dev' },
    });
    const project = await db().project.create({
      data: { id: 'prj_tools', organizationId: org, teamId: team.id, name: 'P', slug: 'p' },
    });
    const key = await db().apiKey.create({
      data: {
        id: 'key_tools',
        organizationId: org,
        projectId: project.id,
        name: 'k',
        prefix: 'dr-tools',
        hash: 'h'.repeat(64),
        createdById: userId,
      },
    });
    Object.assign(ids, { team: team.id, project: project.id, key: key.id });
  });

  afterAll(async () => {
    await app.close();
  });

  describe('virtual servers (card 38.2)', () => {
    let id = '';

    it('stores a toolset from two servers with aliases and publishes it in the snapshot', async () => {
      const res = await call('POST', 'mcp/virtual-servers', {
        name: 'Dev tools',
        slug: 'dev-tools',
        tools: [
          {
            serverId: ids.github,
            tool: 'create_issue',
            alias: 'new_issue',
            description: 'File it',
          },
          { serverId: ids.files, tool: 'read' },
        ],
        teamIds: [ids.team],
        keyIds: [ids.key],
      });
      expect(res.statusCode).toBe(201);
      id = res.json<{ id: string }>().id;
      expect(res.json()).toMatchObject({
        slug: 'dev-tools',
        endpoint: '/mcp/v/dev-tools',
        enabled: true,
        teamIds: [ids.team],
        keyIds: [ids.key],
      });
      const snapshot = await app.get(SnapshotService).build();
      expect(snapshot.mcpControls?.virtualServers).toEqual([
        expect.objectContaining({
          id,
          organizationId: org,
          slug: 'dev-tools',
          tools: [
            {
              serverId: ids.github,
              tool: 'create_issue',
              alias: 'new_issue',
              description: 'File it',
            },
            { serverId: ids.files, tool: 'read' },
          ],
          teamIds: [ids.team],
          projectIds: [],
          keyIds: [ids.key],
        }),
      ]);
      const audit = await db().auditLog.findFirst({
        where: { action: 'mcp_virtual_server.created', targetId: id },
      });
      expect(audit?.actorUserId).toBe(userId);
    });

    it('refuses unknown servers, A2A agents, duplicate names, foreign ids and taken slugs', async () => {
      const bad = async (body: Record<string, unknown>) =>
        (await call('POST', 'mcp/virtual-servers', { name: 'X', slug: 'x', ...body })).statusCode;
      expect(await bad({ tools: [{ serverId: 'mcp_nope', tool: 'a' }] })).toBe(422);
      expect(await bad({ tools: [{ serverId: ids.agent, tool: 'a' }] })).toBe(422);
      expect(
        await bad({
          tools: [
            { serverId: ids.github, tool: 'a', alias: 'same' },
            { serverId: ids.files, tool: 'b', alias: 'same' },
          ],
        }),
      ).toBe(422);
      expect(await bad({ tools: [{ serverId: ids.github, tool: 'a', alias: 'bad name' }] })).toBe(
        422,
      );
      expect(await bad({ tools: [], teamIds: ['team_elsewhere'] })).toBe(422);
      expect(await bad({ tools: [], slug: 'dev-tools' })).toBe(409);
    });

    it('updates, disables and deletes', async () => {
      const patched = await call('PATCH', `mcp/virtual-servers/${id}`, {
        enabled: false,
        tools: [{ serverId: ids.files, tool: 'read', alias: 'read_file' }],
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({
        enabled: false,
        tools: [{ serverId: ids.files, tool: 'read', alias: 'read_file' }],
      });
      expect((await call('GET', 'mcp/virtual-servers')).json()).toHaveLength(1);
      expect((await call('DELETE', `mcp/virtual-servers/${id}`)).statusCode).toBe(204);
      expect((await call('GET', `mcp/virtual-servers/${id}`)).statusCode).toBe(404);
      expect((await app.get(SnapshotService).build()).mcpControls).toBeUndefined();
    });
  });
});
