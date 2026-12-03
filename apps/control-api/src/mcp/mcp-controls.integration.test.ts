/**
 * Controls on MCP tools over HTTP (epic 38): virtual servers (card 38.2), tool access policies
 * (card 38.4), the approvals inbox (card 38.5) and per-tool limits, prices and costs (card 38.6),
 * validated, audited and published.
 */
import { type McpApprovalEvent, mcpApprovalKey } from '@dirouter/contracts';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TokenService } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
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
        'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, teams, mcp_servers, mcp_tool_calls, mcp_virtual_servers, mcp_tool_policies, mcp_tool_approvals, mcp_tool_limits, notification_channels, wallet_transactions, wallets, organizations CASCADE',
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

  describe('tool access policies (card 38.4)', () => {
    const deleteForAdmins = {
      name: 'Delete only for admins',
      effect: 'deny',
      condition: "tool.upstream.startsWith('delete') && identity.role != 'admin'",
      message: 'Only admins may delete',
    };
    let id = '';

    it('refuses a condition the gateway could not compile', async () => {
      const res = await call('POST', 'mcp/policies', { ...deleteForAdmins, condition: 'tool.x' });
      expect(res.statusCode).toBe(422);
      expect(res.body).toMatch(/unknown field 'tool.x'/);
      expect(
        (
          await call('POST', 'mcp/policies', {
            ...deleteForAdmins,
            condition: "request.model == 'a'",
          })
        ).statusCode,
      ).toBe(422);
    });

    it("stores a policy, audits it and publishes it with the members' roles", async () => {
      const res = await call('POST', 'mcp/policies', deleteForAdmins);
      expect(res.statusCode).toBe(201);
      id = res.json<{ id: string }>().id;
      expect(res.json()).toMatchObject({ mode: 'enforce', effect: 'deny', priority: 10 });
      const controls = (await app.get(SnapshotService).build()).mcpControls;
      expect(controls?.policies).toEqual([
        expect.objectContaining({ id, organizationId: org, mode: 'enforce', effect: 'deny' }),
      ]);
      expect(controls?.roles).toContainEqual({ organizationId: org, userId, role: 'owner' });
      expect(
        await db().auditLog.count({ where: { action: 'mcp_tool_policy.created', targetId: id } }),
      ).toBe(1);
    });

    it('evaluates "delete only for the admin role" against sample calls', async () => {
      const sample = (role: string, tool: string) =>
        call('POST', 'mcp/policies/evaluate', {
          identity: { role },
          tool: { name: tool },
        });
      expect((await sample('member', 'github__delete_repo')).json()).toEqual({
        effect: 'deny',
        decidedBy: { id, name: 'Delete only for admins' },
        logOnly: [],
      });
      expect((await sample('admin', 'github__delete_repo')).json()).toMatchObject({
        effect: 'allow',
        decidedBy: null,
      });
      expect((await sample('member', 'github__list_repos')).json()).toMatchObject({
        effect: 'allow',
      });
    });

    it('switches to log-only: the evaluation is recorded, nothing is denied, the change is audited', async () => {
      const patched = await call('PATCH', `mcp/policies/${id}`, { mode: 'log_only' });
      expect(patched.json()).toMatchObject({ mode: 'log_only' });
      const res = await call('POST', 'mcp/policies/evaluate', {
        identity: { role: 'member' },
        tool: { name: 'github__delete_repo' },
      });
      expect(res.json()).toEqual({
        effect: 'allow',
        decidedBy: null,
        logOnly: [{ id, name: 'Delete only for admins', effect: 'deny' }],
      });
      const audit = await db().auditLog.findFirst({
        where: { action: 'mcp_tool_policy.updated', targetId: id },
      });
      expect(audit?.diff).toEqual({ mode: 'log_only' });
      expect((await app.get(SnapshotService).build()).mcpControls?.policies?.[0]?.mode).toBe(
        'log_only',
      );
    });

    it('tries unsaved policies and deletes', async () => {
      const res = await call('POST', 'mcp/policies/evaluate', {
        tool: { name: 'files__write', args: { path: '/etc/hosts' } },
        policies: [
          { name: 'no etc', effect: 'deny', condition: "tool.args.path.startsWith('/etc')" },
        ],
      });
      expect(res.json()).toMatchObject({ effect: 'deny', decidedBy: { name: 'no etc' } });
      expect((await call('DELETE', `mcp/policies/${id}`)).statusCode).toBe(204);
      expect((await call('GET', 'mcp/policies')).json()).toEqual([]);
    });
  });

  describe('approval of sensitive calls (card 38.5)', () => {
    const channel = 'nch_tools_tg';
    /** A member whose key makes the sensitive calls (the approver is somebody else). */
    const requester = { user: 'usr_tools_requester', key: 'key_tools_requester' };
    /** A waiting call, as the gateway stores it in Valkey and the worker in the inbox. */
    const waiting = async (
      id: string,
      deadlineInMs: number,
      organizationId = org,
      madeFor: { virtualKeyId: string; userId?: string } = {
        virtualKeyId: requester.key,
        userId: requester.user,
      },
    ) => {
      const now = Date.now();
      const event: McpApprovalEvent = {
        type: 'requested',
        id,
        organizationId,
        projectId: ids.project,
        ...madeFor,
        serverId: ids.github,
        tool: 'delete_repo',
        toolName: 'github__delete_repo',
        arguments: { repo: 'acme/web' },
        policyId: 'mtp_x',
        policyName: 'Deletes need a human',
        channelIds: [channel],
        requestedAt: new Date(now).toISOString(),
        deadline: new Date(now + deadlineInMs).toISOString(),
      };
      await app.get(ValkeyService).client.hset(mcpApprovalKey(id), {
        status: 'pending',
        organizationId,
        deadline: String(now + deadlineInMs),
        request: JSON.stringify(event),
      });
      return event;
    };
    const status = (id: string) => app.get(ValkeyService).client.hget(mcpApprovalKey(id), 'status');

    beforeAll(async () => {
      await db().user.create({
        data: { id: requester.user, email: 'requester@example.com', name: 'R', passwordHash: 'x' },
      });
      await db().membership.create({
        data: {
          id: 'mem_tools_requester',
          userId: requester.user,
          organizationId: org,
          role: 'ADMIN',
        },
      });
      await db().apiKey.create({
        data: {
          id: requester.key,
          organizationId: org,
          projectId: ids.project,
          name: 'requester',
          prefix: 'dr-req',
          hash: 'r'.repeat(64),
          createdById: requester.user,
        },
      });
      await db().notificationChannel.create({
        data: {
          id: channel,
          organizationId: org,
          name: 'tg',
          type: 'telegram',
          config: { botToken: 'x', chatId: 1 },
        },
      });
    });

    it('stores an approval policy with its deadline and channels', async () => {
      const bad = await call('POST', 'mcp/policies', {
        name: 'x',
        effect: 'approval',
        condition: 'true',
        approvalChannelIds: ['nch_elsewhere'],
      });
      expect(bad.statusCode).toBe(422);
      const res = await call('POST', 'mcp/policies', {
        name: 'Deletes need a human',
        effect: 'approval',
        condition: "tool.upstream.startsWith('delete')",
        approvalTimeoutSeconds: 120,
        approvalChannelIds: [channel],
      });
      expect(res.statusCode).toBe(201);
      const controls = (await app.get(SnapshotService).build()).mcpControls;
      expect(controls?.policies).toContainEqual(
        expect.objectContaining({
          effect: 'approval',
          approvalTimeoutSeconds: 120,
          approvalChannelIds: [channel],
        }),
      );
      expect(
        (await call('DELETE', `mcp/policies/${res.json<{ id: string }>().id}`)).statusCode,
      ).toBe(204);
    });

    it('approving records the approver and the time in the audit log', async () => {
      const id = 'mca_tools_1';
      await waiting(id, 60_000);
      // The worker has not stored it yet: the inbox entry comes from the request in Valkey.
      const before = Date.now();
      const res = await call('POST', `mcp/approvals/${id}/approve`, { comment: 'go ahead' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id,
        status: 'approved',
        toolName: 'github__delete_repo',
        decidedBy: { id: userId, email: 'tools@example.com' },
        comment: 'go ahead',
      });
      expect(await status(id)).toBe('approved');
      const audit = await db().auditLog.findFirstOrThrow({
        where: { action: 'mcp_approval.approved', targetId: id },
      });
      expect(audit.actorUserId).toBe(userId);
      expect(audit.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1_000);
      expect(audit.diff).toMatchObject({
        tool: 'github__delete_repo',
        decision: 'approved',
        approverId: userId,
        decidedAt: audit.createdAt.toISOString(),
        comment: 'go ahead',
      });
      // A second decision changes nothing.
      expect((await call('POST', `mcp/approvals/${id}/reject`, {})).statusCode).toBe(409);
    });

    it('rejects, lists the inbox and refuses after the deadline', async () => {
      await waiting('mca_tools_2', 60_000);
      await waiting('mca_tools_3', 60_000);
      expect((await call('GET', 'mcp/approvals/pending-count')).json()).toEqual({ pending: 0 });
      // The worker stores both requests for the inbox.
      for (const id of ['mca_tools_2', 'mca_tools_3'])
        await db().mcpToolApproval.create({
          data: {
            id,
            organizationId: org,
            projectId: ids.project,
            apiKeyId: ids.key,
            serverId: ids.github,
            tool: 'delete_repo',
            toolName: 'github__delete_repo',
            arguments: {},
            policyId: 'mtp_x',
            policyName: 'p',
            requestedAt: new Date(),
            deadline: new Date(Date.now() + 60_000),
          },
        });
      expect((await call('GET', 'mcp/approvals/pending-count')).json()).toEqual({ pending: 2 });
      expect(
        (await call('GET', 'mcp/approvals?status=pending'))
          .json<{ id: string }[]>()
          .map((a) => a.id),
      ).toEqual(expect.arrayContaining(['mca_tools_2', 'mca_tools_3']));
      const rejected = await call('POST', 'mcp/approvals/mca_tools_2/reject', { comment: 'no' });
      expect(rejected.json()).toMatchObject({ status: 'rejected', comment: 'no' });
      expect(await status('mca_tools_2')).toBe('rejected');
      expect(
        await db().auditLog.count({
          where: { action: 'mcp_approval.rejected', targetId: 'mca_tools_2', actorUserId: userId },
        }),
      ).toBe(1);

      await waiting('mca_tools_late', -1);
      const late = await call('POST', 'mcp/approvals/mca_tools_late/approve', {});
      expect(late.statusCode).toBe(409);
      expect(await status('mca_tools_late')).toBe('expired');
      // Another organization's request is not found.
      await waiting('mca_foreign', 60_000, 'org_somebody_else');
      expect((await call('POST', 'mcp/approvals/mca_foreign/approve', {})).statusCode).toBe(404);
      expect(await status('mca_foreign')).toBe('pending');
    });

    it('a management token cannot decide, and nobody decides a call made for themselves', async () => {
      // A service account with every MCP scope is still not a person.
      const account = await call('POST', 'service-accounts', { name: 'robot', role: 'ADMIN' });
      expect(account.statusCode).toBe(201);
      const issued = await call(
        'POST',
        `service-accounts/${account.json<{ id: string }>().id}/tokens`,
        { name: 'ci', scopes: ['mcp:read', 'mcp:write'] },
      );
      expect(issued.statusCode, issued.body).toBe(201);
      const robot = issued.json<{ token: string }>().token;
      await waiting('mca_tools_robot', 60_000);
      expect((await call('GET', 'mcp/approvals', undefined, robot)).statusCode).toBe(200);
      for (const decision of ['approve', 'reject']) {
        const res = await call('POST', `mcp/approvals/mca_tools_robot/${decision}`, {}, robot);
        expect(res.statusCode).toBe(403);
      }
      expect(await status('mca_tools_robot')).toBe('pending');

      // The call is made for the approver (named by the gateway, or the creator of the key).
      await waiting('mca_tools_self', 60_000, org, { virtualKeyId: ids.key, userId });
      await waiting('mca_tools_own_key', 60_000, org, { virtualKeyId: ids.key });
      for (const id of ['mca_tools_self', 'mca_tools_own_key'])
        for (const decision of ['approve', 'reject']) {
          const res = await call('POST', `mcp/approvals/${id}/${decision}`, {});
          expect(res.statusCode, `${id} ${decision}`).toBe(403);
          expect(res.json<{ detail: string }>().detail).toMatch(/another approver/);
          expect(await status(id)).toBe('pending');
        }
      // Another approver may: the requester decides the call made for the operator.
      const other = await new TokenService('j'.repeat(32)).signAccess({
        sub: requester.user,
        email: 'requester@example.com',
      });
      const approved = await call('POST', 'mcp/approvals/mca_tools_self/approve', {}, other);
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toMatchObject({
        status: 'approved',
        decidedBy: { id: requester.user },
      });
      // …while a call made for the requester stays the operator's to decide.
      await waiting('mca_tools_theirs', 60_000);
      expect(
        (await call('POST', 'mcp/approvals/mca_tools_theirs/reject', {}, other)).statusCode,
      ).toBe(403);
      expect((await call('POST', 'mcp/approvals/mca_tools_theirs/reject', {})).statusCode).toBe(
        200,
      );
    });
  });

  describe('per-tool limits, prices and costs (card 38.6)', () => {
    it('stores limits and prices and publishes them in the snapshot', async () => {
      const ten = await call('POST', 'mcp/tool-limits', {
        tool: 'github__create_issue',
        requestsPerMinute: 10,
      });
      expect(ten.statusCode).toBe(201);
      expect(ten.json()).toMatchObject({ perKey: true, requestsPerMinute: 10, priceUsd: null });
      const priced = await call('POST', 'mcp/tool-limits', {
        tool: 'files__*',
        keyId: ids.key,
        perKey: false,
        priceUsd: '0.05',
      });
      expect(priced.json()).toMatchObject({ priceUsd: '0.05000000', keyId: ids.key });
      const limits = (await app.get(SnapshotService).build()).mcpControls?.toolLimits;
      expect(limits).toEqual(
        expect.arrayContaining([
          {
            id: ten.json<{ id: string }>().id,
            organizationId: org,
            tool: 'github__create_issue',
            perKey: true,
            requestsPerMinute: 10,
          },
          {
            id: priced.json<{ id: string }>().id,
            organizationId: org,
            tool: 'files__*',
            keyId: ids.key,
            perKey: false,
            priceUsd: '0.05000000',
          },
        ]),
      );
      const patched = await call('PATCH', `mcp/tool-limits/${ten.json<{ id: string }>().id}`, {
        priceUsd: '0.10',
      });
      expect(patched.json()).toMatchObject({ requestsPerMinute: 10, priceUsd: '0.10000000' });
      expect(
        await db().auditLog.count({
          where: { action: { startsWith: 'mcp_tool_limit.' }, organizationId: org },
        }),
      ).toBe(3);
    });

    it("refuses a limit with nothing to limit, a bad pattern or another organization's key", async () => {
      expect((await call('POST', 'mcp/tool-limits', { tool: 'github__x' })).statusCode).toBe(422);
      expect(
        (await call('POST', 'mcp/tool-limits', { tool: 'GitHub', requestsPerMinute: 1 }))
          .statusCode,
      ).toBe(422);
      expect(
        (
          await call('POST', 'mcp/tool-limits', {
            tool: '*',
            keyId: 'key_elsewhere',
            requestsPerMinute: 1,
          })
        ).statusCode,
      ).toBe(422);
    });

    it('shows what each tool cost, from the request log', async () => {
      const row = (id: string, tool: string, chargeUsd: string, status = 'success') => ({
        id,
        createdAt: new Date(),
        organizationId: org,
        projectId: ids.project,
        apiKeyId: ids.key,
        inboundApi: 'mcp.tool',
        requestedModel: `mcp:${tool}`,
        stream: false,
        status,
        httpStatus: 200,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: chargeUsd,
        chargeUsd,
        latencyMs: 3,
        configVersion: 1,
        gatewayInstance: 'gw',
      });
      await db().requestLog.createMany({
        data: [
          row('mcp_c1', 'github__create_issue', '0.10000000'),
          row('mcp_c2', 'github__create_issue', '0.10000000', 'error'),
          row('mcp_c3', 'files__read', '0.05000000'),
          { ...row('chat_1', 'x', '3.00000000'), inboundApi: 'openai.chat', requestedModel: 'gpt' },
        ],
      });
      const res = await call('GET', 'mcp/tool-costs?days=7');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        totalUsd: '0.25000000',
        tools: [
          { tool: 'github__create_issue', calls: 2, errors: 1, costUsd: '0.20000000' },
          { tool: 'files__read', calls: 1, errors: 0, costUsd: '0.05000000' },
        ],
      });
    });
  });
});
