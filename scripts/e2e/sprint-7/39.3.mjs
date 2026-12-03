/**
 * Card 39.3: guardrails on tool calls and tool results, in chat and on the MCP gateway. A blocked
 * MCP call is never forwarded and comes back as a tool error; a tool result is redacted before it
 * reaches the client; in chat, a tool result is checked before routing and a model's tool-call
 * arguments before the client runs them.
 */
import assert from 'node:assert/strict';

import { request, urls } from '../harness.mjs';

export async function register({
  scenario,
  TAG,
  key,
  guardrail,
  mcpServer,
  rpc,
  sdkClient,
  mockBody,
}) {
  await scenario(
    '39.3 MCP: a blocked call is never forwarded; a tool result is redacted before it returns',
    async () => {
      const server = await mcpServer('tg', `/mcp/tg${TAG}`);
      const caller = await key('tool-stages', { mcpTools: [`${server.slug}__*`] });
      await guardrail({
        virtualKeyId: caller.id,
        type: 'keyword',
        stage: 'tool_call',
        action: 'block',
        message: 'No destructive commands',
        config: { terms: ['rm -rf'] },
      });
      await guardrail({
        virtualKeyId: caller.id,
        type: 'pii',
        stage: 'tool_result',
        action: 'redact',
        config: { type: 'email' },
      });
      const forwarded = async () =>
        (await request(`${urls.mock}/__mcp/calls`, {}, 200)).body.filter(
          (c) => c.server === `tg${TAG}`,
        ).length;
      const client = await sdkClient(caller.key);
      const before = await forwarded();
      const blocked = await client.callTool({
        name: `${server.slug}__echo`,
        arguments: { text: 'please rm -rf / now' },
      });
      assert.equal(blocked.isError, true);
      assert.match(blocked.content[0].text, /No destructive commands/);
      assert.equal(await forwarded(), before, 'the blocked call never reached the server');

      const redacted = await client.callTool({
        name: `${server.slug}__echo`,
        arguments: { text: 'write to jane.doe@example.com today' },
      });
      assert.equal(await forwarded(), before + 1);
      assert.ok(
        !redacted.content[0].text.includes('jane.doe@example.com'),
        redacted.content[0].text,
      );
      assert.match(redacted.content[0].text, /\[REDACTED\]/);
      await client.close();
      // The same through a plain request: the arguments pass the tool_call stage untouched.
      const plain = await rpc(caller.key, 'tools/call', {
        name: `${server.slug}__echo`,
        arguments: { text: 'harmless' },
      });
      assert.equal(plain.body.result.content[0].text, 'harmless');
    },
  );

  await scenario(
    '39.3 chat: a tool result is checked before routing, the user message is not its business',
    async () => {
      const caller = await key('tool-result');
      await guardrail({
        virtualKeyId: caller.id,
        type: 'keyword',
        stage: 'tool_result',
        action: 'block',
        config: { terms: ['DROP TABLE'] },
      });
      const marker = `tool-result-${TAG}`;
      const conversation = (toolText, userText) => ({
        model: 'mock/small',
        max_tokens: 16,
        messages: [
          { role: 'user', content: `${marker} ${userText}` },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'read_db', arguments: '{"q":"users"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: toolText },
        ],
      });
      const send = (body) =>
        fetch(`${urls.gateway}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${caller.key}` },
          body: JSON.stringify(body),
        });
      const blocked = await send(conversation('rows: 1; DROP TABLE users;', 'what is in it?'));
      assert.equal(blocked.status, 400, await blocked.text());
      assert.equal(await mockBody(`${marker} what is in it?`), undefined, 'never routed');
      const userSaysIt = await send(conversation('rows: 3', 'how do I DROP TABLE safely?'));
      assert.equal(userSaysIt.status, 200, await userSaysIt.text());
    },
  );

  await scenario(
    "39.3 chat: a model's tool-call arguments are redacted before the client runs them, in JSON and stream",
    async () => {
      const caller = await key('tool-call');
      await guardrail({
        virtualKeyId: caller.id,
        type: 'keyword',
        stage: 'tool_call',
        action: 'redact',
        config: { terms: ['Tehran'] },
      });
      const body = {
        model: 'mock/tool',
        max_tokens: 32,
        messages: [{ role: 'user', content: `weather? ${TAG}` }],
      };
      const send = (extra = {}) =>
        fetch(`${urls.gateway}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${caller.key}` },
          body: JSON.stringify({ ...body, ...extra }),
        });
      const json = await (await send()).json();
      const call = json.choices[0].message.tool_calls[0];
      assert.equal(call.function.name, 'get_weather');
      assert.deepEqual(JSON.parse(call.function.arguments), { city: '[REDACTED]' });
      const stream = await (await send({ stream: true })).text();
      const args = stream
        .split('\n')
        .filter((l) => l.startsWith('data: {'))
        .flatMap((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.tool_calls ?? [])
        .map((t) => t.function?.arguments ?? '')
        .join('');
      assert.deepEqual(JSON.parse(args), { city: '[REDACTED]' }, stream.slice(0, 600));
      assert.ok(!stream.includes('Tehran'), 'no part of the argument leaks in the stream');
    },
  );
}
