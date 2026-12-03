/**
 * Shortening a conversation that no candidate has the context for (card 43.3): the cut points,
 * truncation and summary on their own, then through a gateway and the mock provider (which, like
 * Anthropic, refuses a tool call without its result).
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  CanonicalMessage,
  CanonicalRequest,
  ConfigSnapshotInput,
  UsageEvent,
} from '@dirouter/contracts';
import { estimateRequestTokens, roughTokens } from '@dirouter/model-catalog';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, encrypt, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  largestContextWindow,
  overflowPolicyFor,
  safeCuts,
  shortenForContext,
  summarizeToFit,
  transcriptOf,
  truncateToFit,
} from './context-overflow.js';
import { buildGateway } from './server.js';

const estimate = (request: CanonicalRequest) => estimateRequestTokens(request, roughTokens);
const text = (role: 'user' | 'assistant', value: string): CanonicalMessage => ({
  role,
  content: [{ type: 'text', text: value }],
});

/** A deterministic agent conversation: text turns, single and parallel tool calls. */
function conversation(rounds: number, size = 800): CanonicalMessage[] {
  const messages: CanonicalMessage[] = [text('user', 'Please fix the build.')];
  for (let i = 0; i < rounds; i++) {
    const parallel = i % 3 === 0 ? 2 : 1;
    const ids = Array.from({ length: parallel }, (_, j) => `call_${String(i)}_${String(j)}`);
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `Step ${String(i)}` },
        ...ids.map((id) => ({ type: 'tool_call' as const, id, name: 'Read', arguments: '{}' })),
      ],
    });
    for (const id of ids)
      messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: id,
            content: [{ type: 'text', text: `${id} `.repeat(size / 10) }],
          },
        ],
      });
    if (i % 4 === 3) messages.push(text('user', `Keep going ${String(i)}`));
  }
  messages.push(text('assistant', 'Almost done.'), text('user', 'Finish it.'));
  return messages;
}
const request = (messages: CanonicalMessage[], over: Partial<CanonicalRequest> = {}) =>
  ({
    inboundApi: 'openai.chat',
    model: 'm',
    system: [{ type: 'text', text: 'You are a careful coding agent.' }],
    messages,
    tools: [{ name: 'Read', parameters: { type: 'object' } }],
    stream: false,
    ...over,
  }) as CanonicalRequest;

/** Every tool call has its result and every result its call. */
function pairsIntact(messages: readonly CanonicalMessage[]): boolean {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const m of messages)
    for (const p of m.content) {
      if (p.type === 'tool_call') calls.add(p.id);
      if (p.type === 'tool_result') results.add(p.toolCallId);
    }
  return [...calls].every((c) => results.has(c)) && [...results].every((r) => calls.has(r));
}

describe('safeCuts', () => {
  it('a tool_use and its tool_result are never separated, whatever the cut', () => {
    for (const rounds of [1, 2, 5, 13, 30]) {
      const messages = conversation(rounds, 50);
      const cuts = safeCuts(messages);
      expect(cuts.length).toBeGreaterThan(0);
      for (const cut of cuts) {
        const kept = messages.slice(cut);
        expect(pairsIntact(kept)).toBe(true);
        expect(kept[0]?.role).not.toBe('tool');
        // The latest user turn is always kept.
        expect(kept.at(-1)).toEqual(text('user', 'Finish it.'));
      }
      // Never a cut between a call and its result.
      messages.forEach((m, i) => {
        if (m.role === 'tool') expect(cuts).not.toContain(i);
      });
    }
  });
});

describe('truncateToFit', () => {
  it('drops the oldest turns, keeps the system prompt, tools and tool pairs, and says so', () => {
    const original = request(conversation(30));
    const before = estimate(original);
    const out = truncateToFit(original, Math.floor(before / 3), estimate);
    expect(out).toBeDefined();
    if (!out) return;
    expect(out.mode).toBe('truncate');
    expect(out.inputTokensBefore).toBe(before);
    expect(out.inputTokensAfter).toBeLessThanOrEqual(Math.floor(before / 3));
    expect(out.request.system).toEqual(original.system);
    expect(out.request.tools).toEqual(original.tools);
    expect(pairsIntact(out.request.messages)).toBe(true);
    const first = out.request.messages[0];
    expect(first?.role).toBe('user');
    expect(first?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(`the ${String(out.removedMessages)} oldest messages`) as string,
    });
    expect(out.request.messages.slice(1)).toEqual(original.messages.slice(out.removedMessages));
  });

  it('gives up when even the last turn does not fit', () => {
    expect(truncateToFit(request(conversation(10)), 20, estimate)).toBeUndefined();
  });
});

