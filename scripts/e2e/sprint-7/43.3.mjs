/**
 * Card 43.3: a conversation too long for every candidate model. The default is still the
 * `context_length_exceeded` error; with `truncate` the oldest turns are removed (tool calls and
 * their results together) and the answer says so in a header and the request log; with
 * `summarize` the removed turns become a summary written by the organization's summary model.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { chat, published } from '../harness.mjs';

export async function register({ scenario, cleanups, org, key, privateModel, mockBody, logged }) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const { slug } = await privateModel('tiny', { extra: { contextWindow: 4000 } });
    const caller = await key('overflow');
    const original = (await org('GET', 'context/settings')).body;
    cleanups.push(() =>
      published(() =>
        org(
          'PUT',
          'context/settings',
          { overflow: original.overflow, summaryModel: original.summaryModel },
          null,
        ),
      ),
    );
    setup = { slug, caller };
    return setup;
  }

  /**
   * About 6500 estimated tokens: old turns, a tool call with its result, then a short question. The
   * 4000-token window leaves room for the summary the gateway sets aside (6000 characters, counted
   * at 3 characters per token), as any real model does.
   */
  const conversation = (slug, marker) => {
    const filler = (n) => `${String(n)} ${'lorem ipsum dolor sit amet '.repeat(45)}`;
    const messages = [];
    for (let i = 0; i < 10; i++) {
      messages.push({ role: 'user', content: `old question ${filler(i)}` });
      messages.push({ role: 'assistant', content: `old answer ${filler(i)}` });
    }
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_s7', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
      ],
    });
    messages.push({ role: 'tool', tool_call_id: 'call_s7', content: filler('tool') });
    messages.push({ role: 'user', content: `${marker} and now the real question?` });
    return { model: slug, max_tokens: 16, messages };
  };

  /** Changes the overflow settings; a new snapshot is only awaited when they change. */
  async function settings(body) {
    const current = (await org('GET', 'context/settings')).body;
    if (current.overflow === body.overflow && current.summaryModel === body.summaryModel) return;
    await published(() => org('PUT', 'context/settings', body));
  }

  await scenario('43.3 the default is still the context_length_exceeded error', async () => {
    const { slug, caller } = await prepared();
    await settings({ overflow: 'error', summaryModel: null });
    const answer = await chat(caller.key, conversation(slug, `err-${randomUUID()}`));
    assert.equal(answer.response.status, 400, answer.text);
    assert.match(answer.text, /context_length_exceeded/);
    const bad = await org('PUT', 'context/settings', { overflow: 'summarize' }, null);
    assert.equal(bad.response.status, 422, 'summarize needs a summary model');
  });

  await scenario(
    '43.3 truncate removes the oldest turns, keeps tool pairs whole and says so in a header and the log',
    async () => {
      const { slug, caller } = await prepared();
      await settings({ overflow: 'truncate', summaryModel: null });
      const marker = `trunc-${randomUUID()}`;
      const answer = await chat(caller.key, conversation(slug, marker));
      assert.equal(answer.response.status, 200, answer.text);
      const id = answer.response.headers.get('x-request-id');
      const header = answer.response.headers.get('x-dirouter-context-truncated') ?? '';
      const removed = Number(/^truncate; removed=(\d+)$/.exec(header)?.[1]);
      assert.ok(removed > 0, header);
      const sent = await mockBody(marker);
      assert.match(sent.messages[0].content, /^\[DiRouter: the \d+ oldest messages/);
      const toolCall = sent.messages.findIndex((m) => m.tool_calls);
      const toolResult = sent.messages.findIndex((m) => m.role === 'tool');
      assert.equal(toolCall >= 0, toolResult >= 0, 'a tool call and its result stay together');
      const row = await logged(id);
      assert.equal(row.routeDecision.contextOverflow.mode, 'truncate');
      assert.equal(row.routeDecision.contextOverflow.removedMessages, removed);

      // A client that prefers the error for one request still gets it.
      const strict = await chat(caller.key, conversation(slug, `strict-${randomUUID()}`), {
        'x-dirouter-context-overflow': 'error',
      });
      assert.equal(strict.response.status, 400, strict.text);
    },
  );

  await scenario(
    '43.3 summarize replaces the removed turns with a summary by the summary model',
    async () => {
      const { slug, caller } = await prepared();
      await settings({ overflow: 'summarize', summaryModel: 'mock/small' });
      const marker = `summ-${randomUUID()}`;
      const answer = await chat(caller.key, conversation(slug, marker));
      assert.equal(answer.response.status, 200, answer.text);
      assert.match(
        answer.response.headers.get('x-dirouter-context-truncated') ?? '',
        /^summarize; removed=\d+$/,
      );
      const sent = await mockBody(marker);
      assert.match(sent.messages[0].content, /^\[DiRouter: the \d+ oldest messages/);
      assert.ok(sent.messages[0].content.length > 120, 'the notice is followed by a summary');
    },
  );
}
