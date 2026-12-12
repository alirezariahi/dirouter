/**
 * Controls on MCP tools (epic 38): virtual servers and toolsets (card 38.2), tool access policies
 * (card 38.4), human approval of sensitive calls (card 38.5), and per-tool limits and prices
 * (card 38.6).
 *
 * They travel in the snapshot as one `mcpControls` block, absent while an organization uses none
 * of them, so the snapshot (and its checksum) stays the same for everyone else.
 */
import { z } from 'zod';

import { IsoDateTime, UsdAmount } from './common.js';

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
 * recorded (`log_only`) to try it out before enforcing it. The `approval` effect (card 38.5) marks
 * a tool, or calls with certain arguments, as sensitive: such a call waits for an approver.
 */
export const McpToolPolicyConfig = z.object({
  id: z.string(),
  organizationId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  /** Lower runs first. */
  priority: z.int(),
  mode: z.enum(['enforce', 'log_only']),
  effect: z.enum(['allow', 'deny', 'approval']),
  condition: z.string().max(2_000),
  /** Shown to the client when the policy denies a call. */
  message: z.string().max(500).optional(),
  /** `approval`: how long a call waits for a decision before it is refused. */
  approvalTimeoutSeconds: z.int().min(1).max(86_400).optional(),
  /** `approval`: notification channels (webhook, Telegram, Slack, email) told of each request. */
  approvalChannelIds: z.array(z.string()).max(20).optional(),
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

/**
 * Limits and price of MCP tools (card 38.6). `tool` is `*`, `<server>__*` or `<server>__<tool>`
 * (the upstream name, whatever alias a virtual server gives it). Every matching limit applies, each
 * counted per tool: per key (`perKey`, the default) or shared by all keys of the organization;
 * `keyId` narrows a limit to one key. The price of a call comes from the most specific matching
 * limit that has one (a key's own first, then the exact tool, then the server, then `*`).
 */
export const McpToolLimitConfig = z.object({
  id: z.string(),
  organizationId: z.string(),
  tool: z.string().regex(/^(\*|[a-z0-9][a-z0-9-]{0,40}__(\*|[A-Za-z0-9_.-]{1,128}))$/),
  keyId: z.string().optional(),
  perKey: z.boolean().default(true),
  requestsPerMinute: z.int().positive().optional(),
  maxConcurrency: z.int().positive().optional(),
  /** Price of one call in dollars, recorded in usage and the ledger. */
  priceUsd: UsdAmount.optional(),
});
export type McpToolLimitConfig = z.infer<typeof McpToolLimitConfig>;

export const McpControls = z.object({
  virtualServers: z.array(McpVirtualServerConfig).default([]),
  policies: z.array(McpToolPolicyConfig).default([]),
  /** Roles of the members who created keys, for organizations that have policies. */
  roles: z.array(McpMemberRole).default([]),
  toolLimits: z.array(McpToolLimitConfig).default([]),
});
export type McpControls = z.infer<typeof McpControls>;

/** Path of a virtual server's endpoint on the gateway. */
export const mcpVirtualServerPath = (slug: string) => `/mcp/v/${slug}`;

/** Default wait for an approval when the policy sets none. */
export const MCP_APPROVAL_DEFAULT_TIMEOUT_SECONDS = 300;

/** Name of the approval jobs on the `mcp-calls` queue (the call records have their own). */
export const MCP_APPROVAL_JOB = 'approval';

/**
 * Job id of an approval event on the `mcp-calls` queue: one per approval and event type, so a
 * resent event never notifies twice. BullMQ refuses custom ids containing `:`.
 */
export const mcpApprovalJobId = (event: { id: string; type: string }) =>
  `${event.id}-${event.type}`;

/**
 * A tool call waiting for approval (card 38.5), as the gateway publishes it: `requested` when the
 * call starts to wait (the worker stores it and notifies the policy's channels), `expired` when
 * its deadline passed without a decision (the worker records the expiry in the audit log).
 */
export const McpApprovalEvent = z.object({
  type: z.enum(['requested', 'expired']),
  id: z.string(),
  organizationId: z.string(),
  projectId: z.string(),
  virtualKeyId: z.string(),
  serverId: z.string(),
  virtualServerId: z.string().optional(),
  /** The tool's name at the upstream server. */
  tool: z.string(),
  /** The name the client called. */
  toolName: z.string(),
  /**
   * The arguments in full, for the approver: only real secret values are masked, and anything too
   * long, wide or deep to show is cut with an explicit marker (then `argumentsTruncated`).
   */
  arguments: z.record(z.string(), z.unknown()),
  /** SHA-256 of the full arguments' canonical JSON: the call runs only with exactly these. */
  argumentsHash: z.string().optional(),
  /** Some of the arguments could not be shown (see the markers in `arguments`). */
  argumentsTruncated: z.boolean().optional(),
  /**
   * Secret values were masked in `arguments` (`[secret masked: …]`): the approver does not see
   * everything that runs. `maskedSpans` masked spans hide `maskedCharacters` characters. The
   * gateway asks no approval at all when secrets would hide most of the arguments.
   */
  maskedContent: z.boolean().optional(),
  maskedSpans: z.number().int().nonnegative().optional(),
  maskedCharacters: z.number().int().nonnegative().optional(),
  policyId: z.string(),
  policyName: z.string(),
  channelIds: z.array(z.string()).default([]),
  endUser: z.string().optional(),
  /**
   * The member the call is made for: the key's user, or the user of the per-user connection it
   * runs with. The four-eyes rule: they may not decide it themselves.
   */
  userId: z.string().optional(),
  requestedAt: IsoDateTime,
  deadline: IsoDateTime,
});
export type McpApprovalEvent = z.infer<typeof McpApprovalEvent>;

/**
 * Valkey hash of one waiting call: `status` (pending, approved, rejected, expired), `deadline`
 * (epoch ms), `argumentsHash` (what the approval binds), `request` (the McpApprovalEvent JSON)
 * and, once decided, `decidedBy`, `decidedAt` and `comment`; once an approved call runs, `usedBy`
 * (the logical call that used it: no other call may). The gateway polls it; control-api decides through MCP_APPROVAL_DECIDE_LUA.
 */
export const mcpApprovalKey = (id: string) => `dirouter:mcp-approval:${id}`;

/**
 * Decides a pending approval, atomically against the gateway's expiry.
 * KEYS[1] = the hash; ARGV = status (approved | rejected), decidedBy, comment.
 * Returns `ok`, `missing`, `expired` (deadline passed: now marked so) or the status it already has.
 */
export const MCP_APPROVAL_DECIDE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'missing' end
local status = redis.call('HGET', KEYS[1], 'status')
if status ~= 'pending' then return status end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if now > tonumber(redis.call('HGET', KEYS[1], 'deadline') or '0') then
  redis.call('HSET', KEYS[1], 'status', 'expired')
  return 'expired'
end
redis.call('HSET', KEYS[1], 'status', ARGV[1], 'decidedBy', ARGV[2], 'decidedAt', tostring(now), 'comment', ARGV[3])
return 'ok'
`;

/** Expires a still pending approval; returns the status it ends with. KEYS[1] = the hash. */
export const MCP_APPROVAL_EXPIRE_LUA = `
local status = redis.call('HGET', KEYS[1], 'status')
if status == false then return 'missing' end
if status == 'pending' then
  redis.call('HSET', KEYS[1], 'status', 'expired')
  return 'expired'
end
return status
`;
