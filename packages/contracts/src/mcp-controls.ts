/**
 * Controls on MCP tools (epic 38): virtual servers and toolsets (card 38.2) and tool access
 * policies (card 38.4).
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

/**
 * A tool access policy (card 38.4): a condition in the routing rule language over the caller and
 * the tool (see `@dirouter/routing` tool-policy.ts), enforced on tools/list and tools/call, or only
 * recorded (`log_only`) to try it out before enforcing it.
 */
export const McpToolPolicyConfig = z.object({
  id: z.string(),
  organizationId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  /** Lower runs first. */
  priority: z.int(),
  mode: z.enum(['enforce', 'log_only']),
  effect: z.enum(['allow', 'deny']),
  condition: z.string().max(2_000),
  /** Shown to the client when the policy denies a call. */
  message: z.string().max(500).optional(),
});
export type McpToolPolicyConfig = z.infer<typeof McpToolPolicyConfig>;

/** The role in its organization of a member who created keys (`identity.role` of a policy). */
export const McpMemberRole = z.object({
  organizationId: z.string(),
  userId: z.string(),
  role: z.enum(['owner', 'admin', 'member', 'viewer']),
});
export type McpMemberRole = z.infer<typeof McpMemberRole>;

/** What the tool policies decided about one call, as stored with its log entry (card 38.4). */
export const McpPolicyTrace = z.object({
  effect: z.string(),
  /** The enforcing policy that decided; absent when none matched. */
  decidedBy: z.object({ id: z.string(), name: z.string() }).optional(),
  /** Log-only policies that matched, with the effect they would have had. */
  logOnly: z
    .array(z.object({ id: z.string(), name: z.string(), effect: z.string() }))
    .max(50)
    .default([]),
});
export type McpPolicyTrace = z.infer<typeof McpPolicyTrace>;

export const McpControls = z.object({
  virtualServers: z.array(McpVirtualServerConfig).default([]),
  policies: z.array(McpToolPolicyConfig).default([]),
  /** Roles of the members who created keys, for organizations that have policies. */
  roles: z.array(McpMemberRole).default([]),
});
export type McpControls = z.infer<typeof McpControls>;

/** Path of a virtual server's endpoint on the gateway. */
export const mcpVirtualServerPath = (slug: string) => `/mcp/v/${slug}`;
