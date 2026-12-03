/**
 * The `mcpControls` block of the config snapshot (epic 38): virtual servers and toolsets (card
 * 38.2), tool access policies with the roles of the members whose keys they judge (cards 38.4 and
 * 38.5), and per-tool limits and prices (card 38.6).
 * Absent while no organization has any, so the snapshot of everybody else does not change.
 * A stored row that no longer parses is left out rather than breaking the snapshot.
 */
import { type McpControls, McpVirtualTool } from '@dirouter/contracts';
import { z } from 'zod';

import type { PrismaService } from '../infra/prisma.service.js';

type Db = PrismaService['client'];

/** A virtual server's stored tools; unreadable entries count as none. */
export function storedVirtualTools(value: unknown): McpVirtualTool[] {
  const parsed = z.array(McpVirtualTool).safeParse(value ?? []);
  return parsed.success ? parsed.data : [];
}

export async function mcpControlsSnapshot(db: Db): Promise<{ mcpControls?: McpControls }> {
  const [virtualServers, policies, toolLimits] = await Promise.all([
    db.mcpVirtualServer.findMany({ orderBy: { id: 'asc' } }),
    db.mcpToolPolicy.findMany({
      where: { enabled: true },
      orderBy: [{ priority: 'asc' }, { id: 'asc' }],
    }),
    db.mcpToolLimit.findMany({ orderBy: { id: 'asc' } }),
  ]);
  if (virtualServers.length === 0 && policies.length === 0 && toolLimits.length === 0) return {};
  // `identity.role`: the role of every member of an organization that has policies.
  const policyOrgs = [...new Set(policies.map((p) => p.organizationId))];
  const memberships =
    policyOrgs.length > 0
      ? await db.membership.findMany({
          where: { organizationId: { in: policyOrgs } },
          select: { organizationId: true, userId: true, role: true },
          orderBy: [{ organizationId: 'asc' }, { userId: 'asc' }],
        })
      : [];
  return {
    mcpControls: {
      virtualServers: virtualServers.map((v) => ({
        id: v.id,
        organizationId: v.organizationId,
        slug: v.slug,
        name: v.name,
        enabled: v.enabled,
        tools: storedVirtualTools(v.tools),
        teamIds: v.teamIds,
        projectIds: v.projectIds,
        keyIds: v.apiKeyIds,
      })),
      policies: policies.map((p) => ({
        id: p.id,
        organizationId: p.organizationId,
        name: p.name,
        enabled: p.enabled,
        priority: p.priority,
        mode: p.mode === 'log_only' ? ('log_only' as const) : ('enforce' as const),
        effect: (['allow', 'approval'].includes(p.effect) ? p.effect : 'deny') as
          'allow' | 'deny' | 'approval',
        condition: p.condition,
        ...(p.message ? { message: p.message } : {}),
        ...(p.approvalTimeoutSeconds ? { approvalTimeoutSeconds: p.approvalTimeoutSeconds } : {}),
        ...(p.approvalChannelIds.length > 0 ? { approvalChannelIds: p.approvalChannelIds } : {}),
      })),
      toolLimits: toolLimits.map((l) => ({
        id: l.id,
        organizationId: l.organizationId,
        tool: l.tool,
        ...(l.apiKeyId ? { keyId: l.apiKeyId } : {}),
        perKey: l.perKey,
        ...(l.requestsPerMinute ? { requestsPerMinute: l.requestsPerMinute } : {}),
        ...(l.maxConcurrency ? { maxConcurrency: l.maxConcurrency } : {}),
        ...(l.priceUsd ? { priceUsd: l.priceUsd.toFixed(8) } : {}),
      })),
      roles: memberships.map((m) => ({
        organizationId: m.organizationId,
        userId: m.userId,
        role: m.role.toLowerCase() as 'owner' | 'admin' | 'member' | 'viewer',
      })),
    },
  };
}
