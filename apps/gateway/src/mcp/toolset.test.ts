/**
 * Virtual MCP servers and toolsets (card 38.2) against two fake upstream servers: a toolset made
 * of tools of both, renamed and redescribed, served at /mcp/v/<slug> to the keys it is assigned to.
 */
import { encrypt, generateKey, parseKeyring } from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Controls, KEYS, type McpKit, ORG, SERVERS, startMcpKit } from '../testing/mcp-kit.js';
import { originList } from './gateway.js';

const devTools = {
  id: 'vs-dev',
  organizationId: ORG,
  slug: 'dev-tools',
  name: 'Dev tools',
  enabled: true,
  tools: [
    { serverId: SERVERS.github, tool: 'echo', alias: 'say', description: 'Says it back' },
    { serverId: SERVERS.files, tool: 'add' },
    // Gone upstream: left out of the list, never callable.
    { serverId: SERVERS.files, tool: 'no_such_tool', alias: 'ghost' },
  ],
  teamIds: ['t-dev'],
  projectIds: [],
  keyIds: [],
};
const controls = {
  virtualServers: [
    devTools,
    {
      id: 'vs-off',
      organizationId: ORG,
      slug: 'off',
      name: 'Disabled',
      enabled: false,
      tools: [{ serverId: SERVERS.github, tool: 'echo' }],
      teamIds: [],
      projectIds: [],
      keyIds: [],
    },
  ],
} satisfies Controls;
const PATH = '/mcp/v/dev-tools';

describe('virtual MCP servers (card 38.2)', () => {
  let kit: McpKit;
  beforeAll(async () => {
    kit = await startMcpKit(controls);
  });
  afterAll(async () => {
    await kit.close();
  });

  it('a virtual server with tools from two upstreams works in an MCP client', async () => {
    const client = kit.client(KEYS.dev, PATH);
    try {
      const listed = (await client.request('tools/list', {})) as {
        tools: { name: string; description?: string; inputSchema?: unknown }[];
      };
      expect(listed.tools.map((t) => t.name)).toEqual(['say', 'files__add']);
      expect(listed.tools[0]).toMatchObject({
        description: 'Says it back',
        inputSchema: { properties: { text: { type: 'string' } } },
      });
      expect(listed.tools[1]?.description).toBe('Adds two numbers');

      const said = (await client.request('tools/call', {
        name: 'say',
        arguments: { text: 'hello' },
      })) as { content: { text: string }[] };
      expect(said.content[0]?.text).toBe('hello');
      const added = (await client.request('tools/call', {
        name: 'files__add',
        arguments: { a: 2, b: 3 },
      })) as { content: { text: string }[] };
      expect(added.content[0]?.text).toBe('5');
    } finally {
      client.reset();
    }
    // Each call reached its own upstream server under its upstream name.
    const calls = (await (await fetch(`${kit.mockRoot}/__mcp/calls`)).json()) as {
      server: string;
      tool: string;
    }[];
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ server: 'github', tool: 'echo' }),
        expect.objectContaining({ server: 'files', tool: 'add' }),
      ]),
    );
    const logged = kit.records.filter((r) => r.virtualServerId === 'vs-dev');
    expect(logged.map((r) => [r.serverId, r.tool, r.status])).toEqual([
      [SERVERS.github, 'echo', 'success'],
      [SERVERS.files, 'add', 'success'],
    ]);
  });

  it('a tool outside the toolset is neither listed nor callable', async () => {
    const names = await kit.names(KEYS.dev, PATH);
    expect(names).not.toContain('github__add');
    expect(names).not.toContain('ghost');
    for (const name of ['github__add', 'files__echo', 'github__echo', 'ghost', 'say2']) {
      const answer = await kit.rpc(KEYS.dev, 'tools/call', { name, arguments: {} }, PATH);
      expect(answer.body?.error?.code, name).toBe(-32602);
    }
    // The same key keeps the whole catalogue on /mcp: the toolset narrows only its own endpoint.
    expect(await kit.names(KEYS.dev)).toContain('github__add');
  });

  it('offers no resources or prompts', async () => {
    expect((await kit.rpc(KEYS.dev, 'resources/list', {}, PATH)).body?.result).toEqual({
      resources: [],
    });
    expect((await kit.rpc(KEYS.dev, 'prompts/list', {}, PATH)).body?.result).toEqual({
      prompts: [],
    });
    expect(
      (await kit.rpc(KEYS.dev, 'resources/read', { uri: 'github+mock://readme' }, PATH)).body?.error
        ?.code,
    ).toBe(-32002);
  });

  it('answers 404 to keys it is not assigned to, unknown slugs and disabled servers', async () => {
    expect((await kit.rpc(KEYS.ops, 'tools/list', {}, PATH)).status).toBe(404);
    expect((await kit.rpc(KEYS.other, 'tools/list', {}, PATH)).status).toBe(404);
    expect((await kit.rpc(KEYS.dev, 'tools/list', {}, '/mcp/v/nope')).status).toBe(404);
    expect((await kit.rpc(KEYS.dev, 'tools/list', {}, '/mcp/v/off')).status).toBe(404);
    // A bad key is refused as on /mcp.
    expect((await kit.rpc('dr-wrong-key-000000', 'tools/list', {}, PATH)).status).toBe(401);
  });

  it('keeps the key allowlist on the upstream names', async () => {
    expect(await kit.names(KEYS.narrow, PATH)).toEqual(['say']);
    const answer = await kit.rpc(
      KEYS.narrow,
      'tools/call',
      { name: 'files__add', arguments: { a: 1, b: 1 } },
      PATH,
    );
    expect(answer.body?.error?.code).toBe(-32602);
  });

  it('follows assignment to a key and a project, and snapshot changes', async () => {
    kit.setControls({
      virtualServers: [
        {
          ...devTools,
          teamIds: [],
          projectIds: ['prj-ops'],
          keyIds: ['vk-narrow'],
        },
      ],
    });
    try {
      expect(await kit.names(KEYS.ops, PATH)).toEqual(['files__add', 'say']);
      expect(await kit.names(KEYS.narrow, PATH)).toEqual(['say']);
      expect((await kit.rpc(KEYS.dev, 'tools/list', {}, PATH)).status).toBe(404);
    } finally {
      kit.setControls(controls);
    }
  });
});

