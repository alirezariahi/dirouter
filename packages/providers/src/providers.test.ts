import type {
  CanonicalRequest,
  CanonicalStreamEvent,
  ModelConfig,
  ProviderConfig,
  ProviderType,
} from '@dirouter/contracts';
import { buildServer } from '@dirouter/mock-provider/server';
import { SseParser } from '@dirouter/translator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CONTEXT_MANAGEMENT_BETA,
  PRESETS,
  adapterFor,
  classifyHttpError,
  classifyNetworkError,
  presetFor,
  retryAfterFrom,
} from './index.js';

const mock = buildServer();
let base = '';
beforeAll(async () => {
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const addr = mock.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(() => mock.close());

const provider = (type: ProviderType, over: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'p',
  organizationId: 'o',
  slug: 's',
  type,
  name: 'n',
  baseUrl: `${base}/v1`,
  enabled: true,
  options: {},
  credentials: [],
  ...over,
});
const model: ModelConfig = {
  id: 'm',
  organizationId: 'o',
  slug: 'x/mock',
  providerId: 'p',
  upstreamModel: 'mock-small',
  enabled: true,
  pricing: { inputPerMTok: '1', outputPerMTok: '2' },
  capabilities: {
    streaming: true,
    tools: true,
    vision: false,
    reasoning: false,
    jsonMode: false,
    embeddings: false,
  },
};
const request = (over: Partial<CanonicalRequest> = {}): CanonicalRequest => ({
  inboundApi: 'openai.chat',
  model: 'x',
  system: [{ type: 'text', text: 'sys' }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'سلام' }] }],
  stream: false,
  maxOutputTokens: 100,
  ...over,
});

async function call(p: ProviderConfig, req: CanonicalRequest, apiKey = 'k') {
  const adapter = adapterFor(p.type);
  const up = adapter.buildRequest({ provider: p, model, apiKey, request: req });
  const res = await fetch(up.url, {
    method: up.method,
    headers: up.headers,
    ...(up.body ? { body: up.body } : {}),
  });
  return { adapter, up, res };
}

async function streamEvents(p: ProviderConfig, req: CanonicalRequest) {
  const { adapter, res } = await call(p, { ...req, stream: true });
  const decoder = adapter.createStreamDecoder();
  const parser = new SseParser();
  const out: CanonicalStreamEvent[] = [];
  for (const e of [...parser.feed(await res.text()), ...parser.flush()])
    out.push(...decoder.push(e));
  return out;
}

describe('contract: every OpenAI-compatible preset against the mock', () => {
  it.each(Object.keys(PRESETS))('%s', async (name) => {
    const p = provider('openai-compatible', { options: { preset: name } });
    const { adapter, up, res } = await call(p, request());
    expect(up.url).toBe(`${base}/v1/chat/completions`);
    const body = JSON.parse(up.body ?? '{}') as Record<string, unknown>;
    expect(body[PRESETS[name]!.maxTokensField]).toBe(100);
    expect(res.status).toBe(200);
    const parsed = adapter.parseResponse(await res.json());
    expect(parsed.finishReason).toBe('stop');
    expect(parsed.usage?.inputTokens).toBeGreaterThan(0);

    const events = await streamEvents(p, request());
    const text = events.flatMap((e) => (e.type === 'text_delta' ? [e.text] : [])).join('');
    expect(text).toContain('mock');
    expect(events.some((e) => e.type === 'finish')).toBe(true);
    if (PRESETS[name]!.supportsStreamOptions)
      expect(events.some((e) => e.type === 'usage')).toBe(true);
  });

  it('a brand-new compatible provider works with config only', async () => {
    const p = provider('openai-compatible', {
      options: { maxTokensField: 'max_completion_tokens', headers: { 'x-extra': '1' } },
    });
    const { up, res } = await call(p, request());
    expect(up.headers['x-extra']).toBe('1');
    expect(JSON.parse(up.body ?? '{}')).toHaveProperty('max_completion_tokens', 100);
    expect(res.status).toBe(200);
  });

  it('drops stream_options for providers that reject it', async () => {
    const { up } = await call(
      provider('openai-compatible', { options: { preset: 'mistral' } }),
      request({ stream: true }),
    );
    expect(JSON.parse(up.body ?? '{}')).not.toHaveProperty('stream_options');
  });

  it('streams tool calls', async () => {
    const p = provider('openai');
    const adapter = adapterFor('openai');
    const up = adapter.buildRequest({
      provider: p,
      model,
      apiKey: 'k',
      request: request({ stream: true }),
    });
    const res = await fetch(up.url, {
      method: 'POST',
      headers: { ...up.headers, 'x-mock': 'tool=get_weather' },
      body: up.body ?? '',
    });
    const parser = new SseParser();
    const decoder = adapter.createStreamDecoder();
    const events = [...parser.feed(await res.text()), ...parser.flush()].flatMap((e) =>
      decoder.push(e),
    );
    const args = events
      .flatMap((e) => (e.type === 'tool_call_delta' ? [e.argumentsDelta] : []))
      .join('');
    expect(JSON.parse(args)).toEqual({ city: 'Tehran' });
  });
});

