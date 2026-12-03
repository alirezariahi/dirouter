/**
 * Virtual MCP servers and toolsets (card 38.2).
 *
 * A virtual server is a curated set of tools taken from several upstream servers of the
 * organization, served at `/mcp/v/<slug>`. Each tool keeps its upstream server and name; clients
 * see its alias (or `<server>__<tool>` without one) and, when set, a rewritten description. A tool
 * outside the set is neither listed nor callable there, and resources and prompts are not offered
 * at all: the endpoint is a toolset.
 *
 * A virtual server only narrows what a key can reach: the key's own `mcpTools` allowlist still
 * applies to the upstream name (`<server>__<tool>`). It is assigned to teams, projects or keys;
 * with no assignment every key of the organization may use it. A key it is not assigned to gets
 * 404, like a slug that does not exist.
 */
import {
  MCP_TOOL_SEPARATOR,
  type ConfigSnapshot,
  type McpServerConfig,
  type McpVirtualServerConfig,
  mcpToolAllowed,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { authenticate, extractApiKey } from '../auth.js';
import type { ConfigStore } from '../config-store.js';

type Item = Record<string, unknown> & { name?: string };

/** The virtual server a request came through, set by the virtual endpoint before dispatch. */
const bound = new WeakMap<FastifyRequest, McpVirtualServerConfig>();

export function virtualServerOf(req: FastifyRequest): McpVirtualServerConfig | undefined {
  return bound.get(req);
}

const indexes = new WeakMap<ConfigSnapshot, Map<string, McpVirtualServerConfig>>();

/** `organization|slug` → enabled virtual server, built once per snapshot. */
function index(snapshot: ConfigSnapshot): Map<string, McpVirtualServerConfig> {
  let found = indexes.get(snapshot);
  if (!found) {
    found = new Map();
    for (const vs of snapshot.mcpControls?.virtualServers ?? [])
      if (vs.enabled) found.set(`${vs.organizationId}|${vs.slug}`, vs);
    indexes.set(snapshot, found);
  }
  return found;
}

/** Whether the key may use the virtual server: assigned to it, its project or its team. */
export function assignedTo(vs: McpVirtualServerConfig, key: VirtualKeyConfig): boolean {
  if (vs.organizationId !== key.organizationId) return false;
  if (vs.keyIds.length === 0 && vs.projectIds.length === 0 && vs.teamIds.length === 0) return true;
  return (
    vs.keyIds.includes(key.id) ||
    vs.projectIds.includes(key.projectId) ||
    (key.teamId !== null && vs.teamIds.includes(key.teamId))
  );
}

/** The key's virtual server named `slug`, or undefined (unknown, disabled or not assigned). */
export function virtualServerFor(
  snapshot: ConfigSnapshot,
  key: VirtualKeyConfig,
  slug: string,
): McpVirtualServerConfig | undefined {
  const vs = index(snapshot).get(`${key.organizationId}|${slug}`);
  return vs && assignedTo(vs, key) ? vs : undefined;
}

/** The name a client sees for one tool of a virtual server. */
export function exposedName(server: Pick<McpServerConfig, 'slug'>, tool: string, alias?: string) {
  return alias ?? `${server.slug}${MCP_TOOL_SEPARATOR}${tool}`;
}

/** A tool a client named, resolved to its upstream server and upstream name. */
export interface ToolTarget<S extends McpServerConfig> {
  server: S | undefined;
  /** Upstream server slug ('' when unknown). */
  slug: string;
  /** Tool name at the upstream server ('' when unknown). */
  tool: string;
  /** The name the client used. */
  name: string;
  /** `<server>__<tool>`, the name allowlists, policies and limits match. */
  qualified: string;
}

/**
 * Resolves the name a client called: `<server>__<tool>` on /mcp, an entry of the toolset on a
 * virtual server. Unknown names give a target without a server.
 */
export function resolveTool<S extends McpServerConfig>(
  servers: readonly S[],
  vs: McpVirtualServerConfig | undefined,
  name: string,
): ToolTarget<S> {
  if (vs) {
    for (const entry of vs.tools) {
      const server = servers.find((s) => s.id === entry.serverId);
      if (!server || exposedName(server, entry.tool, entry.alias) !== name) continue;
      return {
        server,
        slug: server.slug,
        tool: entry.tool,
        name,
        qualified: `${server.slug}${MCP_TOOL_SEPARATOR}${entry.tool}`,
      };
    }
    return { server: undefined, slug: '', tool: '', name, qualified: name };
  }
  const split = name.indexOf(MCP_TOOL_SEPARATOR);
  const slug = split > 0 ? name.slice(0, split) : '';
  const tool = split > 0 ? name.slice(split + MCP_TOOL_SEPARATOR.length) : '';
  return { server: servers.find((s) => s.slug === slug), slug, tool, name, qualified: name };
}

/**
 * The tools of a virtual server as a client sees them: each entry looked up in its server's
 * (cached) tool list, renamed and redescribed. A broken server hides only its own tools, a tool
 * its server no longer offers is left out, and so is one the key's allowlist does not grant.
 */
export async function listVirtualTools<S extends McpServerConfig>(
  vs: McpVirtualServerConfig,
  servers: readonly S[],
  key: VirtualKeyConfig,
  list: (server: S) => Promise<Item[]>,
): Promise<Item[]> {
  const wanted = new Map<string, S>();
  for (const entry of vs.tools) {
    const server = servers.find((s) => s.id === entry.serverId);
    if (server) wanted.set(server.id, server);
  }
  const lists = new Map<string, Item[]>();
  await Promise.all(
    [...wanted.values()].map(async (server) => {
      lists.set(server.id, await list(server));
    }),
  );
  const out: Item[] = [];
  const seen = new Set<string>();
  for (const entry of vs.tools) {
    const server = wanted.get(entry.serverId);
    if (!server) continue;
    if (!mcpToolAllowed(key.mcpTools, `${server.slug}${MCP_TOOL_SEPARATOR}${entry.tool}`)) continue;
    const upstream = lists.get(server.id)?.find((t) => t.name === entry.tool);
    const name = exposedName(server, entry.tool, entry.alias);
    if (!upstream || seen.has(name)) continue;
    seen.add(name);
    out.push({
      ...upstream,
      name,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    });
  }
  return out;
}

/** Methods a virtual server answers; everything else is about resources and prompts. */
const TOOLSET_METHODS = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);
const EMPTY_LISTS: Record<string, string> = {
  'resources/list': 'resources',
  'resources/templates/list': 'resourceTemplates',
  'prompts/list': 'prompts',
};

