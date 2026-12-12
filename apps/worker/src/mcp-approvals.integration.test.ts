/**
 * Approval requests of sensitive MCP tool calls (card 38.5) on a real database: stored for the
 * inbox, the policy's channels notified once (no real network: a recording fetch), and the expiry
 * written to the audit log. Runs with INTEGRATION_DATABASE_URL.
 */
import {
  MCP_APPROVAL_JOB,
  MCP_CALLS_QUEUE,
  type McpApprovalEvent,
  mcpApprovalJobId,
} from '@dirouter/contracts';
import { createPrismaClient } from '@dirouter/db';
import { createLogger } from '@dirouter/shared';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { handleMcpApproval } from './mcp-approvals.js';
import { mcpCallsProcessor } from './mcp-calls.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const logger = createLogger({ service: 'test', level: 'silent' });
const RUN = Date.now().toString(36);
const ORG = `org_appr_${RUN}`;

describe.skipIf(!DATABASE_URL)('MCP approval requests', () => {
  const db = createPrismaClient({ databaseUrl: DATABASE_URL ?? '', maxConnections: 4 });
  const sent: { url: string; body: unknown }[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    sent.push({
      url,
      body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as unknown,
    });
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;
  const options = { logger, delivery: { fetchImpl, urlPolicy: { production: false } } };

  const event = (id: string, over: Partial<McpApprovalEvent> = {}): McpApprovalEvent => ({
    type: 'requested',
    id,
    organizationId: ORG,
    projectId: 'prj',
    virtualKeyId: 'vk',
    serverId: 'mcp-github',
    tool: 'delete_repo',
    toolName: 'github__delete_repo',
    arguments: { repo: 'acme/web' },
    argumentsHash: 'a'.repeat(64),
    argumentsTruncated: true,
    maskedContent: true,
    maskedSpans: 1,
    maskedCharacters: 51,
    policyId: 'mtp-1',
    policyName: 'Deletes need a human',
    channelIds: [`nch_tg_${RUN}`, `nch_wh_${RUN}`, 'nch_other_org'],
    requestedAt: new Date().toISOString(),
    deadline: new Date(Date.now() + 60_000).toISOString(),
    ...over,
  });

  beforeAll(async () => {
    await db.organization.create({ data: { id: ORG, name: 'Approvals', slug: `appr-${RUN}` } });
    await db.organization.create({
      data: { id: `${ORG}_2`, name: 'Other', slug: `appr-other-${RUN}` },
    });
    await db.notificationChannel.createMany({
      data: [
        {
          id: `nch_tg_${RUN}`,
          organizationId: ORG,
          name: 'tg',
          type: 'telegram',
          config: { botToken: 'bot-token', chatId: 42 },
        },
        {
          id: `nch_wh_${RUN}`,
          organizationId: ORG,
          name: 'hook',
          type: 'webhook',
          config: { url: 'https://hooks.example.test/approvals' },
        },
        {
          id: 'nch_other_org',
          organizationId: `${ORG}_2`,
          name: 'not ours',
          type: 'webhook',
          config: { url: 'https://other.example.test/' },
        },
      ],
      skipDuplicates: true,
    });
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it('stores a request for the inbox and notifies its channels once', async () => {
    const id = `mca_${RUN}_1`;
    await handleMcpApproval(db, event(id), options);
    await handleMcpApproval(db, event(id), options); // a retried job
    const row = await db.mcpToolApproval.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      organizationId: ORG,
      status: 'pending',
      toolName: 'github__delete_repo',
      arguments: { repo: 'acme/web' },
      argumentsHash: 'a'.repeat(64),
      argumentsTruncated: true,
      maskedSpans: 1,
      maskedCharacters: 51,
      policyName: 'Deletes need a human',
    });
    expect(row.notifiedAt).not.toBeNull();
    // Telegram and the webhook of this organization; never another organization's channel.
    expect(sent.map((s) => s.url).sort()).toEqual([
      'https://api.telegram.org/botbot-token/sendMessage',
      'https://hooks.example.test/approvals',
    ]);
    const telegram = sent.find((s) => s.url.includes('telegram'))?.body as { text: string };
    expect(telegram.text).toContain('Approval needed: MCP tool github__delete_repo');
    const hook = sent.find((s) => s.url.includes('hooks'))?.body as {
      event: { details: { approvalId: string; deadline: string; maskedContent?: string } };
    };
    expect(hook.event.details.approvalId).toBe(id);
    // The approver is warned that secrets are masked in what they approve.
    expect(hook.event.details.maskedContent).toMatch(
      /^WARNING: 1 secret value\(s\) \(51 characters\) are masked/,
    );
  });

  it('records the expiry of an unanswered request in the audit log', async () => {
    const id = `mca_${RUN}_2`;
    await handleMcpApproval(db, event(id, { channelIds: [] }), options);
    await handleMcpApproval(db, event(id, { type: 'expired', channelIds: [] }), options);
    await handleMcpApproval(db, event(id, { type: 'expired', channelIds: [] }), options);
    expect((await db.mcpToolApproval.findUniqueOrThrow({ where: { id } })).status).toBe('expired');
    const audits = await db.auditLog.findMany({
      where: { action: 'mcp_approval.expired', targetId: id },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ organizationId: ORG, actorUserId: null });
  });

  it('never turns a decided request into an expired one', async () => {
    const id = `mca_${RUN}_3`;
    await handleMcpApproval(db, event(id, { channelIds: [] }), options);
    await db.mcpToolApproval.update({ where: { id }, data: { status: 'approved' } });
    await handleMcpApproval(db, event(id, { type: 'expired', channelIds: [] }), options);
    expect((await db.mcpToolApproval.findUniqueOrThrow({ where: { id } })).status).toBe('approved');
    expect(
      await db.auditLog.count({ where: { action: 'mcp_approval.expired', targetId: id } }),
    ).toBe(0);
  });

  it('takes requests and expiries from the real mcp-calls queue, each once', async () => {
    if (!VALKEY_URL) return;
    const connection = new Redis(VALKEY_URL, { maxRetriesPerRequest: null });
    const queue = new Queue(MCP_CALLS_QUEUE, { connection });
    const worker = new Worker(MCP_CALLS_QUEUE, mcpCallsProcessor(db, options), {
      connection: connection.duplicate(),
    });
    const id = `mca_queue_${RUN}`;
    try {
      const requested = event(id, { channelIds: [] });
      // As the gateway sends them: one job per event type, a resent event collapses into it.
      for (const e of [requested, requested, { ...requested, type: 'expired' as const }])
        await queue.add(MCP_APPROVAL_JOB, e, { jobId: mcpApprovalJobId(e) });
      const deadline = Date.now() + 10_000;
      while (
        (await db.auditLog.count({ where: { action: 'mcp_approval.expired', targetId: id } })) === 0
      ) {
        if (Date.now() > deadline)
          throw new Error('the jobs were not processed before the deadline');
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await db.mcpToolApproval.findUniqueOrThrow({ where: { id } })).toMatchObject({
        organizationId: ORG,
        status: 'expired',
        toolName: 'github__delete_repo',
      });
    } finally {
      await worker.close();
      await queue.close();
      connection.disconnect();
    }
  });
});