describe('contract: Azure OpenAI', () => {
  it('uses the deployment path, api-version and api-key header', async () => {
    const p = provider('azure-openai', { baseUrl: base, options: { apiVersion: '2025-01-01' } });
    const { up, res, adapter } = await call(p, request());
    expect(up.url).toBe(
      `${base}/openai/deployments/mock-small/chat/completions?api-version=2025-01-01`,
    );
    expect(up.headers['api-key']).toBe('k');
    expect(JSON.parse(up.body ?? '{}')).not.toHaveProperty('model');
    expect(adapter.parseResponse(await res.json()).model).toBe('mock-small');
  });
});

describe('contract: Anthropic', () => {
  const anthropic = () =>
    provider('anthropic', {
      baseUrl: base,
      options: { allowedBetas: ['prompt-caching-2024-07-31'], betas: ['fixed-beta'] },
    });

  it('sends version, key and only allowed betas', () => {
    const up = adapterFor('anthropic').buildRequest({
      provider: anthropic(),
      model,
      apiKey: 'sk-ant',
      request: request({ inboundApi: 'anthropic.messages' }),
      clientHeaders: { 'anthropic-beta': 'prompt-caching-2024-07-31, evil-beta' },
    });
    expect(up.url).toBe(`${base}/v1/messages`);
    expect(up.headers).toMatchObject({
      'x-api-key': 'sk-ant',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'fixed-beta,prompt-caching-2024-07-31',
    });
  });

  it('a body with context_management always carries its beta, whatever allowedBetas says', () => {
    const editing = {
      edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }],
    };
    const build = (req: Partial<CanonicalRequest>, beta?: string) =>
      adapterFor('anthropic').buildRequest({
        // No allowedBetas at all: an operator who never listed context management.
        provider: provider('anthropic', { baseUrl: base }),
        model,
        apiKey: 'k',
        request: request({ inboundApi: 'anthropic.messages', ...req }),
        ...(beta ? { clientHeaders: { 'anthropic-beta': beta } } : {}),
      }).headers['anthropic-beta'];
    // Claude Code: its own context_management and flag; another unlisted flag is still dropped.
    expect(
      build(
        { passthrough: { context_management: editing } },
        'interleaved-thinking-2025-05-14,context-management-2025-06-27',
      ),
    ).toBe('context-management-2025-06-27');
    // The field without the flag (or the gateway's own edit as an upstream default): the
    // documented flag is added.
    expect(build({ passthrough: { context_management: editing } })).toBe(CONTEXT_MANAGEMENT_BETA);
    expect(
      build({ upstreamFields: { defaults: { context_management: editing } } }, 'other-beta'),
    ).toBe(CONTEXT_MANAGEMENT_BETA);
    // No context_management: the flag is not forwarded on its own.
    expect(build({}, 'context-management-2025-06-27')).toBeUndefined();
  });

  it('does not forward betas from OpenAI clients', () => {
    const up = adapterFor('anthropic').buildRequest({
      provider: provider('anthropic'),
      model,
      apiKey: 'k',
      request: request(),
      clientHeaders: { 'anthropic-beta': 'x' },
    });
    expect(up.headers).not.toHaveProperty('anthropic-beta');
  });

  it('round-trips non-stream and stream through the mock', async () => {
    const { adapter, res } = await call(anthropic(), request());
    expect(adapter.parseResponse(await res.json())).toMatchObject({ finishReason: 'stop' });
    const events = await streamEvents(anthropic(), request());
    expect(events.find((e) => e.type === 'usage')).toBeDefined();
    expect(events.find((e) => e.type === 'finish')).toMatchObject({ finishReason: 'stop' });
  });

  it('records cache tokens in usage', () => {
    const parsed = adapterFor('anthropic').parseResponse({
      id: 'msg',
      type: 'message',
      role: 'assistant',
      model: 'c',
      content: [],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      },
    });
    expect(parsed.usage).toMatchObject({
      inputTokens: 130,
      cacheReadTokens: 100,
      cacheWriteTokens: 20,
    });
  });
});

