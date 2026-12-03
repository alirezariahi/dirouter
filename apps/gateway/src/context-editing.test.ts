/**
 * Provider-side context editing (card 43.2): the rules of when the gateway adds Anthropic's
 * `clear_tool_uses_20250919` configuration, and the whole path through a gateway and the mock
 * provider, which applies the clearing the way Anthropic documents it. The token numbers are
 * measured against the mock, not the real API.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CanonicalRequest, ConfigSnapshotInput } from '@dirouter/contracts';
import { ContextEditingConfig } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, encrypt, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  CONTEXT_EDITING_BETA,
  clearToolUsesEdit,
  offersContextEditing,
  withBeta,
  withContextEditing,
  refusesContextEditing,
} from './context-editing.js';
import { buildGateway } from './server.js';
import { sessionRequests } from './testing/claude-code-session.js';

const config = ContextEditingConfig.parse({ triggerInputTokens: 30_000, keepToolUses: 3 });
const anthropic = { type: 'anthropic' as const, options: {} };
const claude = { upstreamModel: 'claude-sonnet-4-6' };

/** A canonical conversation with `n` tool calls and results. */
function toolConversation(n: number, over: Partial<CanonicalRequest> = {}): CanonicalRequest {
  const messages: CanonicalRequest['messages'] = [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ];
  for (let i = 0; i < n; i++) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_call', id: `c${String(i)}`, name: 'Read', arguments: '{}' }],
    });
    messages.push({
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: `c${String(i)}`,
          content: [{ type: 'text', text: 'x' }],
        },
      ],
    });
  }
  return {
    inboundApi: 'anthropic.messages',
    model: 'm',
    system: [],
    messages,
    stream: false,
    ...over,
  };
}

describe('withContextEditing', () => {
  it('adds Anthropic’s clearing strategy as an upstream default', () => {
    const decision = withContextEditing(
      toolConversation(5),
      { contextEditing: config },
      {
        provider: anthropic,
        model: claude,
      },
    );
    expect(decision?.beta).toBe(CONTEXT_EDITING_BETA);
    expect(decision?.request.upstreamFields?.defaults).toEqual({
      context_management: {
        edits: [
          {
            type: 'clear_tool_uses_20250919',
            trigger: { type: 'input_tokens', value: 30_000 },
            keep: { type: 'tool_uses', value: 3 },
          },
        ],
      },
    });
  });

  it('leaves a request that already has context management unchanged', () => {
    const own = toolConversation(5, {
      passthrough: { context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] } },
    });
    expect(
      withContextEditing(own, { contextEditing: config }, { provider: anthropic, model: claude }),
    ).toBeUndefined();
    const forced = toolConversation(5, {
      upstreamFields: { set: { context_management: { edits: [] } } },
    });
    expect(
      withContextEditing(
        forced,
        { contextEditing: config },
        { provider: anthropic, model: claude },
      ),
    ).toBeUndefined();
  });

  it('only for Claude on Anthropic, with the option on and something to clear', () => {
    const request = toolConversation(5);
    const target = { provider: anthropic, model: claude };
    expect(withContextEditing(request, {}, target)).toBeUndefined();
    expect(
      withContextEditing(
        request,
        { contextEditing: config },
        {
          provider: { type: 'openai', options: {} },
          model: claude,
        },
      ),
    ).toBeUndefined();
    expect(
      withContextEditing(
        request,
        { contextEditing: config },
        {
          provider: anthropic,
          model: { upstreamModel: 'mock-small' },
        },
      ),
    ).toBeUndefined();
    // No more tool results than the profile keeps: nothing would be cleared.
    expect(withContextEditing(toolConversation(3), { contextEditing: config }, target)).toBe(
      undefined,
    );
    expect(
      offersContextEditing({ type: 'anthropic', options: { contextEditing: false } }, claude),
    ).toBe(false);
  });

  it('writes every optional setting and merges the beta flag', () => {
    expect(
      clearToolUsesEdit({
        triggerInputTokens: 50_000,
        keepToolUses: 0,
        clearAtLeastTokens: 5_000,
        excludeTools: ['web_search'],
        clearToolInputs: true,
      }),
    ).toEqual({
      type: 'clear_tool_uses_20250919',
      trigger: { type: 'input_tokens', value: 50_000 },
      keep: { type: 'tool_uses', value: 0 },
      clear_at_least: { type: 'input_tokens', value: 5_000 },
      exclude_tools: ['web_search'],
      clear_tool_inputs: true,
    });
    expect(withBeta({ 'anthropic-beta': 'a,b' }, 'c')).toEqual({ 'anthropic-beta': 'a,b,c' });
    expect(withBeta({ 'Anthropic-Beta': 'c' }, 'c')).toEqual({ 'Anthropic-Beta': 'c' });
    expect(withBeta({}, 'c')).toEqual({ 'anthropic-beta': 'c' });
  });
});

