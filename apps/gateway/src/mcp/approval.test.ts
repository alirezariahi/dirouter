/**
 * Human approval of sensitive MCP tool calls (card 38.5) on Valkey: a call an `approval` policy
 * matches waits until an approver decides (here through the same Lua script control-api uses) or
 * its deadline passes. Runs with INTEGRATION_VALKEY_URL.
 */
import {
  MCP_APPROVAL_DECIDE_LUA,
  type McpApprovalEvent,
  mcpApprovalKey,
} from '@dirouter/contracts';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Controls, KEYS, type McpKit, ORG, startMcpKit } from '../testing/mcp-kit.js';

const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

const policy = (id: string, condition: string, approvalTimeoutSeconds: number) => ({
  id,
  organizationId: ORG,
  name: id,
  enabled: true,
  priority: 10,
  mode: 'enforce' as const,
  effect: 'approval' as const,
  condition,
  approvalTimeoutSeconds,
  approvalChannelIds: ['nch-telegram'],
});
const controls = {
  policies: [
    // Echoing anything about production needs a human; adding numbers on files gets 1 s.
    policy('pol-prod', "tool.full_name == 'github__echo' && tool.args.text.contains('prod')", 30),
    policy('pol-quick', "tool.full_name == 'files__add'", 1),
  ],
} satisfies Controls;

interface MockCall {
  server: string;
  tool: string;
}

describe.skipIf(!VALKEY_URL)('approval of sensitive tool calls (card 38.5)', () => {
  let kit: McpKit;
  let redis: Redis;
  const events: McpApprovalEvent[] = [];

  /** Waits for a condition, failing at the deadline instead of after a fixed count. */
  const until = async <T>(read: () => T | undefined, ms = 10_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error('condition not met before the deadline');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const upstreamCalls = async () =>
    (await (await fetch(`${kit.mockRoot}/__mcp/calls`)).json()) as MockCall[];
  const decide = (id: string, status: 'approved' | 'rejected', comment = '') =>
    redis.eval(MCP_APPROVAL_DECIDE_LUA, 1, mcpApprovalKey(id), status, 'usr_approver', comment);
  const requested = (tool: string, after: number) =>
    until(() => events.slice(after).find((e) => e.type === 'requested' && e.tool === tool));

  beforeAll(async () => {
    redis = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: null });
    kit = await startMcpKit(controls, {
      limiterRedis: redis,
      recordMcpApproval: (event) => events.push(event),
      mcpApprovalPollMs: 25,
    });
  });
  afterAll(async () => {
    await kit.close();
    redis.disconnect();
  });

  it('a sensitive call does not run until it is approved', async () => {
    const before = (await upstreamCalls()).length;
    const seen = events.length;
    const answer = kit.rpc(KEYS.ops, 'tools/call', {
      name: 'github__echo',
      arguments: { text: 'deploy prod' },
    });
    const event = await requested('echo', seen);
    expect(event).toMatchObject({
      organizationId: ORG,
      virtualKeyId: 'vk-ops',
      // The member the call is made for: control-api does not let them approve it themselves.
      userId: 'u-member',
      toolName: 'github__echo',
      arguments: { text: 'deploy prod' },
      policyId: 'pol-prod',
      channelIds: ['nch-telegram'],
    });
    expect(Date.parse(event.deadline) - Date.parse(event.requestedAt)).toBe(30_000);
    // Waiting: the upstream server has not been called.
    await new Promise((r) => setTimeout(r, 200));
    expect((await upstreamCalls()).length).toBe(before);
    expect(await redis.hget(mcpApprovalKey(event.id), 'status')).toBe('pending');

    expect(await decide(event.id, 'approved')).toBe('ok');
    const done = await answer;
    expect(done.body?.result?.content?.[0]?.text).toBe('deploy prod');
    expect((await upstreamCalls()).slice(before)).toEqual([
      expect.objectContaining({ server: 'github', tool: 'echo' }),
    ]);
    expect(kit.records.at(-1)).toMatchObject({
      status: 'success',
      approvalId: event.id,
      policy: { effect: 'approval', decidedBy: { id: 'pol-prod' } },
    });
    // A call the policy does not match runs at once.
    const plain = await kit.rpc(KEYS.ops, 'tools/call', {
      name: 'github__echo',
      arguments: { text: 'staging' },
    });
    expect(plain.body?.result?.content?.[0]?.text).toBe('staging');
  });

  it('a rejected call never runs and tells the client why', async () => {
    const before = (await upstreamCalls()).length;
    const seen = events.length;
    const answer = kit.rpc(KEYS.ops, 'tools/call', {
      name: 'github__echo',
      arguments: { text: 'drop prod db' },
    });
    const event = await requested('echo', seen);
    expect(await decide(event.id, 'rejected', 'not today')).toBe('ok');
    const refused = await answer;
    expect(refused.body?.error).toEqual({
      code: -32003,
      message: "Tool call 'github__echo' was rejected by an approver: not today",
    });
    expect((await upstreamCalls()).length).toBe(before);
    expect(kit.records.at(-1)).toMatchObject({ status: 'denied', approvalId: event.id });
  });

  it('a sensitive call is refused after the deadline, and a late decision changes nothing', async () => {
    const before = (await upstreamCalls()).length;
    const seen = events.length;
    const started = Date.now();
    const refused = await kit.rpc(KEYS.ops, 'tools/call', {
      name: 'files__add',
      arguments: { a: 1, b: 2 },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(refused.body?.error).toEqual({
      code: -32003,
      message: "Tool call 'files__add' was not approved before the deadline",
    });
    expect((await upstreamCalls()).length).toBe(before);
    const mine = events.slice(seen);
    expect(mine.map((e) => e.type)).toEqual(['requested', 'expired']);
    const id = mine[0]?.id ?? '';
    expect(await redis.hget(mcpApprovalKey(id), 'status')).toBe('expired');
    expect(await decide(id, 'approved')).toBe('expired');
    expect(kit.records.at(-1)).toMatchObject({ status: 'denied', approvalId: id });
  });

  it('lists tools that need approval', async () => {
    expect(await kit.names(KEYS.ops)).toEqual(
      expect.arrayContaining(['files__add', 'github__echo']),
    );
  });
});

describe('approval without Valkey (card 38.5)', () => {
  let kit: McpKit;
  beforeAll(async () => {
    kit = await startMcpKit(controls);
  });
  afterAll(async () => {
    await kit.close();
  });

  it('refuses a sensitive call when nobody can be asked', async () => {
    const refused = await kit.rpc(KEYS.ops, 'tools/call', {
      name: 'files__add',
      arguments: { a: 1, b: 2 },
    });
    expect(refused.body?.error?.message).toBe(
      "Tool 'files__add' needs an approval, which is unavailable",
    );
  });
});
