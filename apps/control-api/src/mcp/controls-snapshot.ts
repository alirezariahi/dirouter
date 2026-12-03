/**
 * The `mcpControls` block of the config snapshot (epic 38): virtual servers and toolsets (card
 * 38.2). Absent while no organization has any, so the snapshot of everybody else does not change.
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
  const virtualServers = await db.mcpVirtualServer.findMany({ orderBy: { id: 'asc' } });
  if (virtualServers.length === 0) return {};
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
    },
  };
}
