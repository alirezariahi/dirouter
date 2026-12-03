/**
 * Tool access policies on the MCP gateway (card 38.4): enforced on tools/list and tools/call, or
 * only recorded in log-only mode. `delete_record` is the files server's echo tool under an alias.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Controls, KEYS, type McpKit, ORG, SERVERS, startMcpKit } from '../testing/mcp-kit.js';

const PATH = '/mcp/v/records';
const deleteForAdmins = {
  id: 'pol-delete',
  organizationId: ORG,
  name: 'Delete only for admins',
  enabled: true,
  priority: 10,
  mode: 'enforce' as 'enforce' | 'log_only',
  effect: 'deny' as const,
  condition: "tool.name.startsWith('delete') && identity.role != 'admin'",
  message: 'Only admins may delete records',
};
const noSecrets = {
  id: 'pol-secret',
  organizationId: ORG,
  name: 'No secrets to echo',
  enabled: true,
  priority: 20,
  mode: 'enforce' as const,
  effect: 'deny' as const,
  condition: "tool.full_name == 'github__echo' && tool.args.text.contains('secret')",
};
const controls = (mode: 'enforce' | 'log_only') =>
  ({
    virtualServers: [
      {
        id: 'vs-records',
        organizationId: ORG,
        slug: 'records',
        name: 'Records',
        enabled: true,
        tools: [
          { serverId: SERVERS.files, tool: 'echo', alias: 'delete_record' },
          { serverId: SERVERS.files, tool: 'add', alias: 'count_records' },
        ],
      },
    ],
    policies: [{ ...deleteForAdmins, mode }, noSecrets],
    roles: [
      { organizationId: ORG, userId: 'u-admin', role: 'admin' },
      { organizationId: ORG, userId: 'u-member', role: 'member' },
    ],
  }) satisfies Controls;

describe('tool access policies (card 38.4)', () => {
  let kit: McpKit;
  beforeAll(async () => {
    kit = await startMcpKit(controls('enforce'));
  });
  afterAll(async () => {
    await kit.close();
  });
  const callDelete = (key: string) =>
    kit.rpc(key, 'tools/call', { name: 'delete_record', arguments: { text: 'row 7' } }, PATH);

  it('"delete only for the admin role" is enforced in list and call', async () => {
    // A member neither sees nor calls the delete tool.
    expect(await kit.names(KEYS.ops, PATH)).toEqual(['count_records']);
    const refused = await callDelete(KEYS.ops);
    expect(refused.body?.error).toEqual({
      code: -32003,
      message: 'Only admins may delete records',
    });
    expect(kit.records.at(-1)).toMatchObject({
      virtualKeyId: 'vk-ops',
      serverId: SERVERS.files,
      tool: 'echo',
      status: 'denied',
      errorMessage: 'Only admins may delete records',
      policy: { effect: 'deny', decidedBy: { id: 'pol-delete' }, logOnly: [] },
    });
    // An admin does both.
    expect(await kit.names(KEYS.dev, PATH)).toEqual(['count_records', 'delete_record']);
    const done = await callDelete(KEYS.dev);
    expect(done.body?.result?.content?.[0]?.text).toBe('row 7');
    expect(kit.records.at(-1)).toMatchObject({
      virtualKeyId: 'vk-dev',
      status: 'success',
      policy: { effect: 'allow', logOnly: [] },
    });
  });

  it('checks arguments when the tool is called', async () => {
    // Listed: without arguments the condition cannot hold.
    expect(await kit.names(KEYS.ops)).toContain('github__echo');
    const refused = await kit.rpc(KEYS.ops, 'tools/call', {
      name: 'github__echo',
      arguments: { text: 'my secret' },
    });
    expect(refused.body?.error?.code).toBe(-32003);
    expect(refused.body?.error?.message).toMatch(/denied by policy 'No secrets to echo'/);
    const fine = await kit.rpc(KEYS.ops, 'tools/call', {
      name: 'github__echo',
      arguments: { text: 'hello' },
    });
    expect(fine.body?.result?.content?.[0]?.text).toBe('hello');
  });

  it('in log-only mode no call is rejected but the evaluation is recorded', async () => {
    kit.setControls(controls('log_only'));
    try {
      expect(await kit.names(KEYS.ops, PATH)).toEqual(['count_records', 'delete_record']);
      const done = await callDelete(KEYS.ops);
      expect(done.body?.error).toBeUndefined();
      expect(done.body?.result?.content?.[0]?.text).toBe('row 7');
      expect(kit.records.at(-1)).toMatchObject({
        virtualKeyId: 'vk-ops',
        status: 'success',
        policy: {
          effect: 'allow',
          logOnly: [{ id: 'pol-delete', name: 'Delete only for admins', effect: 'deny' }],
        },
      });
      // An admin matches nothing, and that is recorded too.
      await callDelete(KEYS.dev);
      expect(kit.records.at(-1)?.policy).toEqual({ effect: 'allow', logOnly: [] });
    } finally {
      kit.setControls(controls('enforce'));
    }
  });

  it('records no policy where the organization has none', async () => {
    kit.setControls(undefined);
    try {
      await kit.rpc(KEYS.ops, 'tools/call', { name: 'github__echo', arguments: { text: 'x' } });
      expect(kit.records.at(-1)?.status).toBe('success');
      expect(kit.records.at(-1)?.policy).toBeUndefined();
    } finally {
      kit.setControls(controls('enforce'));
    }
  });
});

describe('policies for the member a session token names (card 38.1)', () => {
  let kit: McpKit;
  beforeAll(async () => {
    kit = await startMcpKit(controls('enforce'), {
      mcpUserTokens: {
        token: () => Promise.reject(new Error('no per-user servers here')),
        resolveUser: (organizationId, token) =>
          Promise.resolve(
            organizationId === ORG && token === 'session-of-member' ? 'u-member' : undefined,
          ),
      },
    });
  });
  afterAll(async () => {
    await kit.close();
  });
  /** A call through the admin's key on behalf of the member the token names. */
  const asMember = (method: string, params: object) =>
    fetch(`${kit.base}${PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYS.dev}`,
        'x-dirouter-user-token': 'session-of-member',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }).then(
      async (res) =>
        (await res.json()) as {
          result?: { tools?: { name: string }[] };
          error?: { code: number; message: string };
        },
    );

  it('evaluates and records the acting member, not the key user', async () => {
    // The admin's key, acting for a member: the member's role decides.
    const listed = await asMember('tools/list', {});
    expect((listed.result?.tools ?? []).map((t) => t.name)).toEqual(['count_records']);
    const refused = await asMember('tools/call', {
      name: 'delete_record',
      arguments: { text: 'row 7' },
    });
    expect(refused.error).toEqual({ code: -32003, message: 'Only admins may delete records' });
    expect(kit.records.at(-1)).toMatchObject({
      virtualKeyId: 'vk-dev',
      userId: 'u-member',
      status: 'denied',
    });
    // The same key without the token is the admin's.
    const done = await kit.rpc(
      KEYS.dev,
      'tools/call',
      { name: 'delete_record', arguments: { text: 'row 7' } },
      PATH,
    );
    expect(done.body?.result?.content?.[0]?.text).toBe('row 7');
    expect(kit.records.at(-1)).toMatchObject({ userId: 'u-admin', status: 'success' });
  });
});