describe('summarizeToFit', () => {
  it('replaces the dropped turns by the summary', async () => {
    const original = request(conversation(30));
    const budget = Math.floor(estimate(original) / 3);
    let transcript = '';
    const out = await summarizeToFit(original, budget, estimate, (t) => {
      transcript = t;
      return Promise.resolve('The agent read the build files and found a typo.');
    });
    expect(out?.mode).toBe('summarize');
    expect(transcript).toContain('user: Please fix the build.');
    expect(transcript).toContain('assistant called Read');
    const first = out?.request.messages[0]?.content[0];
    expect(first).toMatchObject({ type: 'text' });
    expect((first as { text: string }).text).toContain('found a typo');
    expect(pairsIntact(out?.request.messages ?? [])).toBe(true);
    expect(out?.inputTokensAfter).toBeLessThanOrEqual(budget);
  });

  it('drops the turns without a summary when the summary model fails', async () => {
    const original = request(conversation(30));
    const out = await summarizeToFit(original, Math.floor(estimate(original) / 3), estimate, () =>
      Promise.resolve(undefined),
    );
    expect(out?.mode).toBe('truncate');
  });

  it('keeps the transcript to its most recent part', () => {
    const long = conversation(200, 4_000);
    const t = transcriptOf(long);
    expect(t.length).toBeLessThanOrEqual(48_000);
    expect(t).toContain('Finish it.');
  });
});

describe('policy and window', () => {
  it('follows the organization, unless the request asks for the error', () => {
    const key = { contextOverflow: { mode: 'truncate' as const } };
    expect(overflowPolicyFor({}, {})).toBeUndefined();
    expect(overflowPolicyFor(key, {})).toEqual({ mode: 'truncate' });
    expect(overflowPolicyFor(key, { 'x-dirouter-context-overflow': 'error' })).toBeUndefined();
  });

  it('uses the largest window, and never shortens for a model without a known limit', async () => {
    const model = (contextWindow?: number, enabled = true) =>
      ({ enabled, ...(contextWindow ? { contextWindow } : {}) }) as never;
    expect(largestContextWindow([model(8_000), model(32_000), model(64_000, false)])).toBe(32_000);
    expect(largestContextWindow([model(8_000), model()])).toBeUndefined();
    const big = request(conversation(30));
    const fits = await shortenForContext(
      big,
      { mode: 'truncate' },
      {
        models: [model(1_000_000)],
        estimate,
        summarize: () => Promise.resolve(undefined),
      },
    );
    expect(fits).toBeUndefined();
  });
});

describe('cautious fit for JSON- and code-heavy conversations', () => {
  /** Tool results full of JSON and code, which tokenize at about 3 characters per token. */
  function jsonHeavy(rounds: number): CanonicalMessage[] {
    const messages: CanonicalMessage[] = [text('user', 'Refactor the payment module.')];
    for (let i = 0; i < rounds; i++) {
      const id = `call_${String(i)}`;
      messages.push({
        role: 'assistant',
        content: [
          { type: 'tool_call', id, name: 'Read', arguments: `{"path":"src/p${String(i)}.ts"}` },
        ],
      });
      const rows = Array.from({ length: 12 }, (_, j) => ({
        id: j,
        amount: { value: i * 100 + j, currency: 'EUR' },
        tags: ['a', 'b'],
        ok: j % 2 === 0,
      }));
      messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: id,
            content: [
              {
                type: 'text',
                text: `${JSON.stringify(rows)}\nexport function f${String(i)}(x){return x?.a?.[0]??{b:[1,2]};}`,
              },
            ],
          },
        ],
      });
    }
    messages.push(text('user', 'Now run the tests.'));
    return messages;
  }
  /** What a tokenizer that sees 3 characters per token would count. */
  const dense = (r: CanonicalRequest) => estimateRequestTokens(r, (t) => Math.ceil(t.length / 3));

  it('a truncated request fits the window even at 3 characters per token', async () => {
    const window = 8_000;
    const original = request(jsonHeavy(40), { maxOutputTokens: 512 });
    expect(estimate(original) + 512).toBeGreaterThan(window);
    const out = await shortenForContext(
      original,
      { mode: 'truncate' },
      {
        models: [{ enabled: true, contextWindow: window } as never],
        estimate,
        summarize: () => Promise.resolve(undefined),
      },
    );
    expect(out?.mode).toBe('truncate');
    if (!out) return;
    expect(dense(out.request) + 512).toBeLessThanOrEqual(window);
    // What is reported is still the router's own estimate.
    expect(out.inputTokensAfter).toBe(estimate(out.request));
    expect(out.inputTokensBefore).toBe(estimate(original));
  });

  it('so does a summarized one', async () => {
    const window = 8_000;
    const original = request(jsonHeavy(40), { maxOutputTokens: 512 });
    const out = await shortenForContext(
      original,
      { mode: 'summarize', summaryModel: 's' },
      {
        models: [{ enabled: true, contextWindow: window } as never],
        estimate,
        // A long summary, JSON too: it takes the room the cut left for it.
        summarize: () =>
          Promise.resolve(
            JSON.stringify(
              Array.from({ length: 120 }, (_, i) => ({ file: `src/p${String(i)}.ts`, ok: true })),
            ).slice(0, 5_800),
          ),
      },
    );
    expect(out?.mode).toBe('summarize');
    expect(dense(out?.request ?? original) + 512).toBeLessThanOrEqual(window);
  });
});