describe('error classification against the mock', () => {
  const cases: [string, string, boolean, boolean][] = [
    ['rate_limit,retry_after=2', 'rate_limit', true, true],
    ['overloaded', 'overloaded', true, true],
    ['status=500', 'server', true, true],
    ['status=503', 'server', true, true],
    ['auth', 'auth', false, true],
    ['status=404', 'not_found', false, true],
    ['context_length', 'context_length', false, true],
    ['status=400', 'bad_request', false, false],
  ];
  it.each(cases)('%s → %s', async (directives, cls, retryable, fallback) => {
    for (const type of ['openai', 'anthropic'] as const) {
      const p = provider(type, { baseUrl: type === 'openai' ? `${base}/v1` : base });
      const { adapter, res } = await call(p, request(), `mock:${directives}`);
      const result = adapter.classifyError({
        status: res.status,
        headers: res.headers,
        body: await res.text(),
      });
      expect(result).toMatchObject({ class: cls, retryable, fallbackAllowed: fallback });
      if (cls === 'rate_limit') expect(result.retryAfterMs).toBe(2000);
      if (cls === 'auth') expect(result.credentialAction).toBe('disable');
    }
  });

  it('bad_request and content policy never fall back', () => {
    const h = new Headers();
    expect(
      classifyHttpError({
        status: 400,
        headers: h,
        body: '{"error":{"message":"invalid temperature"}}',
      }),
    ).toMatchObject({ class: 'bad_request', fallbackAllowed: false });
    expect(
      classifyHttpError({
        status: 400,
        headers: h,
        body: '{"error":{"code":"content_policy_violation","message":"x"}}',
      }),
    ).toMatchObject({ class: 'content_filter', fallbackAllowed: false });
  });

  it('insufficient_quota disables the credential', () => {
    expect(
      classifyHttpError({
        status: 429,
        headers: new Headers(),
        body: '{"error":{"type":"insufficient_quota","message":"quota"}}',
      }).credentialAction,
    ).toBe('disable');
  });

  it('parses Retry-After variants', () => {
    expect(retryAfterFrom(new Headers({ 'retry-after-ms': '1500' }))).toBe(1500);
    expect(retryAfterFrom(new Headers({ 'x-ratelimit-reset-requests': '1m30s' }))).toBe(90_000);
    expect(
      retryAfterFrom(new Headers({ 'retry-after': new Date(Date.now() + 5000).toUTCString() })),
    ).toBeGreaterThan(3000);
    expect(retryAfterFrom(new Headers())).toBeUndefined();
  });

  it('classifies network failures', () => {
    expect(classifyNetworkError(new Error('x'), true).class).toBe('timeout');
    expect(
      classifyNetworkError(
        Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'ECONNREFUSED', message: 'refused' },
        }),
        false,
      ),
    ).toMatchObject({ class: 'connection', retryable: true });
  });

  it('presetFor applies overrides on a named preset', () => {
    expect(
      presetFor(
        provider('openai-compatible', {
          options: { preset: 'groq', supportsStreamOptions: false },
        }),
      ),
    ).toMatchObject({ name: 'Groq', supportsStreamOptions: false });
  });

  it('parses model lists', async () => {
    const adapter = adapterFor('openai');
    const up = adapter.listModelsRequest(provider('openai'), 'k');
    const res = await fetch(up.url, { headers: up.headers });
    expect(adapter.parseModelList(await res.json())).toEqual([
      'mock-small',
      'mock-large',
      'mock-vision',
    ]);
  });
});

