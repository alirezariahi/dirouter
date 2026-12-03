/**
 * Card 38.2: virtual MCP servers with curated toolsets at /mcp/v/<slug>. A toolset with tools from
 * two upstream servers works in the official MCP client; a tool outside the set is neither listed
 * nor callable there; only the assigned keys may use it.
 */
import assert from 'node:assert/strict';

import { McpError } from '@modelcontextprotocol/sdk/types.js';

import { published } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  key,
  mcpServer,
  rpc,
  toolNames,
  sdkClient,
  mcpCalls,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const gh = await mcpServer('gh', `/mcp/gh${TAG}`);
    const files = await mcpServer('files', `/mcp/files${TAG}`);
    const allowed = await key('vs-allowed');
    const other = await key('vs-other');
    const slug = `s7-support-${TAG}`;
    const virtual = (
      await published(() =>
        org(
          'POST',
          'mcp/virtual-servers',
          {
            name: `S7 support ${TAG}`,
            slug,
            tools: [
              {
                serverId: gh.id,
                tool: 'echo',
                alias: 'say',
                description: 'Says the text back to the customer',
              },
              { serverId: files.id, tool: 'add' },
            ],
            keyIds: [allowed.id],
          },
          201,
        ),
      )
    ).body;
    cleanups.push(() => org('DELETE', `mcp/virtual-servers/${virtual.id}`, undefined, null));
    setup = { gh, files, allowed, other, virtual, path: `/mcp/v/${slug}` };
    return setup;
  }

  await scenario(
    '38.2 a virtual server with tools from two upstreams works in the official MCP client',
    async () => {
      const { files, allowed, virtual, path } = await prepared();
      assert.equal(virtual.endpoint, path);
      const client = await sdkClient(allowed.key, path);
      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map((t) => t.name).sort(), [`${files.slug}__add`, 'say'].sort());
      const say = tools.find((t) => t.name === 'say');
      assert.equal(say.description, 'Says the text back to the customer');
      assert.deepEqual(say.inputSchema.required, ['text'], 'the schema comes from upstream');
      const said = await client.callTool({ name: 'say', arguments: { text: 'hello s7' } });
      assert.equal(said.content[0].text, 'hello s7');
      const sum = await client.callTool({ name: `${files.slug}__add`, arguments: { a: 2, b: 3 } });
      assert.equal(sum.content[0].text, '5');
      // A toolset: no resources or prompts there.
      assert.deepEqual((await client.listResources()).resources, []);
      assert.deepEqual((await client.listPrompts()).prompts, []);
      await client.close();

      const calls = await mcpCalls(allowed.id, 2);
      assert.ok(
        calls.every((c) => c.virtualServerId === virtual.id),
        `virtualServerId on every call: ${JSON.stringify(calls.map((c) => c.virtualServerId))}`,
      );
      assert.deepEqual(calls.map((c) => `${c.tool}:${c.status}`).sort(), [
        'add:success',
        'echo:success',
      ]);
    },
  );

  await scenario(
    '38.2 a tool outside the toolset is neither listed nor callable there, even by its full name',
    async () => {
      const { gh, files, allowed, path } = await prepared();
      const client = await sdkClient(allowed.key, path);
      for (const name of [`${gh.slug}__echo`, `${gh.slug}__whoami`, `${files.slug}__echo`]) {
        let refused;
        try {
          await client.callTool({ name, arguments: { text: 'x' } });
        } catch (error) {
          refused = error;
        }
        assert.ok(refused instanceof McpError, `${name}: ${String(refused)}`);
        assert.equal(refused.code, -32602, `${name}: ${refused.message}`);
      }
      await client.close();
      // The same key on /mcp still sees every tool of both servers.
      const all = await toolNames(allowed.key);
      assert.ok(all.includes(`${gh.slug}__whoami`) && all.includes(`${files.slug}__echo`));
    },
  );

  await scenario(
    '38.2 only assigned keys reach the virtual server; unknown and disabled ones are 404',
    async () => {
      const { other, allowed, virtual, path } = await prepared();
      assert.equal((await rpc(other.key, 'tools/list', {}, { path })).status, 404);
      assert.equal(
        (await rpc(allowed.key, 'tools/list', {}, { path: `${path}-nope` })).status,
        404,
      );
      await published(() =>
        org('PATCH', `mcp/virtual-servers/${virtual.id}`, { enabled: false }, 200),
      );
      assert.equal((await rpc(allowed.key, 'tools/list', {}, { path })).status, 404);
      await published(() =>
        org('PATCH', `mcp/virtual-servers/${virtual.id}`, { enabled: true }, 200),
      );
      assert.equal((await rpc(allowed.key, 'tools/list', {}, { path })).status, 200);
      // Invalid toolsets are refused when saved.
      const bad = await org(
        'POST',
        'mcp/virtual-servers',
        { name: 'bad', slug: `s7-bad-${TAG}`, tools: [{ serverId: 'mcp_nope', tool: 'x' }] },
        null,
      );
      assert.equal(bad.response.status, 422, bad.text);
    },
  );
}
