/**
 * Controls on MCP tools (epic 38): virtual servers and toolsets (card 38.2).
 *
 * They travel in the snapshot as one `mcpControls` block, absent while an organization uses none
 * of them, so the snapshot (and its checksum) stays the same for everyone else.
 */
import { z } from 'zod';

/** A name an MCP client accepts for a tool: letters, digits, `_`, `-` and `.`, up to 128. */
export const McpToolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/, 'letters, digits, _ - .');

/** One tool of a virtual server: an upstream server's tool, optionally renamed and redescribed. */
export const McpVirtualTool = z.object({
  /** The upstream MCP server (its id, so renaming the server's slug keeps the toolset). */
  serverId: z.string().min(1),
  /** The tool's name at the upstream server. */
  tool: z.string().min(1).max(128),
  /** The name clients see; absent means `<server slug>__<tool>`, as on /mcp. */
  alias: McpToolName.optional(),
  /** Replaces the upstream description in tools/list. */
  description: z.string().max(4_000).optional(),
});
export type McpVirtualTool = z.infer<typeof McpVirtualTool>;

/**
 * A virtual MCP server (card 38.2): a curated toolset taken from several upstream servers, served
 * at `/mcp/v/<slug>`. Only its tools are listed or callable there. Assigned to teams, projects or
 * keys; with no assignment every key of the organization may use it.
 */
export const McpVirtualServerConfig = z.object({
  id: z.string(),
  organizationId: z.string(),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  name: z.string(),
  enabled: z.boolean(),
  tools: z.array(McpVirtualTool).max(500),
  teamIds: z.array(z.string()).default([]),
  projectIds: z.array(z.string()).default([]),
  keyIds: z.array(z.string()).default([]),
});
export type McpVirtualServerConfig = z.infer<typeof McpVirtualServerConfig>;

export const McpControls = z.object({
  virtualServers: z.array(McpVirtualServerConfig).default([]),
});
export type McpControls = z.infer<typeof McpControls>;

/** Path of a virtual server's endpoint on the gateway. */
export const mcpVirtualServerPath = (slug: string) => `/mcp/v/${slug}`;
