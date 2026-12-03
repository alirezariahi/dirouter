/**
 * Virtual MCP servers and toolsets (card 38.2) against two fake upstream servers: a toolset made
 * of tools of both, renamed and redescribed, served at /mcp/v/<slug> to the keys it is assigned to.
 */
import type { McpControls } from '@dirouter/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { KEYS, type McpKit, ORG, SERVERS, startMcpKit } from '../testing/mcp-kit.js';

const controls: McpControls = {
  virtualServers: [
    {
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
    },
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
};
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
          ...controls.virtualServers[0]!,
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
