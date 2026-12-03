/**
 * Per-tool rate limits, budgets and prices (card 38.6), and what the organization's tools cost.
 *
 * A limit names a tool (`<server>__<tool>`), a whole server (`<server>__*`) or every tool (`*`),
 * optionally one key; the gateway counts its calls per tool, per key or for the whole organization,
 * and answers 429 when a window is full. A priced tool's calls are usage events of their own
 * (`mcp.tool`): in the request log, the usage ledger and, for prepaid organizations, the wallet
 * ledger, and counted by every budget that covers the key. `costs` reads them back for analytics.
 */
import { fromUnits, toUnits } from '@dirouter/db';
import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

export interface ToolLimitInput {
  tool: string;
  keyId?: string | null | undefined;
  perKey?: boolean | undefined;
  requestsPerMinute?: number | null | undefined;
  maxConcurrency?: number | null | undefined;
  priceUsd?: string | null | undefined;
}

type Row = NonNullable<Awaited<ReturnType<PrismaService['client']['mcpToolLimit']['findFirst']>>>;

export function toolLimitView(row: Row) {
  return {
    id: row.id,
    tool: row.tool,
    keyId: row.apiKeyId,
    perKey: row.perKey,
    requestsPerMinute: row.requestsPerMinute,
    maxConcurrency: row.maxConcurrency,
    priceUsd: row.priceUsd?.toFixed(8) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const invalid = (message: string) => new DiRouterError('validation_failed', { message });

@Injectable()
export class McpToolLimitsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  #audit(db: AuditClient, ctx: OrgContext, action: string, targetId: string, diff?: object) {
    return recordAudit(db, ctx, { action, targetType: 'mcp_tool_limit', targetId, diff });
  }

  async #load(ctx: OrgContext, id: string) {
    const row = await this.db.mcpToolLimit.findFirst({
      where: { id, organizationId: ctx.organizationId },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'Tool limit not found' });
    return row;
  }

  async #validate(ctx: OrgContext, input: ToolLimitInput) {
    if (!input.requestsPerMinute && !input.maxConcurrency && !input.priceUsd)
      throw invalid('set at least one of requestsPerMinute, maxConcurrency or priceUsd');
    if (input.keyId) {
      const key = await this.db.apiKey.findFirst({
        where: { id: input.keyId, organizationId: ctx.organizationId },
        select: { id: true },
      });
      if (!key) throw invalid('keyId: no such key in this organization');
    }
  }

  async list(ctx: OrgContext) {
    const rows = await this.db.mcpToolLimit.findMany({
      where: { organizationId: ctx.organizationId },
      orderBy: [{ tool: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toolLimitView);
  }

  async create(ctx: OrgContext, input: ToolLimitInput) {
    await this.#validate(ctx, input);
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.mcpToolLimit.create({
        data: {
          id: prefixedId('mtl'),
          organizationId: ctx.organizationId,
          tool: input.tool,
          apiKeyId: input.keyId ?? null,
          perKey: input.perKey ?? true,
          requestsPerMinute: input.requestsPerMinute ?? null,
          maxConcurrency: input.maxConcurrency ?? null,
          priceUsd: input.priceUsd ?? null,
        },
      });
      await this.#audit(tx, ctx, 'mcp_tool_limit.created', created.id, input);
      return created;
    });
    this.snapshots.schedule('tool limit created', 0);
    return toolLimitView(row);
  }

  async update(ctx: OrgContext, id: string, patch: Partial<ToolLimitInput>) {
    const stored = toolLimitView(await this.#load(ctx, id));
    await this.#validate(ctx, { ...stored, ...patch });
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.mcpToolLimit.update({
        where: { id },
        data: {
          ...(patch.tool !== undefined ? { tool: patch.tool } : {}),
          ...(patch.keyId !== undefined ? { apiKeyId: patch.keyId } : {}),
          ...(patch.perKey !== undefined ? { perKey: patch.perKey } : {}),
          ...(patch.requestsPerMinute !== undefined
            ? { requestsPerMinute: patch.requestsPerMinute }
            : {}),
          ...(patch.maxConcurrency !== undefined ? { maxConcurrency: patch.maxConcurrency } : {}),
          ...(patch.priceUsd !== undefined ? { priceUsd: patch.priceUsd } : {}),
        },
      });
      await this.#audit(tx, ctx, 'mcp_tool_limit.updated', id, patch);
      return updated;
    });
    this.snapshots.schedule('tool limit updated', 0);
    return toolLimitView(row);
  }

  async remove(ctx: OrgContext, id: string) {
    await this.#load(ctx, id);
    await this.db.$transaction(async (tx) => {
      await tx.mcpToolLimit.delete({ where: { id } });
      await this.#audit(tx, ctx, 'mcp_tool_limit.deleted', id);
    });
    this.snapshots.schedule('tool limit deleted', 0);
  }

  /** What each priced tool cost in the range, from the request log (analytics, card 38.6). */
  async costs(ctx: OrgContext, from: Date, to: Date) {
    const rows = await this.db.requestLog.groupBy({
      by: ['requestedModel'],
      where: {
        organizationId: ctx.organizationId,
        inboundApi: 'mcp.tool',
        createdAt: { gte: from, lt: to },
      },
      _count: { _all: true },
      _sum: { chargeUsd: true },
    });
    const errors = await this.db.requestLog.groupBy({
      by: ['requestedModel'],
      where: {
        organizationId: ctx.organizationId,
        inboundApi: 'mcp.tool',
        status: 'error',
        createdAt: { gte: from, lt: to },
      },
      _count: { _all: true },
    });
    const errorsOf = new Map(errors.map((e) => [e.requestedModel, e._count._all]));
    const tools = rows
      .map((r) => ({
        tool: r.requestedModel.replace(/^mcp:/, ''),
        calls: r._count._all,
        errors: errorsOf.get(r.requestedModel) ?? 0,
        costUsd: r._sum.chargeUsd?.toFixed(8) ?? '0.00000000',
      }))
      .sort((a, b) => {
        const diff = toUnits(b.costUsd) - toUnits(a.costUsd);
        return diff !== 0n ? (diff > 0n ? 1 : -1) : a.tool.localeCompare(b.tool);
      });
    const total = tools.reduce((sum, t) => sum + toUnits(t.costUsd), 0n);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      totalUsd: fromUnits(total),
      tools,
    };
  }
}