/**
 * The answer of a virtual server to a resource or prompt method (empty lists, not found), or
 * undefined when the request is not on a virtual server or the method is a tool method.
 */
export function toolsetOnly(
  req: FastifyRequest,
  method: string,
  id: string | number,
): Record<string, unknown> | undefined {
  if (!bound.has(req) || TOOLSET_METHODS.has(method)) return undefined;
  const list = EMPTY_LISTS[method];
  if (list) return { jsonrpc: '2.0', id, result: { [list]: [] } };
  if (method === 'resources/read' || method === 'prompts/get')
    return {
      jsonrpc: '2.0',
      id,
      error: { code: method === 'prompts/get' ? -32602 : -32002, message: 'Not found' },
    };
  return undefined;
}

/**
 * The handler of `/mcp/v/:slug`: binds the key's virtual server to the request and hands it to the
 * MCP gateway. An unknown slug, or one not assigned to the key, answers 404; a bad key and other
 * HTTP methods are left to the gateway, which answers them as on /mcp.
 */
export function virtualServerHandler(options: {
  store: ConfigStore;
  pepper: string;
  /** Answers a request the gateway refuses before anything else (a foreign Origin); true if so. */
  refuse?: (req: FastifyRequest, reply: FastifyReply) => Promise<boolean>;
  handle: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
}) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (await options.refuse?.(req, reply)) return;
    const config = options.store.current;
    if (req.method === 'POST' && config) {
      let key: VirtualKeyConfig | undefined;
      try {
        key = authenticate(config, extractApiKey(req.headers), options.pepper, req.ip);
      } catch {
        key = undefined;
      }
      if (key) {
        const slug = (req.params as { slug?: string }).slug ?? '';
        const vs = virtualServerFor(config.snapshot, key, slug);
        if (!vs) {
          await reply.status(404).send({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32001, message: `Unknown MCP server: ${slug}` },
          });
          return;
        }
        bound.set(req, vs);
      }
    }
    await options.handle(req, reply);
  };
}
