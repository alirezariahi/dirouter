/**
 * The approvals inbox (card 38.5): sensitive MCP tool calls waiting for a human, and the decision.
 *
 * The gateway holds such a call and polls its approval in Valkey; the worker stores the request
 * for this inbox and notifies the policy's channels. Deciding here is atomic against the gateway's
 * expiry (MCP_APPROVAL_DECIDE_LUA): a call whose deadline passed can no longer be approved. Every
 * decision goes to the audit log with the approver and the time.
 */
import { MCP_APPROVAL_DECIDE_LUA, McpApprovalEvent, mcpApprovalKey } from '@dirouter/contracts';
import type { Prisma } from '@dirouter/db';
import { DiRouterError, ForbiddenError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import type { OrgContext } from '../rbac/org.guard.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

type Row = NonNullable<
  Awaited<ReturnType<PrismaService['client']['mcpToolApproval']['findFirst']>>
>;

/** A pending request whose deadline passed reads as expired, even before the worker says so. */
function statusOf(row: Pick<Row, 'status' | 'deadline'>, now = Date.now()): ApprovalStatus {
  if (row.status === 'pending' && row.deadline.getTime() < now) return 'expired';
  return row.status as ApprovalStatus;
}

export function approvalView(row: Row, decidedBy?: { id: string; email: string; name: string }) {
  return {
    id: row.id,
    status: statusOf(row),
    tool: row.tool,
    toolName: row.toolName,
    serverId: row.serverId,
    virtualServerId: row.virtualServerId,
    apiKeyId: row.apiKeyId,
    projectId: row.projectId,
    endUser: row.endUser,
    arguments: row.arguments,
    argumentsHash: row.argumentsHash,
    argumentsTruncated: row.argumentsTruncated,
    // Secret values masked in `arguments`: the approver cannot see all that runs.
    maskedContent: row.maskedSpans > 0,
    maskedSpans: row.maskedSpans,
    maskedCharacters: row.maskedCharacters,
    policyId: row.policyId,
    policyName: row.policyName,
    requestedAt: row.requestedAt.toISOString(),
    deadline: row.deadline.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decidedBy: decidedBy ?? (row.decidedById ? { id: row.decidedById } : null),
    comment: row.comment,
    notifiedAt: row.notifiedAt?.toISOString() ?? null,
    notifyErrors: row.notifyErrors,
  };
}

@Injectable()
export class McpApprovalsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  async list(ctx: OrgContext, q: { status?: ApprovalStatus | undefined; limit: number }) {
    const now = new Date();
    const where: Prisma.McpToolApprovalWhereInput = { organizationId: ctx.organizationId };
    if (q.status === 'pending') Object.assign(where, { status: 'pending', deadline: { gte: now } });
    else if (q.status === 'expired')
      Object.assign(where, {
        OR: [{ status: 'expired' }, { status: 'pending', deadline: { lt: now } }],
      });
    else if (q.status) Object.assign(where, { status: q.status });
    const rows = await this.db.mcpToolApproval.findMany({
      where,
      orderBy: { requestedAt: 'desc' },
      take: q.limit,
    });
    const users = await this.db.user.findMany({
      where: {
        id: { in: [...new Set(rows.flatMap((r) => (r.decidedById ? [r.decidedById] : [])))] },
      },
      select: { id: true, email: true, name: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => approvalView(r, r.decidedById ? byId.get(r.decidedById) : undefined));
  }

  /** Requests an approver still has to answer (for the navigation badge). */
  async pendingCount(ctx: OrgContext) {
    const pending = await this.db.mcpToolApproval.count({
      where: {
        organizationId: ctx.organizationId,
        status: 'pending',
        deadline: { gte: new Date() },
      },
    });
    return { pending };
  }

  /**
   * The member a waiting call is made for: as the gateway names it, or (a request from a gateway
   * that did not) the member who created the key.
   */
  async #requester(
    request: { userId?: string | undefined; virtualKeyId?: string; apiKeyId?: string } | null,
  ): Promise<string | undefined> {
    if (!request) return undefined;
    if (request.userId) return request.userId;
    const keyId = request.virtualKeyId ?? request.apiKeyId;
    if (!keyId) return undefined;
    const key = await this.db.apiKey.findUnique({
      where: { id: keyId },
      select: { createdById: true },
    });
    return key?.createdById ?? undefined;
  }

  async decide(
    ctx: OrgContext,
    id: string,
    decision: 'approved' | 'rejected',
    comment: string | undefined,
  ) {
    const key = mcpApprovalKey(id);
    const stored = await this.valkey.client.hmget(key, 'organizationId', 'request');
    const row = await this.db.mcpToolApproval.findFirst({
      where: { id, organizationId: ctx.organizationId },
    });
    // Another organization's request looks exactly like one that does not exist.
    if (stored[0] !== ctx.organizationId) {
      if (row && statusOf(row) !== 'pending')
        throw new DiRouterError('conflict', { message: `The request is already ${statusOf(row)}` });
      throw new DiRouterError('not_found', { message: 'Approval request not found' });
    }
    const request = McpApprovalEvent.safeParse(JSON.parse(stored[1] ?? 'null'));
    // Four eyes: the member a call is made for never decides it, another approver must.
    if ((await this.#requester(request.success ? request.data : row)) === ctx.userId)
      throw new ForbiddenError('forbidden', {
        message: 'A tool call made for you must be decided by another approver',
      });
    const result = (await this.valkey.client.eval(
      MCP_APPROVAL_DECIDE_LUA,
      1,
      key,
      decision,
      ctx.userId,
      comment ?? '',
    )) as string;
    if (result === 'expired')
      throw new DiRouterError('conflict', { message: 'The deadline of this request has passed' });
    if (result !== 'ok')
      throw new DiRouterError('conflict', { message: `The request is already ${result}` });

    const [decidedAtMs] = await this.valkey.client.hmget(key, 'decidedAt');
    const decidedAt = new Date(Number(decidedAtMs) || Date.now());
    const decided = {
      status: decision,
      decidedAt,
      decidedById: ctx.userId,
      comment: comment ?? null,
    };
    const toolName = row?.toolName ?? (request.success ? request.data.toolName : '');
    // The decision itself is already atomic in Valkey; the stored request and its audit row commit
    // together.
    await this.db.$transaction(async (tx) => {
      // The worker may not have stored the request yet: the request in Valkey has everything.
      if (!row && request.success) {
        const e = request.data;
        await tx.mcpToolApproval.createMany({
          data: [
            {
              id,
              organizationId: e.organizationId,
              projectId: e.projectId,
              apiKeyId: e.virtualKeyId,
              serverId: e.serverId,
              virtualServerId: e.virtualServerId ?? null,
              tool: e.tool,
              toolName: e.toolName,
              arguments: e.arguments as Prisma.InputJsonObject,
              argumentsHash: e.argumentsHash ?? null,
              argumentsTruncated: e.argumentsTruncated ?? false,
              maskedSpans: e.maskedSpans ?? 0,
              maskedCharacters: e.maskedCharacters ?? 0,
              policyId: e.policyId,
              policyName: e.policyName,
              endUser: e.endUser ?? null,
              requestedAt: new Date(e.requestedAt),
              deadline: new Date(e.deadline),
              ...decided,
            },
          ],
          skipDuplicates: true,
        });
      }
      await tx.mcpToolApproval.updateMany({ where: { id }, data: decided });
      await recordAudit(tx, ctx, {
        action: `mcp_approval.${decision}`,
        targetType: 'mcp_tool_approval',
        targetId: id,
        at: decidedAt,
        diff: {
          tool: toolName,
          decision,
          approverId: ctx.userId,
          decidedAt: decidedAt.toISOString(),
          ...(comment ? { comment } : {}),
        },
      });
    });
    const saved = await this.db.mcpToolApproval.findUniqueOrThrow({ where: { id } });
    const approver = await this.db.user.findUnique({
      where: { id: ctx.userId },
      select: { id: true, email: true, name: true },
    });
    return approvalView(saved, approver ?? undefined);
  }
}
