/**
 * Per-tool rate limits and prices (card 38.6) on the gateway's Valkey rate limiter: a full window
 * answers HTTP 429, and a priced call becomes a usage event of its own (`mcp.tool`) that the worker
 * writes to the usage ledger. Runs with INTEGRATION_VALKEY_URL.
 */
import { usdToUnits } from '@dirouter/contracts';
import { walletHoldsKey, walletKey } from '@dirouter/contracts/wallet';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  type Controls,
  KEYS,
  type McpKit,
  ORG,
  SERVERS,
  startMcpKit,
  WALLET,
} from '../testing/mcp-kit.js';

const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
// Rule ids name the counters: a new run never meets the windows of the last one.
const RUN = Date.now().toString(36);

const controls = {
  virtualServers: [
    {
      id: 'vs-paid',
      organizationId: ORG,
      slug: 'paid',
      name: 'Paid',
      enabled: true,
      tools: [{ serverId: SERVERS.files, tool: 'echo', alias: 'lookup' }],
    },
  ],
  toolLimits: [
    { id: `ten-${RUN}`, organizationId: ORG, tool: 'github__echo', requestsPerMinute: 10 },
    {
      id: `shared-${RUN}`,
      organizationId: ORG,
      tool: 'files__add',
      perKey: false,
      requestsPerMinute: 3,
    },
    // Every files tool costs 5 cents, echo 25, and echo for the dev key a dollar.
    { id: `files-${RUN}`, organizationId: ORG, tool: 'files__*', priceUsd: '0.05' },
    { id: `echo-${RUN}`, organizationId: ORG, tool: 'files__echo', priceUsd: '0.25' },
    {
      id: `own-${RUN}`,
      organizationId: ORG,
      tool: 'files__echo',
      keyId: 'vk-dev',
      priceUsd: '1',
    },
  ],
} satisfies Controls;

interface MockCall {
  server: string;
  tool: string;
}

describe.skipIf(!VALKEY_URL)('per-tool limits and prices (card 38.6)', () => {
  let kit: McpKit;
  let redis: Redis;
  const upstreamCalls = async () =>
    (await (await fetch(`${kit.mockRoot}/__mcp/calls`)).json()) as MockCall[];
  const echo = (key: string, text: string) =>
    kit.rpc(key, 'tools/call', { name: 'github__echo', arguments: { text } });

  beforeAll(async () => {
    redis = new Redis(VALKEY_URL ?? '', { enableOfflineQueue: false, maxRetriesPerRequest: 0 });
    await new Promise((resolve) => redis.once('ready', resolve));
    kit = await startMcpKit(controls, { limiterRedis: redis });
  });
  afterAll(async () => {
    await kit.close();
    redis.disconnect();
  });

  it('a tool limited to 10 calls a minute answers 429 after that', async () => {
    const before = (await upstreamCalls()).filter((c) => c.tool === 'echo').length;
    for (let i = 0; i < 10; i++) {
      const ok = await echo(KEYS.dev, `call ${String(i)}`);
      expect(ok.status, `call ${String(i)}`).toBe(200);
      expect(ok.body?.result?.content?.[0]?.text).toBe(`call ${String(i)}`);
    }
    const limited = await echo(KEYS.dev, 'one too many');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(limited.body?.error?.code).toBe(-32004);
    expect(limited.body?.error?.message).toMatch(/Rate limit of tool 'github__echo' reached/);
    expect(kit.records.at(-1)).toMatchObject({ tool: 'echo', status: 'denied' });
    // The eleventh call never reached the server.
    expect((await upstreamCalls()).filter((c) => c.tool === 'echo').length - before).toBe(10);
    // Counted per key, and per tool.
    expect((await echo(KEYS.ops, 'another key')).status).toBe(200);
    const add = await kit.rpc(KEYS.dev, 'tools/call', {
      name: 'github__add',
      arguments: { a: 1, b: 1 },
    });
    expect(add.status).toBe(200);
  });

  it('a limit shared by the organization counts every key', async () => {
    const add = (key: string) =>
      kit.rpc(key, 'tools/call', { name: 'files__add', arguments: { a: 1, b: 2 } });
    expect((await add(KEYS.dev)).status).toBe(200);
    expect((await add(KEYS.dev)).status).toBe(200);
    expect((await add(KEYS.ops)).status).toBe(200);
    expect((await add(KEYS.ops)).status).toBe(429);
    expect((await add(KEYS.dev)).status).toBe(429);
  });

  it('a priced call is a usage event with its price, through any alias', async () => {
    const seen = kit.usage.length;
    const res = await kit.rpc(
      KEYS.ops,
      'tools/call',
      { name: 'lookup', arguments: { text: 'x' } },
      '/mcp/v/paid',
    );
    expect(res.body?.result?.content?.[0]?.text).toBe('x');
    const event = kit.usage.slice(seen).find((e) => e.inboundApi === 'mcp.tool');
    expect(event).toMatchObject({
      inboundApi: 'mcp.tool',
      requestedModel: 'mcp:files__echo',
      organizationId: ORG,
      virtualKeyId: 'vk-ops',
      teamId: 't-ops',
      status: 'success',
      costUsd: '0.25000000',
      chargeUsd: '0.25000000',
      resolvedModelId: null,
    });
    expect(kit.records.at(-1)).toMatchObject({ status: 'success', costUsd: '0.25000000' });
    // The most specific price wins: the key's own, then the exact tool, then the server's.
    await kit.rpc(KEYS.dev, 'tools/call', { name: 'files__echo', arguments: { text: 'y' } });
    expect(kit.usage.at(-1)).toMatchObject({ virtualKeyId: 'vk-dev', costUsd: '1.00000000' });
    await kit.rpc(KEYS.ops, 'tools/call', { name: 'files__whoami', arguments: {} });
    expect(kit.usage.at(-1)).toMatchObject({
      requestedModel: 'mcp:files__whoami',
      costUsd: '0.05000000',
    });
    // A tool that reports an error did its work and is charged; a free tool emits nothing.
    await kit.rpc(KEYS.ops, 'tools/call', { name: 'files__fail', arguments: {} });
    expect(kit.usage.at(-1)).toMatchObject({ status: 'error', costUsd: '0.05000000' });
    const count = kit.usage.length;
    await kit.rpc(KEYS.ops, 'tools/call', { name: 'github__whoami', arguments: {} });
    expect(kit.usage.length).toBe(count);
  });
});