describe('Gemini adapter (card 4.8)', () => {
  const gemini = (over: Partial<ProviderConfig> = {}) =>
    provider('gemini', { baseUrl: base, ...over });
  const gModel: ModelConfig = { ...model, upstreamModel: 'models/gemini-2.5-flash' };
  const run = async (p: ProviderConfig, req: CanonicalRequest, apiKey = 'k') => {
    const adapter = adapterFor('gemini');
    const up = adapter.buildRequest({ provider: p, model: gModel, apiKey, request: req });
    const res = await fetch(up.url, {
      method: up.method,
      headers: up.headers,
      body: up.body ?? null,
    });
    return { adapter, up, res };
  };

  it('builds generateContent with the API key header and no models/ duplication', async () => {
    const { up, res, adapter } = await run(gemini(), request());
    expect(up.url).toBe(`${base}/v1beta/models/gemini-2.5-flash:generateContent`);
    expect(up.headers['x-goog-api-key']).toBe('k');
    expect(up.headers.authorization).toBeUndefined();
    const parsed = adapter.parseResponse(await res.json(), 'gemini-2.5-flash');
    expect(parsed.content).toEqual([
      { type: 'text', text: 'Hello from the DiRouter mock provider.' },
    ]);
    expect(parsed.finishReason).toBe('stop');
    expect(parsed.usage?.inputTokens).toBeGreaterThan(0);
  });

  it('streams over SSE with CRLF framing', async () => {
    const { up, res, adapter } = await run(gemini(), request({ stream: true }));
    expect(up.url.endsWith(':streamGenerateContent?alt=sse')).toBe(true);
    const decoder = adapter.createStreamDecoder('gemini-2.5-flash');
    const parser = new SseParser();
    const out: CanonicalStreamEvent[] = [];
    for (const e of [...parser.feed(await res.text()), ...parser.flush()])
      out.push(...decoder.push(e));
    const text = out.map((e) => (e.type === 'text_delta' ? e.text : '')).join('');
    expect(text).toBe('Hello from the DiRouter mock provider.');
    expect(out.filter((e) => e.type === 'usage')).toHaveLength(1);
    expect(out.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' });
  });

  it('function calls, streamed and not', async () => {
    const plain = await run(gemini(), request(), 'mock:tool');
    const res = adapterFor('gemini').parseResponse(await plain.res.json());
    expect(res.finishReason).toBe('tool_calls');
    expect(res.content[0]).toMatchObject({ type: 'tool_call', name: 'get_weather' });
    const streamed = await run(gemini(), request({ stream: true }), 'mock:tool');
    const decoder = adapterFor('gemini').createStreamDecoder();
    const parser = new SseParser();
    const events = [...parser.feed(await streamed.res.text()), ...parser.flush()].flatMap((e) =>
      decoder.push(e),
    );
    expect(events.find((e) => e.type === 'tool_call_delta')).toMatchObject({
      argumentsDelta: '{"city":"Tehran"}',
    });
    expect(events.at(-1)).toMatchObject({ finishReason: 'tool_calls' });
  });

  it('classifies Google error bodies', async () => {
    const classify = async (key: string) => {
      const { res, adapter } = await run(gemini(), request(), key);
      return adapter.classifyError({
        status: res.status,
        headers: res.headers,
        body: await res.text(),
      });
    };
    expect(await classify('mock:rate_limit')).toMatchObject({
      class: 'rate_limit',
      upstreamType: 'RESOURCE_EXHAUSTED',
    });
    expect((await classify('mock:status=503')).class).toBe('server');
    expect((await classify('mock:auth')).class).toBe('auth');
    expect((await classify('mock:context_length')).class).toBe('context_length');

    const adapter = adapterFor('gemini');
    const body = (status: string, message: string, extra: object = {}) =>
      JSON.stringify({ error: { code: 400, message, status, ...extra } });
    expect(
      adapter.classifyError({
        status: 400,
        headers: new Headers(),
        body: body('INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', {
          details: [{ reason: 'API_KEY_INVALID' }],
        }),
      }).class,
    ).toBe('auth');
    expect(
      adapter.classifyError({
        status: 429,
        headers: new Headers(),
        body: JSON.stringify({
          error: {
            code: 429,
            message: 'quota',
            status: 'RESOURCE_EXHAUSTED',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '17s' }],
          },
        }),
      }).retryAfterMs,
    ).toBe(17_000);
    expect(
      adapter.classifyError({
        status: 400,
        headers: new Headers(),
        body: body('INVALID_ARGUMENT', 'bad'),
      }).class,
    ).toBe('bad_request');
  });

  it('lists only models that support generateContent', async () => {
    const adapter = adapterFor('gemini');
    const up = adapter.listModelsRequest(gemini(), 'k');
    expect(up.url).toBe(`${base}/v1beta/models?pageSize=1000`);
    const res = await fetch(up.url, { headers: up.headers });
    expect(adapter.parseModelList(await res.json())).toEqual([
      'gemini-mock-flash',
      'gemini-mock-pro',
    ]);
  });

  it('honours apiVersion and safety options', () => {
    const up = adapterFor('gemini').buildRequest({
      provider: gemini({ options: { apiVersion: 'v1', safetyThreshold: 'BLOCK_ONLY_HIGH' } }),
      model: gModel,
      apiKey: 'k',
      request: request(),
    });
    expect(up.url).toContain('/v1/models/');
    const body = JSON.parse(up.body ?? '{}') as { safetySettings: { threshold: string }[] };
    expect(body.safetySettings[0]?.threshold).toBe('BLOCK_ONLY_HIGH');
  });
});

