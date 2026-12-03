/**
 * Test kit for the MCP tool controls (epic 38): a gateway in front of two fake MCP servers of the
 * mock provider (`github` and `files`, each with echo, add, whoami, fail and link), keys in two
 * teams, and an MCP client that talks to /mcp or a virtual server's endpoint. On request it adds
 * the mock's modern (2026-07-28) server as `modern` and guardrail policies.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  ConfigSnapshotInput,
  GuardrailPolicy,
  McpCallRecord,
  UsageEvent,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';

import { buildGateway, type GatewayOptions } from '../server.js';
import { MODERN_PROTOCOL } from '../mcp/protocol.js';
import { McpUpstream } from '../mcp/upstream.js';

export const PEPPER = 'p'.repeat(32);
export const ORG = 'org-mcp';
export const SERVERS = {
  github: 'mcp-github',
  files: 'mcp-files',
  modern: 'mcp-modern',
  elicit: 'mcp-elicit',
} as const;
/** The prepaid wallet of `KEYS.wallet`. */
export const WALLET = 'w-mcpkit';
export const KEYS = {
  /** Team `t-dev`, created by `u-admin` (an ADMIN). */
  dev: 'dr-mcpkit-dev-00001',
  /** Team `t-ops`, created by `u-member` (a MEMBER). */
  ops: 'dr-mcpkit-ops-00001',
  /** Team `t-dev`, allowlist `github__*` only. */
  narrow: 'dr-mcpkit-narrow-01',
  /** Another organization. */
  other: 'dr-mcpkit-other-001',
  /** Team `t-dev`, created by `u-admin`, paying from the prepaid wallet `WALLET`. */
  wallet: 'dr-mcpkit-wallet-01',
} as const;

export interface KitExtras {
  /** Adds the mock's modern server (`/mcp-modern/m`) as `modern`. */
  modern?: boolean;
  /** Adds the mock's legacy server whose tools ask on the SSE stream (`/mcp/elicit`) as `elicit`. */
  elicit?: boolean;
  guardrails?: GuardrailPolicy[];
}

/** The tool controls of the snapshot, before defaults. */
export type Controls = ConfigSnapshotInput['mcpControls'];

const logger = createLogger({ service: 'test', level: 'silent' });

export interface Answer {
  result?: {
    tools?: { name: string; description?: string }[];
    content?: { type: string; text: string }[];
    isError?: boolean;
    [key: string]: unknown;
  };
  error?: { code: number; message: string };
}

export interface McpKit {
  base: string;
  mockRoot: string;
  records: McpCallRecord[];
  usage: UsageEvent[];
  gw: ReturnType<typeof buildGateway>;
  /**
   * One request of a modern (2026-07-28) client: `_meta` with its version and `capabilities`, and
   * the `Mcp-*` headers; `path` defaults to /mcp.
   */
  modern(
    key: string,
    method: string,
    params?: Record<string, unknown>,
    options?: { path?: string; capabilities?: Record<string, unknown> },
  ): Promise<{ status: number; headers: Headers; body: Answer | undefined }>;
  /** One JSON-RPC request; `path` defaults to /mcp. */
  rpc(
    key: string,
    method: string,
    params?: unknown,
    path?: string,
  ): Promise<{ status: number; headers: Headers; body: Answer | undefined }>;
  /** Names of the tools `key` sees at `path`, sorted. */
  names(key: string, path?: string): Promise<string[]>;
  /** The gateway's own MCP client (initialize, session, SSE), pointed at `path`. */
  client(key: string, path: string): McpUpstream;
  /** Replaces the tool controls (a new snapshot version). */
  setControls(controls: Controls): void;
  /** Replaces the guardrail policies (a new snapshot version). */
  setGuardrails(policies: GuardrailPolicy[]): void;
  close(): Promise<void>;
}

function key(
  raw: string,
  id: string,
  extra: Partial<VirtualKeyConfig> & { organizationId?: string } = {},
) {
  return {
    id,
    hash: hashApiKey(raw, PEPPER),
    prefix: id,
    organizationId: ORG,
    teamId: null,
    projectId: 'prj-mcp',
    enabled: true,
    expiresAt: null,
    mcpTools: [],
    ...extra,
  };
}

