/**
 * Test kit for the sprint 7 guardrails (cards 39.1–39.5): a gateway in front of the mock provider
 * (chat models, the guardrail service simulators and an MCP server), keys in a tenant
 * organization and in the platform organization, and helpers to call chat and MCP.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput, GuardrailPolicy, UsageEvent } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import {
  createLogger,
  encrypt,
  generateKey,
  hashApiKey,
  type Keyring,
  parseKeyring,
} from '@dirouter/shared';
import type { Redis } from 'ioredis';

import { buildGateway } from '../server.js';

export const PEPPER = 'p'.repeat(32);
export const PLATFORM = 'org-platform';
export const TENANT = 'org';

/** The raw virtual key of a key id. */
export const rawKey = (id: string) => `dr-guard-${id}-0001`;

export type PolicyInput = Partial<GuardrailPolicy> & Pick<GuardrailPolicy, 'id' | 'type'>;

/** A policy with the usual defaults: the tenant organization, enabled, both stages, block. */
export function policy(input: PolicyInput): GuardrailPolicy {
  return {
    organizationId: TENANT,
    name: input.id,
    enabled: true,
    stage: 'both',
    config: {},
    action: 'block',
    ...input,
  };
}

export interface GuardrailGateway {
  base: string;
  mockRoot: string;
  keyring: Keyring;
  usage: UsageEvent[];
  gw: ReturnType<typeof buildGateway>;
  /** Encrypts a policy secret the way the control plane does (AAD `guardrail:<id>`). */
  seal(policyId: string, secret: string): string;
  chat(
    keyId: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown>; text: string; ms: number }>;
  mcp(
    keyId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<
    Record<string, unknown> & { result?: { content?: { text?: string }[]; isError?: boolean } }
  >;
  /** Replaces the guardrail policies (a newer snapshot). */
  setPolicies(policies: readonly GuardrailPolicy[]): void;
  /** Applies any change to the snapshot (a newer version): keys, providers, routing policies. */
  update(change: (snapshot: ConfigSnapshotInput) => ConfigSnapshotInput): void;
  /** The last bodies the mock's chat endpoints received. */
  upstreamBodies(): Promise<Record<string, unknown>[]>;
  /** Calls per guardrail service simulator, and the last request of each. */
  serviceCalls(): Promise<{ calls: Record<string, number>; last: Record<string, unknown> }>;
  resetMock(): Promise<void>;
  close(): Promise<void>;
}

export interface KitOptions {
  policies?: readonly GuardrailPolicy[];
  /** Chat models answering with mock directives (`text_b64=…`, `tool=…`), by model slug. */
  answers?: Record<string, string>;
  /** Keys: id → organization (default: the tenant). */
  keys?: Record<string, string>;
  /** The SSRF guard as in production. */
  blockPrivateUpstreams?: boolean;
  redis?: Redis;
}

export async function guardrailGateway(options: KitOptions = {}): Promise<GuardrailGateway> {
  const mock = buildMock();
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const ma = mock.server.address();
  const mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
  const keyring = parseKeyring(generateKey());
  const provider = (id: string, secret: string, organizationId = PLATFORM) => ({
    id,
    organizationId,
    slug: id,
    type: 'openai' as const,
    name: id,
    baseUrl: `${mockRoot}/v1`,
    enabled: true,
    options: {},
    credentials: [
      { id: `${id}-k`, name: 'k', secret: encrypt(keyring, secret, `${id}-k`), enabled: true },
    ],
  });
  const model = (slug: string, providerId: string, upstreamModel = 'mock-small') => ({
    id: `m-${slug}`,
    organizationId: PLATFORM,
    slug,
    providerId,
    upstreamModel,
    enabled: true,
    public: true,
    contextWindow: 100_000,
    pricing: { inputPerMTok: '1.00', outputPerMTok: '2.00' },
    capabilities: { tools: true },
  });
  const answers = Object.entries(options.answers ?? {});
  const keys = Object.entries(options.keys ?? { k: TENANT });
  let snapshot: ConfigSnapshotInput = {
    schemaVersion: 1,
    version: 1,
    generatedAt: new Date().toISOString(),
    platformOrganizationId: PLATFORM,
    providers: [
      provider('p', 'sk-mock'),
      provider('slow', 'mock:latency=1500'),
      ...answers.map(([slug, directive]) => provider(`p-${slug}`, `mock:${directive}`)),
    ],
    models: [
      model('chat', 'p'),
      model('judge-small', 'p'),
      model('slow-judge', 'slow'),
      ...answers.map(([slug]) => model(slug, `p-${slug}`)),
    ],
    combos: [],
    aliases: [],
    virtualKeys: keys.map(([id, organizationId]) => ({
      id,
      hash: hashApiKey(rawKey(id), PEPPER),
      prefix: id,
      organizationId,
      teamId: null,
      projectId: `prj-${id}`,
      enabled: true,
      expiresAt: null,
    })),
    mcpServers: [...new Set(keys.map(([, org]) => org))].map((organizationId) => ({
      id: `mcp-${organizationId}`,
      organizationId,
      slug: 'demo',
      transport: 'streamable-http' as const,
      url: `${mockRoot}/mcp/demo`,
      enabled: true,
    })),
    guardrails: [...(options.policies ?? [])],
    settings: { defaultRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 5 } },
  };
  const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-guard-'));
  await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
  const usage: UsageEvent[] = [];
  const gw = buildGateway({
    logger: createLogger({ service: 'test', level: 'silent' }),
    keyring,
    pepper: PEPPER,
    internalToken: 'i'.repeat(32),
    dataDir,
    emitUsage: (e) => usage.push(e),
    heartbeatMs: 50,
    ...(options.blockPrivateUpstreams ? { blockPrivateUpstreams: true } : {}),
    ...(options.redis ? { stateRedis: options.redis } : {}),
  });
  await gw.start();
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const ga = gw.app.server.address();
  const base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;
  let rpcId = 0;
  const update = (change: (current: ConfigSnapshotInput) => ConfigSnapshotInput) => {
    snapshot = {
      ...change(snapshot),
      version: snapshot.version + 1,
      generatedAt: new Date().toISOString(),
    };
    if (!gw.store.apply(snapshot, 'test')) throw new Error('snapshot rejected');
  };
  return {
    base,
    mockRoot,
    keyring,
    usage,
    gw,
    seal: (policyId, secret) => encrypt(keyring, secret, `guardrail:${policyId}`),
    async chat(keyId, body) {
      const started = Date.now();
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rawKey(keyId)}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'chat', ...body }),
      });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // A stream: the raw text is what the test reads.
      }
      return { status: res.status, body: parsed, text, ms: Date.now() - started };
    },
    async mcp(keyId, tool, args) {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${rawKey(keyId)}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'tools/call',
          params: { name: tool, arguments: args },
        }),
      });
      return (await res.json()) as Record<string, unknown>;
    },
    setPolicies(policies) {
      update((current) => ({ ...current, guardrails: [...policies] }));
    },
    update,
    async upstreamBodies() {
      const stats = (await (await fetch(`${mockRoot}/__mock/stats`)).json()) as {
        last: Record<string, unknown>[];
      };
      return stats.last;
    },
    async serviceCalls() {
      return (await (await fetch(`${mockRoot}/__mock/guardrails`)).json()) as {
        calls: Record<string, number>;
        last: Record<string, unknown>;
      };
    },
    async resetMock() {
      await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' });
      await fetch(`${mockRoot}/__mock/guardrails/reset`, { method: 'POST' });
    },
    async close() {
      await gw.app.close();
      await mock.close();
    },
  };
}

/** Base64url of a JSON value, for the mock's `tool_input_b64` and `text_b64` directives. */
export const b64 = (value: unknown) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
