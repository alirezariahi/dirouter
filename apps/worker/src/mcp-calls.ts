/**
 * MCP tool-call log (card 20.1): records from the gateway's `mcp-calls` queue become rows of
 * `mcp_tool_calls` (idempotent by id), and rows older than the retention are removed daily.
 */
import { MCP_APPROVAL_JOB, McpCallRecord } from '@dirouter/contracts';
import type { Prisma, PrismaClient } from '@dirouter/db';
import type { Logger } from '@dirouter/shared';
import { type Job, UnrecoverableError } from 'bullmq';

import type { DeliveryOptions } from './alerts.js';
import { handleMcpApproval } from './mcp-approvals.js';

/**
 * The jobs of the `mcp-calls` queue: tool-call records (card 20.1) and approval requests of
 * sensitive calls (card 38.5). A record that does not parse cannot be fixed by retrying.
 */
export function mcpCallsProcessor(
  db: PrismaClient,
  options: { logger: Logger; delivery?: DeliveryOptions },
) {
  return async (job: Job): Promise<void> => {
    try {
      if (job.name === MCP_APPROVAL_JOB) await handleMcpApproval(db, job.data, options);
      else await writeMcpCall(db, job.data);
    } catch (error) {
      if (error instanceof Error && error.name === 'ZodError')
        throw new UnrecoverableError(`invalid MCP call record: ${error.message}`);
      throw error;
    }
  };
}

export async function writeMcpCall(db: PrismaClient, data: unknown): Promise<void> {
  const call = McpCallRecord.parse(data);
  await db.mcpToolCall.createMany({
    data: [
      {
        id: call.id,
        occurredAt: new Date(call.occurredAt),
        organizationId: call.organizationId,
        projectId: call.projectId,
        apiKeyId: call.virtualKeyId,
        userId: call.userId ?? null,
        serverId: call.serverId,
        tool: call.tool,
        arguments: call.arguments as Prisma.InputJsonObject,
        status: call.status,
        errorMessage: call.errorMessage ?? null,
        latencyMs: call.latencyMs,
        gatewayInstance: call.gatewayInstance,
        virtualServerId: call.virtualServerId ?? null,
        ...(call.policy ? { policy: call.policy } : {}),
        approvalId: call.approvalId ?? null,
        costUsd: call.costUsd ?? null,
      },
    ],
    skipDuplicates: true,
  });
}

export async function dropOldMcpCalls(db: PrismaClient, days: number, now = Date.now()) {
  const { count } = await db.mcpToolCall.deleteMany({
    where: { occurredAt: { lt: new Date(now - days * 86_400_000) } },
  });
  return { deleted: count };
}
