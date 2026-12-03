/** Anthropic context editing in the mock (card 43.2). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyContextManagement, CLEARED_PLACEHOLDER } from './context-editing.js';
import { buildServer } from './server.js';

const tokens = (value: unknown) => Math.max(1, Math.ceil(JSON.stringify(value ?? '').length / 4));
const BETA = 'context-management-2025-06-27';

/** `n` rounds of read_file / bash calls, each with a large result. */
function conversation(n: number) {
  const messages: Record<string, unknown>[] = [{ role: 'user', content: 'Fix the failing test.' }];
  for (let i = 0; i < n; i++) {
    const name = i % 2 === 0 ? 'read_file' : 'bash';
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `toolu_${String(i)}`, name, input: { i } }],
    });
    messages.push({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: `toolu_${String(i)}`, content: 'x'.repeat(4_000) },
      ],
    });
  }
  messages.push({ role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Thanks' });
  return messages;
}
const edit = (over: Record<string, unknown> = {}) => ({
  edits: [
    {
      type: 'clear_tool_uses_20250919',
      trigger: { type: 'input_tokens', value: 5_000 },
      keep: { type: 'tool_uses', value: 2 },
      ...over,
    },
  ],
});

describe('applyContextManagement', () => {
  it('clear_thinking_20251015 drops the thinking of earlier turns (Claude Code)', () => {
    const turn = (i: number) => ({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'deep '.repeat(200), signature: `s${String(i)}` },
        { type: 'text', text: `turn ${String(i)}` },
      ],
    });
    const body = {
      messages: [
        { role: 'user', content: 'go' },
        turn(1),
        { role: 'user', content: 'on' },
        turn(2),
      ],
      context_management: {
        edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }],
      },
    };
    expect(applyContextManagement(body, undefined, tokens)).toHaveProperty('error');
    const out = applyContextManagement(body, BETA, tokens);
    if ('error' in out) throw new Error(out.error);
    const kinds = (out.body.messages as { content: unknown }[]).map((m) =>
      Array.isArray(m.content) ? (m.content as { type: string }[]).map((b) => b.type) : 'text',
    );
    expect(kinds).toEqual(['text', ['text'], 'text', ['thinking', 'text']]);
    expect(out.applied).toMatchObject([
      { type: 'clear_thinking_20251015', cleared_thinking_turns: 1 },
    ]);
    // `keep: 'all'` leaves every turn's thinking.
    const all = applyContextManagement(
      {
        ...body,
        context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
      },
      BETA,
      tokens,
    );
    expect('error' in all ? [] : all.applied).toEqual([]);
  });

  it('needs the beta header, and can refuse the field like an endpoint without it', () => {
    const body = { messages: conversation(2), context_management: edit() };
    expect(applyContextManagement(body, undefined, tokens)).toMatchObject({
      error: expect.stringContaining(BETA) as string,
    });
    expect(applyContextManagement(body, BETA, tokens, true)).toHaveProperty('error');
    expect(applyContextManagement({ messages: [] }, undefined, tokens)).toEqual({
      body: { messages: [] },
      applied: [],
    });
  });

  it('clears the oldest tool results above the trigger and keeps the last ones', () => {
    const body = { messages: conversation(6), context_management: edit() };
    const out = applyContextManagement(body, `other,${BETA}`, tokens);
    if ('error' in out) throw new Error(out.error);
    const results = (out.body.messages as { content: unknown }[])
      .flatMap((m) => (Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : []))
      .filter((b) => b.type === 'tool_result')
      .map((b) => b.content);
    expect(results.slice(0, 4)).toEqual(Array(4).fill(CLEARED_PLACEHOLDER));
    expect(results.slice(4)).toEqual(['x'.repeat(4_000), 'x'.repeat(4_000)]);
    expect(out.applied).toEqual([
      expect.objectContaining({ type: 'clear_tool_uses_20250919', cleared_tool_uses: 4 }),
    ]);
    expect(out.applied[0]?.cleared_input_tokens).toBeGreaterThan(3_900);
    expect(out.body).not.toHaveProperty('context_management');
  });

  it('honours exclude_tools, clear_tool_inputs, clear_at_least and the trigger', () => {
    const excluded = applyContextManagement(
      {
        messages: conversation(6),
        context_management: edit({ exclude_tools: ['bash'], clear_tool_inputs: true }),
      },
      BETA,
      tokens,
    );
    if ('error' in excluded) throw new Error(excluded.error);
    expect(excluded.applied[0]?.cleared_tool_uses).toBe(2);
    const uses = (excluded.body.messages as { content: unknown }[])
      .flatMap((m) => (Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : []))
      .filter((b) => b.type === 'tool_use');
    expect(uses[0]?.input).toEqual({});
    expect(uses[1]?.input).toEqual({ i: 1 });

    const notEnough = applyContextManagement(
      {
        messages: conversation(6),
        context_management: edit({ clear_at_least: { type: 'input_tokens', value: 1_000_000 } }),
      },
      BETA,
      tokens,
    );
    expect(notEnough).toMatchObject({ applied: [] });
    const below = applyContextManagement(
      {
        messages: conversation(6),
        context_management: edit({ trigger: { type: 'input_tokens', value: 1_000_000 } }),
      },
      BETA,
      tokens,
    );
    expect(below).toMatchObject({ applied: [] });
  });
});

describe('/v1/messages with context management', () => {
  const app = buildServer();
  let base = '';
  beforeAll(async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    base = `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`;
  });
  afterAll(async () => {
    await app.close();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k', ...headers },
      body: JSON.stringify(body),
    });

  it('counts input tokens after clearing and reports the applied edit', async () => {
    const plain = (await (
      await post({ model: 'claude-x', max_tokens: 10, messages: conversation(8) })
    ).json()) as { usage: { input_tokens: number } };
    const res = await post(
      { model: 'claude-x', max_tokens: 10, messages: conversation(8), context_management: edit() },
      { 'anthropic-beta': BETA },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      usage: { input_tokens: number };
      context_management: { applied_edits: { cleared_tool_uses: number }[] };
    };
    expect(json.context_management.applied_edits[0]?.cleared_tool_uses).toBe(6);
    expect(json.usage.input_tokens).toBeLessThan(plain.usage.input_tokens / 3);
  });

  it('answers 400 without the beta or with no_context_management', async () => {
    const body = {
      model: 'claude-x',
      max_tokens: 10,
      messages: conversation(1),
      context_management: edit(),
    };
    expect((await post(body)).status).toBe(400);
    expect(
      (await post(body, { 'anthropic-beta': BETA, 'x-mock': 'no_context_management' })).status,
    ).toBe(400);
  });
});
