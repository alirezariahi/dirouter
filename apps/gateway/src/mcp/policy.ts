/**
 * Tool access policies on the MCP gateway (card 38.4): the organization's policies (compiled once
 * per snapshot, see `@dirouter/routing` tool-policy.ts) are checked on tools/list, where a tool an
 * enforcing policy denies is not listed, and on tools/call, where such a call is refused. Log-only
 * policies change nothing; their matches are recorded with the call.
 */
import {
  type ConfigSnapshot,
  type McpPolicyTrace,
  type McpServerConfig,
  type McpToolPolicyConfig,
  type McpVirtualServerConfig,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import { type ToolPolicyDecision, ToolPolicyEngine, type ToolPolicyInput } from '@dirouter/routing';
import type { FastifyRequest } from 'fastify';

import type { ToolTarget } from './toolset.js';

interface Compiled {
  engine: ToolPolicyEngine<McpToolPolicyConfig>;
  roles: Map<string, string>;
}

const compiled = new WeakMap<ConfigSnapshot, Compiled>();

function compile(snapshot: ConfigSnapshot): Compiled {
  let found = compiled.get(snapshot);
  if (!found) {
    const controls = snapshot.mcpControls;
    found = {
      engine: new ToolPolicyEngine(controls?.policies ?? []),
      roles: new Map(
        (controls?.roles ?? []).map((r) => [`${r.organizationId}|${r.userId}`, r.role]),
      ),
    };
    compiled.set(snapshot, found);
  }
  return found;
}

export type PolicyDecision = ToolPolicyDecision<McpToolPolicyConfig>;

function input(
  roles: Map<string, string>,
  key: VirtualKeyConfig,
  req: FastifyRequest,
  vs: McpVirtualServerConfig | undefined,
  target: ToolTarget<McpServerConfig>,
  args: Record<string, unknown>,
  method: ToolPolicyInput['request']['method'],
  userId: string | undefined,
): ToolPolicyInput {
  const endUser = req.headers['x-dirouter-user'];
  // The member the call is made for: the one X-DiRouter-User-Token names, else the key's.
  const user = userId ?? key.userId;
  return {
    identity: {
      key: key.id,
      user: user ?? '',
      role: (user && roles.get(`${key.organizationId}|${user}`)) || '',
      team: key.teamId ?? '',
      project: key.projectId,
      organization: key.organizationId,
      end_user: typeof endUser === 'string' ? endUser.slice(0, 200) : '',
    },
    tool: {
      name: target.name,
      server: target.slug,
      upstream: target.tool,
      full_name: target.qualified,
      virtual_server: vs?.slug ?? '',
      args,
    },
    request: { method },
  };
}

/**
 * The policies' decision on one tool for this caller, or undefined when the organization has no
 * policy (nothing to evaluate, nothing to record). `userId`: the acting member, when the request
 * named one (X-DiRouter-User-Token); the key's user otherwise.
 */
export function checkTool(
  snapshot: ConfigSnapshot,
  key: VirtualKeyConfig,
  req: FastifyRequest,
  vs: McpVirtualServerConfig | undefined,
  target: ToolTarget<McpServerConfig>,
  args: Record<string, unknown>,
  method: ToolPolicyInput['request']['method'],
  userId?: string,
): PolicyDecision | undefined {
  const { engine, roles } = compile(snapshot);
  if (!engine.has(key.organizationId)) return undefined;
  return engine.evaluate(
    key.organizationId,
    input(roles, key, req, vs, target, args, method, userId),
  );
}

/** The decision as stored with the call's log entry. */
export function policyTrace(decision: PolicyDecision): McpPolicyTrace {
  return {
    effect: decision.effect,
    ...(decision.decidedBy
      ? { decidedBy: { id: decision.decidedBy.id, name: decision.decidedBy.name } }
      : {}),
    logOnly: decision.logOnly
      .slice(0, 50)
      .map((p) => ({ id: p.id, name: p.name, effect: p.effect })),
  };
}

/** The message a denied call gets. */
export function deniedMessage(decision: PolicyDecision, name: string): string {
  const policy = decision.decidedBy;
  return policy?.message ?? `Tool '${name}' is denied by policy '${policy?.name ?? ''}'`;
}

/**
 * The tools of a tools/list answer the policies let this caller see (checked without arguments).
 * `resolve` maps a listed name back to its server and upstream tool.
 */
export function listedByPolicy<T extends { name: string }>(
  snapshot: ConfigSnapshot,
  key: VirtualKeyConfig,
  req: FastifyRequest,
  vs: McpVirtualServerConfig | undefined,
  tools: T[],
  resolve: (name: string) => ToolTarget<McpServerConfig>,
  userId?: string,
): T[] {
  if (!compile(snapshot).engine.has(key.organizationId)) return tools;
  return tools.filter(
    (tool) =>
      checkTool(snapshot, key, req, vs, resolve(tool.name), {}, 'tools/list', userId)?.effect !==
      'deny',
  );
}
