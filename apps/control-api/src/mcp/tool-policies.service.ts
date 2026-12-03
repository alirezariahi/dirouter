/**
 * Tool access policies (card 38.4): conditions in the routing rule language over the caller
 * (identity, role, team) and the MCP tool (name, server, arguments). The gateway enforces them on
 * tools/list and tools/call; a log-only policy is only recorded with the calls it matches. This
 * service makes sure a stored condition compiles exactly as the gateway will compile it, and can
 * try a condition against a sample call before it is saved.
 */
import { type ToolPolicyInput, ToolPolicyEngine, toolConditionProblem } from '@dirouter/routing';
import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

export type PolicyMode = 'enforce' | 'log_only';
export type PolicyEffect = 'allow' | 'deny' | 'approval';

export interface ToolPolicyInputBody {
  name: string;
  enabled?: boolean | undefined;
  priority?: number | undefined;
  mode?: PolicyMode | undefined;
  effect: PolicyEffect;
  condition: string;
  message?: string | null | undefined;
  /** `approval` (card 38.5): seconds a call waits, and the channels told of each request. */
  approvalTimeoutSeconds?: number | null | undefined;
  approvalChannelIds?: string[] | undefined;
}

type Row = NonNullable<Awaited<ReturnType<PrismaService['client']['mcpToolPolicy']['findFirst']>>>;

export function toolPolicyView(row: Row) {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    priority: row.priority,
    mode: row.mode as PolicyMode,
    effect: row.effect as PolicyEffect,
    condition: row.condition,
    message: row.message,
    approvalTimeoutSeconds: row.approvalTimeoutSeconds,
    approvalChannelIds: row.approvalChannelIds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertCondition(condition: string) {
  const problem = toolConditionProblem(condition);
  if (problem) throw new DiRouterError('validation_failed', { message: `condition: ${problem}` });
}

@Injectable()
export class McpToolPoliciesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  #audit(db: AuditClient, ctx: OrgContext, action: string, targetId: string, diff?: object) {
    return recordAudit(db, ctx, { action, targetType: 'mcp_tool_policy', targetId, diff });
  }

  async #load(ctx: OrgContext, id: string) {
    const row = await this.db.mcpToolPolicy.findFirst({
      where: { id, organizationId: ctx.organizationId },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'Tool policy not found' });
    return row;
  }

  /** Approval channels must be notification channels of the organization. */
  async #assertChannels(ctx: OrgContext, ids: string[] | undefined) {
    const unique = [...new Set(ids ?? [])];
    if (unique.length === 0) return;
    const found = await this.db.notificationChannel.count({
      where: { id: { in: unique }, organizationId: ctx.organizationId },
    });
    if (found !== unique.length)
      throw new DiRouterError('validation_failed', {
        message: 'approvalChannelIds: not every channel belongs to this organization',
      });
  }

  async list(ctx: OrgContext) {
    const rows = await this.db.mcpToolPolicy.findMany({
      where: { organizationId: ctx.organizationId },
      orderBy: [{ priority: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toolPolicyView);
  }

  async create(ctx: OrgContext, input: ToolPolicyInputBody) {
    assertCondition(input.condition);
    await this.#assertChannels(ctx, input.approvalChannelIds);
    const last = await this.db.mcpToolPolicy.findFirst({
      where: { organizationId: ctx.organizationId },
      orderBy: { priority: 'desc' },
      select: { priority: true },
    });
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.mcpToolPolicy.create({
        data: {
          id: prefixedId('mtp'),
          organizationId: ctx.organizationId,
          name: input.name,
          enabled: input.enabled ?? true,
          priority: input.priority ?? (last ? last.priority + 10 : 10),
          mode: input.mode ?? 'enforce',
          effect: input.effect,
          condition: input.condition,
          message: input.message ?? null,
          approvalTimeoutSeconds: input.approvalTimeoutSeconds ?? null,
          approvalChannelIds: [...new Set(input.approvalChannelIds ?? [])],
        },
      });
      await this.#audit(tx, ctx, 'mcp_tool_policy.created', created.id, {
        name: created.name,
        mode: created.mode,
        effect: created.effect,
        condition: created.condition,
      });
      return created;
    });
    this.snapshots.schedule('tool policy created', 0);
    return toolPolicyView(row);
  }

  async update(ctx: OrgContext, id: string, patch: Partial<ToolPolicyInputBody>) {
    await this.#load(ctx, id);
    if (patch.condition !== undefined) assertCondition(patch.condition);
    await this.#assertChannels(ctx, patch.approvalChannelIds);
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.mcpToolPolicy.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
          ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
          ...(patch.effect !== undefined ? { effect: patch.effect } : {}),
          ...(patch.condition !== undefined ? { condition: patch.condition } : {}),
          ...(patch.message !== undefined ? { message: patch.message } : {}),
          ...(patch.approvalTimeoutSeconds !== undefined
            ? { approvalTimeoutSeconds: patch.approvalTimeoutSeconds }
            : {}),
          ...(patch.approvalChannelIds !== undefined
            ? { approvalChannelIds: [...new Set(patch.approvalChannelIds)] }
            : {}),
        },
      });
      // Switching between log-only and enforcing is what an auditor looks for: keep the values.
      await this.#audit(tx, ctx, 'mcp_tool_policy.updated', id, patch);
      return updated;
    });
    this.snapshots.schedule('tool policy updated', 0);
    return toolPolicyView(row);
  }

  async remove(ctx: OrgContext, id: string) {
    await this.#load(ctx, id);
    await this.db.$transaction(async (tx) => {
      await tx.mcpToolPolicy.delete({ where: { id } });
      await this.#audit(tx, ctx, 'mcp_tool_policy.deleted', id);
    });
    this.snapshots.schedule('tool policy deleted', 0);
  }

  /**
   * Evaluates the organization's policies (the stored ones, or `policies` instead) against one
   * sample call, the way the gateway would: the effect, the deciding policy and the log-only
   * matches. Nothing is stored.
   */
  async evaluate(
    ctx: OrgContext,
    sample: ToolPolicyInput,
    policies?: (ToolPolicyInputBody & { id?: string | undefined })[],
  ) {
    const rules = policies
      ? policies.map((p, i) => {
          assertCondition(p.condition);
          return {
            id: p.id ?? `draft-${String(i)}`,
            organizationId: ctx.organizationId,
            name: p.name,
            enabled: p.enabled ?? true,
            priority: p.priority ?? i,
            mode: p.mode ?? 'enforce',
            effect: p.effect,
            condition: p.condition,
          };
        })
      : (await this.list(ctx)).map((p) => ({ ...p, organizationId: ctx.organizationId }));
    const decision = new ToolPolicyEngine(rules).evaluate(ctx.organizationId, sample);
    return {
      effect: decision.effect,
      decidedBy: decision.decidedBy
        ? { id: decision.decidedBy.id, name: decision.decidedBy.name }
        : null,
      logOnly: decision.logOnly.map((p) => ({ id: p.id, name: p.name, effect: p.effect })),
    };
  }
}