describe.skipIf(!VALKEY_URL)('a call a guardrail blocks before it runs (card 39.3)', () => {
  let kit: McpKit;
  let redis: Redis;
  const SECRET = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWx0123456789';
  const upstreamCalls = async () =>
    (await (await fetch(`${kit.mockRoot}/__mcp/calls`)).json()) as MockCall[];
  /** Waits for a condition, failing at the deadline instead of after a fixed count. */
  const until = async (check: () => Promise<boolean>, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error('condition not met before the deadline');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  beforeAll(async () => {
    redis = new Redis(VALKEY_URL ?? '', { enableOfflineQueue: false, maxRetriesPerRequest: 0 });
    await new Promise((resolve) => redis.once('ready', resolve));
    await redis.del(walletKey(WALLET), walletHoldsKey(WALLET));
    await redis.hset(walletKey(WALLET), 'balance', usdToUnits('1'), 'version', 1, 'held', 0);
    kit = await startMcpKit(
      {
        toolLimits: [
          { id: `guarded-${RUN}`, organizationId: ORG, tool: 'files__echo', priceUsd: '0.25' },
        ],
      },
      { limiterRedis: redis },
      {
        guardrails: [
          {
            id: 'g-secret',
            organizationId: ORG,
            name: 'No secrets in tool arguments',
            enabled: true,
            stage: 'tool_call',
            type: 'secret',
            config: {},
            action: 'block',
          },
        ],
      },
    );
  });
  afterAll(async () => {
    await kit.close();
    await redis.del(walletKey(WALLET), walletHoldsKey(WALLET));
    redis.disconnect();
  });

  it('is denied, not charged, and its wallet reservation is released', async () => {
    const before = (await upstreamCalls()).length;
    const seen = kit.usage.length;
    const res = await kit.rpc(KEYS.wallet, 'tools/call', {
      name: 'files__echo',
      arguments: { text: `deploy with ${SECRET}` },
    });
    // The client's model learns why; the server never saw the call.
    expect(res.body?.result?.isError).toBe(true);
    expect(res.body?.result?.content?.[0]?.text).toMatch(/No secrets in tool arguments/);
    expect((await upstreamCalls()).length).toBe(before);
    expect(kit.records.at(-1)).toMatchObject({
      tool: 'echo',
      status: 'denied',
      errorMessage: 'blocked by guardrail policy g-secret',
    });
    expect(kit.records.at(-1)).not.toHaveProperty('costUsd');
    expect(kit.usage.slice(seen).filter((e) => e.inboundApi === 'mcp.tool')).toEqual([]);
    await until(async () => (await redis.hlen(walletHoldsKey(WALLET))) === 0);
    expect(await redis.hget(walletKey(WALLET), 'held')).toBe('0');

    // The same tool with clean arguments runs and is charged.
    const ok = await kit.rpc(KEYS.wallet, 'tools/call', {
      name: 'files__echo',
      arguments: { text: 'clean' },
    });
    expect(ok.body?.result?.content?.[0]?.text).toBe('clean');
    expect(kit.records.at(-1)).toMatchObject({ status: 'success', costUsd: '0.25000000' });
    expect(kit.usage.slice(seen).filter((e) => e.inboundApi === 'mcp.tool')).toMatchObject([
      { virtualKeyId: 'vk-wallet', walletId: WALLET, costUsd: '0.25000000' },
    ]);
  });
});