describe('context overflow through the gateway', () => {
  const keyring = parseKeyring(generateKey());
  const pepper = 'p'.repeat(32);
  const ERROR_KEY = 'dr-overflow-error-key-00001';
  const TRUNCATE_KEY = 'dr-overflow-truncate-key-001';
  const SUMMARY_KEY = 'dr-overflow-summary-key-0001';
  const BROKEN_SUMMARY_KEY = 'dr-overflow-broken-summary-1';
  const ZDR_SUMMARY_KEY = 'dr-overflow-zdr-summary-0001';
  const SUMMARY_TEXT = 'SUMMARY: the agent read the build files and found a typo in main.ts';
  const mock = buildMock();
  let mockRoot = '';
  let gw: ReturnType<typeof buildGateway>;
  let base = '';
  const events: UsageEvent[] = [];
  const logLines: Record<string, unknown>[] = [];

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const provider = (
      id: string,
      type: 'anthropic' | 'openai-compatible',
      secret: string,
      dataPolicy?: { zdr: boolean },
    ) => ({
      id,
      ...(dataPolicy ? { dataPolicy } : {}),
      organizationId: 'org',
      slug: id,
      type,
      name: id,
      baseUrl: type === 'anthropic' ? mockRoot : `${mockRoot}/v1`,
      enabled: true,
      options: {},
      credentials: [
        { id: `${id}-k`, name: 'k', secret: encrypt(keyring, secret, `${id}-k`), enabled: true },
      ],
    });
    const model = (
      id: string,
      providerId: string,
      upstreamModel: string,
      contextWindow: number,
    ) => ({
      id,
      organizationId: 'org',
      slug: id,
      providerId,
      upstreamModel,
      enabled: true,
      contextWindow,
      pricing: { inputPerMTok: '1.00', outputPerMTok: '2.00' },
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
        // The conversation's own provider keeps no data (zero data retention).
        provider('an', 'anthropic', 'sk-ant', { zdr: true }),
        provider(
          'sum',
          'openai-compatible',
          `mock:text_b64=${Buffer.from(SUMMARY_TEXT).toString('base64url')}`,
        ),
        provider(
          'sumzdr',
          'openai-compatible',
          `mock:text_b64=${Buffer.from(SUMMARY_TEXT).toString('base64url')}`,
          { zdr: true },
        ),
        provider('broken', 'openai-compatible', 'mock:status=500'),
        // Refuses every prompt as too long, like a provider whose tokenizer counts more.
        provider('tight', 'openai-compatible', 'mock:context_length'),
        // Large windows that cannot serve: a disabled provider, and a model whose breaker the
        // test opens.
        { ...provider('down', 'openai-compatible', 'sk-down'), enabled: false },
        provider('wide', 'openai-compatible', 'sk-wide'),
      ],
      models: [
        // A small window: the conversation below is several times larger.
        model('small-claude', 'an', 'claude-haiku-4-5', 6_000),
        model('summarizer', 'sum', 'mock-small', 100_000),
        model('broken-summarizer', 'broken', 'mock-small', 100_000),
        model('zdr-summarizer', 'sumzdr', 'mock-small', 100_000),
        model('tight-model', 'tight', 'mock-small', 6_000),
        model('big-down', 'down', 'mock-small', 200_000),
        model('big-open', 'wide', 'mock-small', 200_000),
      ],
      combos: ['big-down', 'big-open'].map((big) => ({
        id: `cmb-${big}`,
        organizationId: 'org',
        slug: `with-${big}`,
        strategy: 'priority' as const,
        targets: [
          { modelId: big, order: 0 },
          { modelId: 'small-claude', order: 1 },
        ],
      })),
      aliases: [],
      virtualKeys: [
        key('vk-error', ERROR_KEY),
        key('vk-truncate', TRUNCATE_KEY, { contextOverflow: { mode: 'truncate' } }),
        key('vk-summary', SUMMARY_KEY, {
          contextOverflow: { mode: 'summarize', summaryModel: 'summarizer' },
        }),
        key('vk-broken', BROKEN_SUMMARY_KEY, {
          contextOverflow: { mode: 'summarize', summaryModel: 'broken-summarizer' },
        }),
        key('vk-zdr', ZDR_SUMMARY_KEY, {
          contextOverflow: { mode: 'summarize', summaryModel: 'zdr-summarizer' },
        }),
      ],
      settings: { defaultRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 5 } },
    };
    const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-overflow-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
    gw = buildGateway({
      logger: createLogger({
        service: 'test',
        level: 'info',
        destination: {
          write: (line: string) => {
            logLines.push(JSON.parse(line) as Record<string, unknown>);
          },
        },
      }),
      keyring,
      pepper,
      dataDir,
      emitUsage: (event) => {
        events.push(event);
      },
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
    events.length = 0;
    logLines.length = 0;
    await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' });
  });

  /** A long OpenAI-format agent conversation with paired tool calls. */
  const longChat = () => {
    const messages: Record<string, unknown>[] = [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Please fix the build.' },
    ];
    for (let i = 0; i < 24; i++) {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: `call_${String(i)}`,
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: `src/f${String(i)}.ts` }),
            },
          },
        ],
      });
      messages.push({
        role: 'tool',
        tool_call_id: `call_${String(i)}`,
        content: `export const value${String(i)} = ${String(i)};\n`.repeat(40),
      });
    }
    messages.push({ role: 'user', content: 'Now run the build again.' });
    return {
      model: 'small-claude',
      max_tokens: 512,
      tools: [
        { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
      ],
      messages,
    };
  };
  const chat = (
    key: string,
    headers: Record<string, string> = {},
    extra: Record<string, unknown> = {},
  ) =>
    fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
      body: JSON.stringify({ ...longChat(), ...extra }),
    });
  const upstream = async () =>
    (
      (await (await fetch(`${mockRoot}/__mock/stats`)).json()) as {
        last: { system?: unknown; messages: { role: string; content: unknown }[] }[];
      }
    ).last;

  it('the default is still the current error', async () => {
    const res = await chat(ERROR_KEY);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'context_length_exceeded',
    );
    expect(res.headers.get('x-dirouter-context-truncated')).toBeNull();
    expect(await upstream()).toEqual([]);
  });

  it('truncates: the answer says so in a header and the log, and tool pairs stay whole', async () => {
    const res = await chat(TRUNCATE_KEY);
    expect(res.status).toBe(200);
    const header = res.headers.get('x-dirouter-context-truncated') ?? '';
    expect(header).toMatch(/^truncate; removed=\d+$/);
    const removed = Number(header.split('=')[1]);
    expect(removed).toBeGreaterThan(10);

    const [sent] = await upstream();
    expect(sent?.system).toContain('careful coding agent');
    const blocks = (sent?.messages ?? []).flatMap((m) =>
      Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [],
    );
    const uses = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id);
    const results = blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    expect(uses.length).toBeGreaterThan(0);
    expect(results).toEqual(uses);
    expect(JSON.stringify(sent?.messages[0])).toContain(`the ${String(removed)} oldest messages`);
    expect(JSON.stringify(sent?.messages.at(-1))).toContain('Now run the build again.');

    const log = logLines.find((l) => l.msg === 'context truncated');
    expect(log?.contextOverflow).toMatchObject({ mode: 'truncate', removedMessages: removed });
    const event = events.find((e) => e.virtualKeyId === 'vk-truncate');
    expect(event?.routeDecision?.contextOverflow).toMatchObject({
      mode: 'truncate',
      removedMessages: removed,
    });
    const overflow = event?.routeDecision?.contextOverflow;
    expect(overflow?.inputTokensAfter).toBeLessThan(overflow?.inputTokensBefore ?? 0);
  });

  it('a request can ask for the error even when its organization truncates', async () => {
    const res = await chat(TRUNCATE_KEY, { 'x-dirouter-context-overflow': 'error' });
    expect(res.status).toBe(400);
  });

  it('summarizes the dropped turns with the small model, called through the gateway', async () => {
    const res = await chat(SUMMARY_KEY);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^summarize; removed=\d+$/);
    const calls = await upstream();
    // First the summary (OpenAI-compatible mock), then the request itself (Anthropic mock).
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0])).toContain('read_file');
    expect(JSON.stringify(calls[1]?.messages[0])).toContain(SUMMARY_TEXT);
    // The summary call is a request of the same key, billed and logged like any other.
    expect(events.map((e) => e.requestedModel).sort()).toEqual(['small-claude', 'summarizer']);
  });

  it('falls back to dropping the turns when the summary model fails', async () => {
    const res = await chat(BROKEN_SUMMARY_KEY);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
    expect(
      logLines.some((l) => l.msg === 'context summary failed; dropping the turns instead'),
    ).toBe(true);
  });

  it('the summary call keeps the request’s data restrictions: a non-ZDR summarizer is never used', async () => {
    // The request allows zero-data-retention providers only; the organization’s summary model
    // runs on a provider that keeps data, so the dropped turns must not go there.
    const res = await chat(SUMMARY_KEY, {}, { provider: { zdr: true } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
    const calls = await upstream();
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).not.toContain('You summarize the earlier part');
    expect(events.some((e) => e.requestedModel === 'summarizer' && e.httpStatus === 200)).toBe(
      false,
    );
  });

  it('the summary call keeps the request’s ignore list', async () => {
    const res = await chat(SUMMARY_KEY, {}, { provider: { ignore: ['sum'] } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
    expect(await upstream()).toHaveLength(1);
  });

  it('a summarizer that meets the restrictions is used, for the same end user, tags and cost center', async () => {
    const res = await chat(
      ZDR_SUMMARY_KEY,
      { 'x-dirouter-tags': 'team-x', 'x-dirouter-cost-center': 'cc-42' },
      { provider: { zdr: true }, user: 'alice' },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^summarize; removed=\d+$/);
    expect(await upstream()).toHaveLength(2);
    const summary = events.find((e) => e.requestedModel === 'zdr-summarizer');
    const main = events.find((e) => e.requestedModel === 'small-claude');
    expect(summary).toMatchObject({ endUser: 'alice', tags: ['team-x'], costCenter: 'cc-42' });
    expect(main).toMatchObject({ endUser: 'alice', tags: ['team-x'], costCenter: 'cc-42' });
  });

  it('a provider that still refuses the shortened prompt: one call, its error, and the header', async () => {
    const res = await chat(TRUNCATE_KEY, {}, { model: 'tight-model' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'context_length_exceeded',
    );
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
    // Shortened once and sent once: no second round of truncation, no retry of the refusal.
    expect(await upstream()).toHaveLength(1);
  });

  it('the window that counts is the largest of the models that can serve: not a disabled provider', async () => {
    // big-down has room for the whole conversation, but its provider is disabled.
    const res = await chat(TRUNCATE_KEY, {}, { model: 'with-big-down' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
    expect(res.headers.get('x-dirouter-model')).toBe('small-claude');
  });

  it('nor a model whose breaker is open', async () => {
    gw.store.healthRegistry.modelBreaker('big-open').force('open', Date.now() + 60_000);
    try {
      const res = await chat(TRUNCATE_KEY, {}, { model: 'with-big-open' });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
      expect(res.headers.get('x-dirouter-model')).toBe('small-claude');
    } finally {
      gw.store.healthRegistry.modelBreaker('big-open').force('closed');
    }
    // With the breaker closed again the large window serves the whole conversation.
    const whole = await chat(TRUNCATE_KEY, {}, { model: 'with-big-open' });
    expect(whole.status).toBe(200);
    expect(whole.headers.get('x-dirouter-context-truncated')).toBeNull();
    expect(whole.headers.get('x-dirouter-model')).toBe('big-open');
  });

  it('nor a provider the request excludes', async () => {
    const res = await chat(
      TRUNCATE_KEY,
      {},
      { model: 'with-big-open', provider: { ignore: ['wide'] } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-dirouter-context-truncated')).toMatch(/^truncate; removed=\d+$/);
    expect(res.headers.get('x-dirouter-model')).toBe('small-claude');
  });
});
