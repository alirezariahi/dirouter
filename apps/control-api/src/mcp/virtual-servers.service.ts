/**
 * Virtual MCP servers (card 38.2): toolsets curated from the organization's MCP servers, each tool
 * optionally renamed and redescribed, served by the gateway at `/mcp/v/<slug>` to the teams,
 * projects and keys they are assigned to. This service validates and stores them; the gateway
 * gets them through the snapshot.
 */
import { MCP_TOOL_SEPARATOR, mcpVirtualServerPath, type McpVirtualTool } from '@dirouter/contracts';
import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';
import { storedVirtualTools } from './controls-snapshot.js';

export interface VirtualServerInput {
  name: string;
  slug: string;
  description?: string | null | undefined;
  enabled?: boolean | undefined;
  tools: McpVirtualTool[];
  teamIds?: string[] | undefined;
  projectIds?: string[] | undefined;
  keyIds?: string[] | undefined;
}

type Row = NonNullable<
  Awaited<ReturnType<PrismaService['client']['mcpVirtualServer']['findFirst']>>
>;

const invalid = (message: string) => new DiRouterError('validation_failed', { message });

export function virtualServerView(row: Row) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    enabled: row.enabled,
    /** The gateway path clients connect to. */
    endpoint: mcpVirtualServerPath(row.slug),
    tools: storedVirtualTools(row.tools),
    teamIds: row.teamIds,
    projectIds: row.projectIds,
    keyIds: row.apiKeyIds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class McpVirtualServersService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  #audit(db: AuditClient, ctx: OrgContext, action: string, targetId: string, diff?: object) {
    return recordAudit(db, ctx, { action, targetType: 'mcp_virtual_server', targetId, diff });
  }

  async #load(ctx: OrgContext, id: string) {
    const row = await this.db.mcpVirtualServer.findFirst({
      where: { id, organizationId: ctx.organizationId },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'Virtual MCP server not found' });
    return row;
  }

  /**
   * Every tool names an MCP server (not an A2A agent) of the organization, and the names clients
   * will see are distinct; teams, projects and keys belong to the organization.
   */
  async #validate(ctx: OrgContext, input: Omit<VirtualServerInput, 'name' | 'slug'>) {
    const org = ctx.organizationId;
    const serverIds = [...new Set(input.tools.map((t) => t.serverId))];
    const servers = await this.db.mcpServer.findMany({
      where: { id: { in: serverIds }, organizationId: org, deletedAt: null },
      select: { id: true, slug: true, transport: true },
    });
    const slugOf = new Map(servers.filter((s) => s.transport !== 'a2a').map((s) => [s.id, s.slug]));
    const names = new Set<string>();
    input.tools.forEach((tool, i) => {
      const slug = slugOf.get(tool.serverId);
      if (!slug) throw invalid(`tools[${String(i)}].serverId: no such MCP server`);
      const name = tool.alias ?? `${slug}${MCP_TOOL_SEPARATOR}${tool.tool}`;
      if (names.has(name)) throw invalid(`tools[${String(i)}]: the name '${name}' is used twice`);
      names.add(name);
    });
    const check = async (
      ids: string[] | undefined,
      field: string,
      count: (ids: string[]) => Promise<number>,
    ) => {
      const unique = [...new Set(ids ?? [])];
      if (unique.length > 0 && (await count(unique)) !== unique.length)
        throw invalid(`${field}: not every id belongs to this organization`);
    };
    await check(input.teamIds, 'teamIds', (ids) =>
      this.db.team.count({ where: { id: { in: ids }, organizationId: org, deletedAt: null } }),
    );
    await check(input.projectIds, 'projectIds', (ids) =>
      this.db.project.count({ where: { id: { in: ids }, organizationId: org, deletedAt: null } }),
    );
    await check(input.keyIds, 'keyIds', (ids) =>
      this.db.apiKey.count({ where: { id: { in: ids }, organizationId: org } }),
    );
  }

  async #slugFree(ctx: OrgContext, slug: string, except?: string) {
    const taken = await this.db.mcpVirtualServer.findFirst({
      where: { organizationId: ctx.organizationId, slug, NOT: { id: except ?? '' } },
      select: { id: true },
    });
    if (taken)
      throw new DiRouterError('conflict', {
        message: `Virtual MCP server '${slug}' already exists`,
      });
  }

  async list(ctx: OrgContext) {
    const rows = await this.db.mcpVirtualServer.findMany({
      where: { organizationId: ctx.organizationId },
      orderBy: { slug: 'asc' },
    });
    return rows.map(virtualServerView);
  }

  async get(ctx: OrgContext, id: string) {
    return virtualServerView(await this.#load(ctx, id));
  }

  async create(ctx: OrgContext, input: VirtualServerInput) {
    await this.#validate(ctx, input);
    await this.#slugFree(ctx, input.slug);
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.mcpVirtualServer.create({
        data: {
          id: prefixedId('mvs'),
          organizationId: ctx.organizationId,
          name: input.name,
          slug: input.slug,
          description: input.description ?? null,
          enabled: input.enabled ?? true,
          tools: input.tools,
          teamIds: [...new Set(input.teamIds ?? [])],
          projectIds: [...new Set(input.projectIds ?? [])],
          apiKeyIds: [...new Set(input.keyIds ?? [])],
        },
      });
      await this.#audit(tx, ctx, 'mcp_virtual_server.created', created.id, {
        slug: created.slug,
        tools: input.tools.length,
      });
      return created;
    });
    this.snapshots.schedule('virtual MCP server created', 0);
    return virtualServerView(row);
  }

  async update(ctx: OrgContext, id: string, patch: Partial<VirtualServerInput>) {
    const stored = await this.#load(ctx, id);
    const merged = {
      tools: patch.tools ?? storedVirtualTools(stored.tools),
      teamIds: patch.teamIds ?? stored.teamIds,
      projectIds: patch.projectIds ?? stored.projectIds,
      keyIds: patch.keyIds ?? stored.apiKeyIds,
    };
    await this.#validate(ctx, merged);
    if (patch.slug !== undefined && patch.slug !== stored.slug)
      await this.#slugFree(ctx, patch.slug, id);
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.mcpVirtualServer.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          tools: merged.tools,
          teamIds: [...new Set(merged.teamIds)],
          projectIds: [...new Set(merged.projectIds)],
          apiKeyIds: [...new Set(merged.keyIds)],
        },
      });
      await this.#audit(tx, ctx, 'mcp_virtual_server.updated', id, { fields: Object.keys(patch) });
      return updated;
    });
    this.snapshots.schedule('virtual MCP server updated', 0);
    return virtualServerView(row);
  }

  async remove(ctx: OrgContext, id: string) {
    await this.#load(ctx, id);
    await this.db.$transaction(async (tx) => {
      await tx.mcpVirtualServer.delete({ where: { id } });
      await this.#audit(tx, ctx, 'mcp_virtual_server.deleted', id);
    });
    this.snapshots.schedule('virtual MCP server deleted', 0);
  }
}