describe('a tool under an alias keeps its identity', () => {
  let kit: McpKit;
  const keyring = parseKeyring(generateKey());
  const toolset = (id: string, slug: string) => ({
    id,
    organizationId: ORG,
    slug,
    name: slug,
    enabled: true,
    tools: [
      { serverId: SERVERS.files, tool: 'echo', alias: 'lookup' },
      { serverId: SERVERS.modern, tool: 'confirm', alias: 'ask' },
    ],
    teamIds: [],
    projectIds: [],
    keyIds: [],
  });
  const lastWebhook = async () =>
    (
      (await (await fetch(`${kit.mockRoot}/__mock/guardrails`)).json()) as {
        last: { webhook?: { tool?: string; stage?: string } };
      }
    ).last.webhook;

  beforeAll(async () => {
    kit = await startMcpKit(
      { virtualServers: [toolset('vs-a', 'a'), toolset('vs-b', 'b')] },
      { keyring },
      {
        modern: true,
        guardrails: [],
      },
    );
    const hook = {
      id: 'w-tools',
      organizationId: ORG,
      name: 'Tool webhook',
      enabled: true,
      stage: 'tool_call' as const,
      type: 'webhook' as const,
      config: { url: `${kit.mockRoot}/guardrail-webhook`, timeoutMs: 2_000 },
      secret: encrypt(keyring, 'whsec-tools', 'guardrail:w-tools'),
      action: 'block' as const,
    };
    kit.setGuardrails([hook]);
  });
  afterAll(async () => {
    await kit.close();
  });

  it('guardrails see the upstream <server>__<tool>, not the alias', async () => {
    const res = await kit.rpc(
      KEYS.dev,
      'tools/call',
      { name: 'lookup', arguments: { text: 'hello' } },
      '/mcp/v/a',
    );
    expect(res.body?.result?.content?.[0]?.text).toBe('hello');
    expect(await lastWebhook()).toMatchObject({ stage: 'tool_call', tool: 'files__echo' });
  });

  it('a request state from one virtual server is refused on another', async () => {
    const caps = { elicitation: { form: {} } };
    const first = await kit.modern(
      KEYS.dev,
      'tools/call',
      { name: 'ask', arguments: { action: 'merge' } },
      { path: '/mcp/v/a', capabilities: caps },
    );
    expect(first.body?.result).toMatchObject({ resultType: 'input_required' });
    const retry = (path: string) =>
      kit.modern(
        KEYS.dev,
        'tools/call',
        {
          name: 'ask',
          arguments: { action: 'merge' },
          inputResponses: { answer: { action: 'accept', content: { ok: true } } },
          requestState: first.body?.result?.requestState,
        },
        { path, capabilities: caps },
      );
    const replayed = await retry('/mcp/v/b');
    expect(replayed.body?.error?.code).toBe(-32602);
    expect(replayed.body?.error?.message).toMatch(/requestState is invalid/);
    // Where it was issued it still works.
    const done = await retry('/mcp/v/a');
    expect(done.body?.result?.content?.[0]?.text).toBe('confirmed: yes');
  });
});

describe('the Origin of browser requests (DNS rebinding)', () => {
  let kit: McpKit;
  const post = (path: string, origin?: string) =>
    fetch(`${kit.base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYS.dev}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(origin !== undefined ? { origin } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

  beforeAll(async () => {
    kit = await startMcpKit(controls, {
      // As deployments set them: the dashboard's origins may be a list (DASHBOARD_ORIGIN).
      mcpAllowedOrigins: originList(
        'https://app.example.com/,https://app.example.org',
        undefined,
        ' http://localhost:5173 ',
      ),
    });
  });
  afterAll(async () => {
    await kit.close();
  });

  it('refuses a page of another origin, on /mcp and on a virtual server', async () => {
    for (const path of ['/mcp', PATH])
      for (const origin of [
        'http://evil.example',
        'null',
        'https://app.example.com.evil.example',
      ]) {
        const res = await post(path, origin);
        expect(res.status, `${path} ${origin}`).toBe(403);
        expect(((await res.json()) as { error?: { message?: string } }).error?.message).toMatch(
          /is not allowed/,
        );
      }
  });

  it('lets allowed origins and non-browser clients (no Origin) through', async () => {
    for (const path of ['/mcp', PATH]) {
      expect((await post(path)).status).toBe(200);
      expect((await post(path, 'https://app.example.com')).status).toBe(200);
      expect((await post(path, 'https://app.example.org')).status).toBe(200);
      expect((await post(path, 'http://localhost:5173')).status).toBe(200);
    }
  });
});
