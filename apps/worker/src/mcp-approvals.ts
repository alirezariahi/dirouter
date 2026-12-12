/**
 * Approval requests of sensitive MCP tool calls (card 38.5), from the gateway's `approval` jobs on
 * the `mcp-calls` queue:
 *
 * - `requested`: the request becomes a row of `mcp_tool_approvals` (the dashboard's inbox, idempotent
 *   by id) and the policy's notification channels (webhook, Telegram, Slack, email; the alert
 *   channels of card 16.2) are told, once: a retried job does not notify again.
 * - `expired`: the deadline passed without a decision. A still pending row becomes `expired` and
 *   the expiry is written to the audit log (no actor: nobody decided).
 *
 * The decision itself never passes through here: control-api decides in Valkey, where the gateway
 * waits, and records the approver in the audit log.
 */
import { McpApprovalEvent } from '@dirouter/contracts';
import type { Prisma, PrismaClient } from '@dirouter/db';
import { type Logger, prefixedId } from '@dirouter/shared';

import { deliver, type DeliveryOptions } from './alerts.js';

function rowOf(event: McpApprovalEvent, status: 'pending' | 'expired') {
  return {
    id: event.id,
    organizationId: event.organizationId,
    projectId: event.projectId,
    apiKeyId: event.virtualKeyId,
    serverId: event.serverId,
    virtualServerId: event.virtualServerId ?? null,
    tool: event.tool,
    toolName: event.toolName,
    arguments: event.arguments as Prisma.InputJsonObject,
    argumentsHash: event.argumentsHash ?? null,
    argumentsTruncated: event.argumentsTruncated ?? false,
    maskedSpans: event.maskedSpans ?? 0,
    maskedCharacters: event.maskedCharacters ?? 0,
    policyId: event.policyId,
    policyName: event.policyName,
    endUser: event.endUser ?? null,
    status,
    requestedAt: new Date(event.requestedAt),
    deadline: new Date(event.deadline),
  };
}

/** The notification an approver gets. */
export function approvalNotice(event: McpApprovalEvent) {
  return {
    title: `Approval needed: MCP tool ${event.toolName}`,
    details: {
      type: 'mcp_tool_approval',
      approvalId: event.id,
      tool: event.toolName,
      serverId: event.serverId,
      keyId: event.virtualKeyId,
      projectId: event.projectId,
      policy: event.policyName,
      arguments: event.arguments,
      ...(event.argumentsTruncated
        ? { argumentsTruncated: 'some arguments are not shown here: see the inbox' }
        : {}),
      ...(event.maskedContent
        ? {
            maskedContent: `WARNING: ${String(event.maskedSpans ?? 0)} secret value(s) (${String(event.maskedCharacters ?? 0)} characters) are masked: you cannot see everything this call runs`,
          }
        : {}),
      deadline: event.deadline,
      since: event.requestedAt,
    },
  };
}

export async function handleMcpApproval(
  db: PrismaClient,
  data: unknown,
  options: { logger: Logger; delivery?: DeliveryOptions },
): Promise<void> {
  const event = McpApprovalEvent.parse(data);
  if (event.type === 'expired') {
    await db.mcpToolApproval.createMany({ data: [rowOf(event, 'expired')], skipDuplicates: true });
    const { count } = await db.mcpToolApproval.updateMany({
      where: { id: event.id, status: 'pending' },
      data: { status: 'expired' },
    });
    const already = await db.auditLog.findFirst({
      where: { action: 'mcp_approval.expired', targetId: event.id },
      select: { id: true },
    });
    if (!already && (count > 0 || (await isExpired(db, event.id))))
      await db.auditLog.create({
        data: {
          id: prefixedId('aud'),
          organizationId: event.organizationId,
          action: 'mcp_approval.expired',
          targetType: 'mcp_tool_approval',
          targetId: event.id,
          diff: { tool: event.toolName, policy: event.policyName, deadline: event.deadline },
        },
      });
    return;
  }

  await db.mcpToolApproval.createMany({ data: [rowOf(event, 'pending')], skipDuplicates: true });
  const row = await db.mcpToolApproval.findUnique({
    where: { id: event.id },
    select: { notifiedAt: true },
  });
  if (row?.notifiedAt || event.channelIds.length === 0) return;
  const channels = await db.notificationChannel.findMany({
    where: { id: { in: event.channelIds }, organizationId: event.organizationId, enabled: true },
  });
  const notice = approvalNotice(event);
  const errors: Record<string, string> = {};
  for (const channel of channels) {
    const sent = await deliver(channel, notice, options.delivery);
    if (!sent.ok) {
      errors[channel.id] = sent.error ?? 'delivery failed';
      options.logger.warn(
        { approval: event.id, channel: channel.id, error: sent.error },
        'MCP approval notification failed',
      );
    }
  }
  // One attempt per channel: the request waits only until its deadline, and the inbox shows it.
  await db.mcpToolApproval.update({
    where: { id: event.id },
    data: {
      notifiedAt: new Date(),
      ...(Object.keys(errors).length > 0 ? { notifyErrors: errors } : {}),
    },
  });
}

async function isExpired(db: PrismaClient, id: string): Promise<boolean> {
  const row = await db.mcpToolApproval.findUnique({ where: { id }, select: { status: true } });
  return row?.status === 'expired';
}