describe('card 31.7: server tools from another API on Anthropic', () => {
  it('adds the beta flags code execution and web fetch need', () => {
    const up = adapterFor('anthropic').buildRequest({
      provider: {
        id: 'p',
        organizationId: 'o',
        slug: 'p',
        type: 'anthropic',
        name: 'p',
        baseUrl: 'https://api.anthropic.com',
        enabled: true,
        options: {},
        credentials: [],
      },
      model: {
        id: 'm',
        organizationId: 'o',
        slug: 'm',
        providerId: 'p',
        upstreamModel: 'claude-sonnet-4-5',
        enabled: true,
        pricing: { inputPerMTok: '1', outputPerMTok: '1' },
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          reasoning: false,
          jsonMode: false,
          embeddings: false,
        },
      },
      apiKey: 'k',
      request: {
        inboundApi: 'openai.responses',
        model: 'm',
        system: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        serverTools: [{ type: 'code_execution' }, { type: 'web_fetch' }, { type: 'web_search' }],
        stream: false,
      },
    });
    expect(up.headers['anthropic-beta']).toBe('code-execution-2025-08-25,web-fetch-2025-09-10');
    expect(
      (JSON.parse(up.body ?? '{}') as { tools: { type: string }[] }).tools.map((t) => t.type),
    ).toEqual(['code_execution_20250825', 'web_fetch_20250910', 'web_search_20250305']);
  });
});