describe('refusesContextEditing', () => {
  it('recognises a 400 about context management or its beta, and nothing else', () => {
    for (const body of [
      '{"type":"error","error":{"type":"invalid_request_error","message":"context_management: Extra inputs are not permitted"}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"Unexpected value(s) `context-management-2025-06-27` for the `anthropic-beta` header. Please consult our documentation at docs.anthropic.com or try again without the header."}}',
      '{"error":{"message":"context_management.edits.0.type: Input tag \'clear_tool_uses_20250919\' found using \'type\' does not match any of the expected tags"}}',
      'context management is not supported on this endpoint',
    ])
      expect(refusesContextEditing(body)).toBe(true);
    for (const body of [
      '{"type":"error","error":{"type":"invalid_request_error","message":"messages.3: tool_use ids were found without tool_result blocks immediately after"}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 64000 > 32000, which is the maximum allowed"}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"Unexpected value(s) `foo-2025-01-01` for the `anthropic-beta` header"}}',
      'Bad request',
      '',
    ])
      expect(refusesContextEditing(body)).toBe(false);
  });
});

describe('context editing through the gateway (mock provider)', () => {
  const keyring = parseKeyring(generateKey());
  const pepper = 'p'.repeat(32);
  const PLAIN = 'dr-context-editing-plain-0001';
  const EDITING = 'dr-context-editing-agent-0001';
  const mock = buildMock();
  let mockRoot = '';
  let gw: ReturnType<typeof buildGateway>;
  let base = '';

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const provider = (
      id: string,
      secret: string,
      // Clients' own beta flags pass through.
      options: Record<string, unknown> = { allowedBetas: ['*'] },
    ) => ({
      id,
      organizationId: 'org',
      slug: id,
      type: 'anthropic' as const,
      name: id,
      baseUrl: mockRoot,
      enabled: true,
      options,
      credentials: [
        { id: `${id}-k`, name: 'k', secret: encrypt(keyring, secret, `${id}-k`), enabled: true },
      ],
    });
    const model = (id: string, providerId: string) => ({
      id,
      organizationId: 'org',
      slug: id,
      providerId,
      upstreamModel: 'claude-sonnet-4-6',
      enabled: true,
      contextWindow: 1_000_000,
      pricing: { inputPerMTok: '3.00', outputPerMTok: '15.00' },
      capabilities: { tools: true },
    });
    const key = (id: string, secret: string, extra = {}) => ({
      id,
      hash: hashApiKey(secret, pepper),
      prefix: id,
      organizationId: 'org',
      teamId: null,
      projectId: 'prj',
      enabled: true,
      expiresAt: null,
      ...extra,
    });
    const snapshot: ConfigSnapshotInput = {
      schemaVersion: 1,
      version: 1,
      generatedAt: new Date().toISOString(),
      providers: [
        provider('an', 'sk-ant-mock'),
        // An endpoint that refuses context_management with a 400.
        provider('an-old', 'mock:no_context_management'),
        // An endpoint that answers 400 to every request, for a reason of its own.
        provider('an-bad', 'mock:status=400'),
        // An operator who never listed any client beta flag.
        provider('an-strict', 'sk-ant-mock', {}),
      ],
      models: [
        model('claude', 'an'),
        model('claude-old', 'an-old'),
        model('claude-bad', 'an-bad'),
        model('claude-strict', 'an-strict'),
      ],
      combos: [],
      aliases: [],
      virtualKeys: [
        key('vk-plain', PLAIN),
        // What an agent profile with context editing gives its key (card 43.2).
        key('vk-agent', EDITING, {
          contextEditing: { triggerInputTokens: 30_000, keepToolUses: 3 },
        }),
      ],
      settings: { defaultRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 5 } },
    };
    const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-context-editing-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
    gw = buildGateway({
      logger: createLogger({ service: 'test', level: 'silent' }),
      keyring,
      pepper,
      dataDir,
      emitUsage: () => undefined,
    });
    await gw.start();
    await gw.app.listen({ port: 0, host: '127.0.0.1' });
    const ga = gw.app.server.address();
    base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;
  });

  afterAll(async () => {
    await gw.app.close();
    await mock.close();
  });

  beforeEach(async () => {
    await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' });
  });

  const messages = (key: string, body: Record<string, unknown>, headers = {}) =>
    fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, ...headers },
      body: JSON.stringify(body),
    });
  const mockStats = async () =>
    (await (await fetch(`${mockRoot}/__mock/stats`)).json()) as {
      requests: number;
      byStatus: Record<string, number>;
      last: Record<string, unknown>[];
    };
  const inputTokens = async (res: Response) => {
    expect(res.status).toBe(200);
    return ((await res.json()) as { usage: { input_tokens: number } }).usage.input_tokens;
  };

  it('a long Claude Code session uses fewer input tokens with the option (measured on the mock)', async () => {
    const turns = sessionRequests(40, 'claude');
    let plain = 0;
    let edited = 0;
    let lastPlain = 0;
    let lastEdited = 0;
    for (const request of turns) {
      lastPlain = await inputTokens(await messages(PLAIN, request));
      lastEdited = await inputTokens(await messages(EDITING, request));
      plain += lastPlain;
      edited += lastEdited;
    }
    expect(edited).toBeLessThan(plain);
    expect(lastEdited).toBeLessThan(lastPlain / 2);
    // The fixture and the mock's token count are deterministic: these are the numbers recorded in
    // docs/gateway/context-editing.md (69% fewer over the session, 91% fewer on the last turn).
    expect({ plain, edited, lastPlain, lastEdited }).toEqual({
      plain: 1_465_485,
      edited: 461_026,
      lastPlain: 67_397,
      lastEdited: 6_157,
    });
    // Below the trigger the two keys send the same prompt.
    const first = turns[0] ?? {};
    expect(await inputTokens(await messages(EDITING, first))).toBe(
      await inputTokens(await messages(PLAIN, first)),
    );
    const sent = (await mockStats()).last.at(-2) ?? {};
    expect(sent.context_management).toBeUndefined();
    // 82 requests with large bodies: a deadline, not a speed requirement.
  }, 60_000);

  it('sends the configuration upstream for an OpenAI-format client too', async () => {
    const history = sessionRequests(8, 'claude').at(-1) ?? {};
    // The same conversation in OpenAI format: assistant tool calls and tool messages.
    const openai: Record<string, unknown>[] = [];
    for (const m of history.messages as { role: string; content: unknown }[]) {
      if (typeof m.content === 'string') openai.push({ role: m.role, content: m.content });
      else
        for (const block of m.content as Record<string, unknown>[]) {
          if (block.type === 'text') openai.push({ role: m.role, content: block.text });
          if (block.type === 'tool_use')
            openai.push({
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: block.id,
                  type: 'function',
                  function: { name: block.name, arguments: JSON.stringify(block.input) },
                },
              ],
            });
          if (block.type === 'tool_result')
            openai.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.content });
        }
    }
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${EDITING}` },
      body: JSON.stringify({ model: 'claude', messages: openai }),
    });
    expect(res.status).toBe(200);
    const upstream = (await mockStats()).last.at(-1) ?? {};
    expect(upstream.context_management).toEqual({
      edits: [
        {
          type: 'clear_tool_uses_20250919',
          trigger: { type: 'input_tokens', value: 30_000 },
          keep: { type: 'tool_uses', value: 3 },
        },
      ],
    });
  });

  it('a request that already has context management is left unchanged', async () => {
    const request = {
      ...(sessionRequests(10, 'claude').at(-1) ?? {}),
      context_management: {
        edits: [
          {
            type: 'clear_tool_uses_20250919',
            trigger: { type: 'input_tokens', value: 1_000 },
            keep: { type: 'tool_uses', value: 1 },
          },
        ],
      },
    };
    const beta = { 'anthropic-beta': CONTEXT_EDITING_BETA };
    expect((await messages(EDITING, request, beta)).status).toBe(200);
    expect((await messages(PLAIN, request, beta)).status).toBe(200);
    const [withOption, without] = (await mockStats()).last.slice(-2);
    // Byte for byte what a key without the option sends: the client's own configuration.
    expect(withOption).toEqual(without);
    expect(withOption?.context_management).toEqual(request.context_management);
  });

  it('retries once without the configuration when the provider answers 400', async () => {
    const request = sessionRequests(8, 'claude-old').at(-1) ?? {};
    const res = await messages(EDITING, request);
    expect(res.status).toBe(200);
    const stats = await mockStats();
    expect(stats.byStatus).toEqual({ '400': 1, '200': 1 });
    expect(stats.last[0]?.context_management).toBeDefined();
    expect(stats.last[1]?.context_management).toBeUndefined();
    // A 400 to a request the gateway did not edit is the client's answer, not retried.
    await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' });
    const own = { ...request, context_management: { edits: [] } };
    expect((await messages(EDITING, own, { 'anthropic-beta': CONTEXT_EDITING_BETA })).status).toBe(
      400,
    );
    expect((await mockStats()).requests).toBe(1);
  });

  it('a 400 about something else is returned as it is, without a retry', async () => {
    const request = sessionRequests(8, 'claude-bad').at(-1) ?? {};
    const res = await messages(EDITING, request);
    expect(res.status).toBe(400);
    const stats = await mockStats();
    // One call, with the configuration: the refusal was not about it, so nothing is resent.
    expect(stats.requests).toBe(1);
    expect(stats.byStatus).toEqual({ '400': 1 });
    expect(stats.last[0]?.context_management).toBeDefined();
  });

  /**
   * What Claude Code 2.1 sends: extended thinking, its own `context_management` with
   * `clear_thinking_20251015`, and the context-management beta next to other flags.
   */
  const claudeCodeRequest = (model: string) => {
    const session = sessionRequests(8, model).at(-1) ?? {};
    const messages = (session.messages as { role: string; content: unknown }[]).map((m, i) =>
      m.role === 'assistant' && Array.isArray(m.content)
        ? {
            ...m,
            content: [
              {
                type: 'thinking',
                thinking: `Thinking about step ${String(i)}.`,
                signature: `sig-${String(i)}`,
              },
              ...(m.content as unknown[]),
            ],
          }
        : m,
    );
    return {
      ...session,
      max_tokens: 8_192,
      thinking: { type: 'enabled', budget_tokens: 4_096 },
      messages,
      context_management: {
        edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }],
      },
    };
  };
  const CLAUDE_CODE_BETAS = {
    'anthropic-beta':
      'claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27',
  };

  it('Claude Code’s own context_management works on a provider without allowedBetas', async () => {
    const request = claudeCodeRequest('claude-strict');
    const res = await messages(PLAIN, request, CLAUDE_CODE_BETAS);
    // The mock, like Anthropic, refuses context_management without its beta flag.
    expect(res.status).toBe(200);
    const sent = (await mockStats()).last.at(-1) ?? {};
    expect(sent.context_management).toEqual(request.context_management);
  });

  it('the gateway never changes a client’s clear_thinking configuration, even for a profile key', async () => {
    const request = claudeCodeRequest('claude-strict');
    // Above the profile’s keepToolUses, so the gateway would add its own edit to a bare request.
    expect((await messages(EDITING, request, CLAUDE_CODE_BETAS)).status).toBe(200);
    expect((await messages(PLAIN, request, CLAUDE_CODE_BETAS)).status).toBe(200);
    const [withProfile, without] = (await mockStats()).last.slice(-2);
    expect(withProfile).toEqual(without);
    expect(withProfile?.context_management).toEqual(request.context_management);
  });

  it('the gateway’s own edit reaches a provider without allowedBetas with its beta', async () => {
    const request = sessionRequests(8, 'claude-strict').at(-1) ?? {};
    const res = await messages(EDITING, request);
    expect(res.status).toBe(200);
    const stats = await mockStats();
    expect(stats.requests).toBe(1);
    expect(stats.last[0]?.context_management).toBeDefined();
  });
});