export async function startMcpKit(
  controls: Controls,
  options: Partial<GatewayOptions> = {},
  extras: KitExtras = {},
): Promise<McpKit> {
  const mock = buildMock();
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const ma = mock.server.address();
  const mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
  const server = (id: string, slug: string, path = `/mcp/${slug}`) => ({
    id,
    organizationId: ORG,
    slug,
    transport: 'streamable-http' as const,
    url: `${mockRoot}${path}`,
    enabled: true,
  });
  let version = 1;
  const snapshot = (): ConfigSnapshotInput => ({
    schemaVersion: 1,
    version,
    generatedAt: new Date().toISOString(),
    providers: [],
    models: [],
    combos: [],
    aliases: [],
    virtualKeys: [
      key(KEYS.dev, 'vk-dev', { teamId: 't-dev', projectId: 'prj-dev', userId: 'u-admin' }),
      key(KEYS.ops, 'vk-ops', { teamId: 't-ops', projectId: 'prj-ops', userId: 'u-member' }),
      key(KEYS.narrow, 'vk-narrow', {
        teamId: 't-dev',
        projectId: 'prj-dev',
        mcpTools: ['github__*'],
      }),
      key(KEYS.other, 'vk-other', { organizationId: 'org-other' }),
      key(KEYS.wallet, 'vk-wallet', {
        teamId: 't-dev',
        projectId: 'prj-dev',
        userId: 'u-admin',
        walletId: WALLET,
      }),
    ],
    mcpServers: [
      server(SERVERS.github, 'github'),
      server(SERVERS.files, 'files'),
      ...(extras.modern ? [server(SERVERS.modern, 'modern', '/mcp-modern/m')] : []),
      ...(extras.elicit ? [server(SERVERS.elicit, 'elicit')] : []),
    ],
    guardrails,
    settings: {},
    ...(current ? { mcpControls: current } : {}),
  });
  let current = controls;
  let guardrails = extras.guardrails ?? [];
  const records: McpCallRecord[] = [];
  const usage: UsageEvent[] = [];
  const keyring = parseKeyring(generateKey());
  const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-mcp-kit-'));
  await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot()));
  const gw = buildGateway({
    logger,
    keyring,
    pepper: PEPPER,
    dataDir,
    emitUsage: (event) => usage.push(event),
    recordMcpCall: (call) => records.push(call),
    ...options,
  });
  await gw.start();
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const ga = gw.app.server.address();
  const base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;

  const rpc: McpKit['rpc'] = async (raw, method, params, path = '/mcp') => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${raw}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as Answer) : undefined,
    };
  };
  const modern: McpKit['modern'] = async (raw, method, params = {}, options = {}) => {
    const name = method === 'resources/read' ? params.uri : params.name;
    const res = await fetch(`${base}${options.path ?? '/mcp'}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${raw}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_PROTOCOL,
        'mcp-method': method,
        ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: 'mcp-kit', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': options.capabilities ?? {},
          },
        },
      }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as Answer) : undefined,
    };
  };
  return {
    base,
    mockRoot,
    records,
    usage,
    gw,
    rpc,
    modern,
    async names(raw, path) {
      return ((await rpc(raw, 'tools/list', {}, path)).body?.result?.tools ?? [])
        .map((t) => t.name)
        .sort();
    },
    client(raw, path) {
      return new McpUpstream(
        {
          url: `${base}${path}`,
          transport: 'streamable-http',
          headers: { authorization: `Bearer ${raw}` },
          timeoutMs: 30_000,
          fetch: (url, init) => fetch(url, init),
        },
        logger,
      );
    },
    setControls(next) {
      current = next;
      version++;
      if (!gw.store.apply(snapshot(), 'test')) throw new Error('snapshot not applied');
    },
    setGuardrails(next) {
      guardrails = next;
      version++;
      if (!gw.store.apply(snapshot(), 'test')) throw new Error('snapshot not applied');
    },
    async close() {
      await gw.app.close();
      await mock.close();
    },
  };
}
