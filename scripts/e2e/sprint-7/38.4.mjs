/**
 * Card 38.4: tool access policies in the rule language, with a log-only mode. "add only for the
 * admin roles" hides the tool from a member's tools/list and refuses the call; a condition on an
 * argument is enforced on the call; in log-only mode the match is recorded and nothing is refused.
 */
import assert from 'node:assert/strict';

import { published } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  key,
  member,
  mcpServer,
  rpc,
  toolNames,
  mcpCalls,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const server = await mcpServer('pol', `/mcp/pol${TAG}`);
    const bob = await member('MEMBER');
    const tools = [`${server.slug}__*`];
    const ownerKey = await key('pol-owner', { mcpTools: tools });
    const memberKey = await key('pol-member', { mcpTools: tools }, bob.org);
    const policy = async (body) => {
      const created = (await published(() => org('POST', 'mcp/policies', body, 201))).body;
      cleanups.push(() => org('DELETE', `mcp/policies/${created.id}`, undefined, null));
      return created;
    };
    const adminsOnly = await policy({
      name: `Add only for admins ${server.slug}`,
      effect: 'deny',
      condition: `tool.server == '${server.slug}' && tool.upstream == 'add' && identity.role != 'owner' && identity.role != 'admin'`,
      message: 'Only admins may add',
    });
    const noEtc = await policy({
      name: `No /etc ${server.slug}`,
      effect: 'deny',
      priority: 20,
      condition: `tool.server == '${server.slug}' && tool.args.text.startsWith('/etc')`,
    });
    setup = { server, bob, ownerKey, memberKey, adminsOnly, noEtc };
    return setup;
  }

  const call = (raw, name, args) => rpc(raw, 'tools/call', { name, arguments: args });

  await scenario(
    '38.4 "add only for the admin roles": hidden from a member\'s list and refused on call',
    async () => {
      const { server, ownerKey, memberKey } = await prepared();
      const add = `${server.slug}__add`;
      assert.ok((await toolNames(ownerKey.key)).includes(add), 'the owner sees add');
      const memberTools = await toolNames(memberKey.key);
      assert.ok(!memberTools.includes(add), `the member does not: ${memberTools.join()}`);
      assert.ok(memberTools.includes(`${server.slug}__echo`));
      const allowed = await call(ownerKey.key, add, { a: 40, b: 2 });
      assert.equal(allowed.body.result.content[0].text, '42');
      const denied = await call(memberKey.key, add, { a: 1, b: 1 });
      assert.equal(denied.body.error?.code, -32003, denied.text);
      assert.match(denied.body.error.message, /Only admins may add/);
      const logged = await mcpCalls(memberKey.id, 1);
      const entry = logged.find((c) => c.tool === 'add');
      assert.equal(entry.status, 'denied');
      assert.equal(entry.policy?.effect, 'deny', JSON.stringify(entry.policy));
    },
  );

  await scenario(
    '38.4 a condition on an argument hides nothing and is enforced when the tool is called',
    async () => {
      const { server, ownerKey, noEtc } = await prepared();
      const echo = `${server.slug}__echo`;
      assert.ok((await toolNames(ownerKey.key)).includes(echo));
      const denied = await call(ownerKey.key, echo, { text: '/etc/hosts' });
      assert.equal(denied.body.error?.code, -32003, denied.text);
      assert.match(denied.body.error.message, new RegExp(noEtc.name.replace(/[/]/g, '\\/')));
      const passed = await call(ownerKey.key, echo, { text: '/home/notes' });
      assert.equal(passed.body.result.content[0].text, '/home/notes');
      // The same evaluation is available as a dry run in the control API.
      const tried = (
        await org('POST', 'mcp/policies/evaluate', {
          identity: { role: 'member' },
          tool: { name: echo, args: { text: '/etc/passwd' } },
        })
      ).body;
      assert.equal(tried.effect, 'deny', JSON.stringify(tried));
      assert.equal(tried.decidedBy.id, noEtc.id);
      // A condition the gateway could not compile is refused when saved.
      const bad = await org(
        'POST',
        'mcp/policies',
        { name: 'bad', effect: 'deny', condition: 'tool.x == 1' },
        null,
      );
      assert.equal(bad.response.status, 422, bad.text);
    },
  );

  await scenario(
    '38.4 log-only mode records the match with the call and rejects nothing',
    async () => {
      const { server, memberKey, adminsOnly } = await prepared();
      await published(() => org('PATCH', `mcp/policies/${adminsOnly.id}`, { mode: 'log_only' }));
      const add = `${server.slug}__add`;
      assert.ok((await toolNames(memberKey.key)).includes(add), 'listed again');
      const answer = await call(memberKey.key, add, { a: 2, b: 2 });
      assert.equal(answer.body.result?.content?.[0]?.text, '4', answer.text);
      const entry = await mcpCalls(memberKey.id, 2).then((calls) =>
        calls.find((c) => c.tool === 'add' && c.status === 'success'),
      );
      assert.ok(entry, 'the allowed call is in the log');
      assert.equal(entry.policy.effect, 'allow', JSON.stringify(entry.policy));
      assert.deepEqual(
        entry.policy.logOnly.map((m) => [m.id, m.effect]),
        [[adminsOnly.id, 'deny']],
      );
      const audit = (await org('GET', 'audit?action=mcp_tool_policy.updated&limit=20')).body.items;
      assert.ok(
        audit.some((a) => a.targetId === adminsOnly.id),
        'the change is audited',
      );
    },
  );
}
