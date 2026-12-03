/**
 * The cost of a request in its answer, the request id header and the lookup endpoint (card 36.5).
 * Every cost the client is told is compared with the usage event of the same request: that event
 * is what the worker writes to the request log and debits from the wallet.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ConfigSnapshotInput, UsageEvent } from '@dirouter/contracts';
import { hashApiKey, parseUsd } from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  billRequest,
  RecentRequests,
  RequestLogClient,
  wantsCost,
  withStreamCost,
  withUsageCost,
} from './request-cost.js';
import { KEYS, PEPPER, policyGateway, type PolicyGateway } from './testing/policy-kit.js';

type Model = ConfigSnapshotInput['models'][number];
const model = (slug: string, fields: Partial<Model> = {}): Model => ({
  id: `org-${slug}`,
  organizationId: 'org',
  slug,
  providerId: 'p',
  upstreamModel: 'mock-small',
  enabled: true,
  pricing: { inputPerMTok: '3', outputPerMTok: '15' },
  capabilities: { embeddings: true },
  ...fields,
});
const key = (raw: string, id: string, projectId: string, organizationId = 'org') => ({
  id,
  hash: hashApiKey(raw, PEPPER),
  prefix: id,
  organizationId,
  teamId: null,
  projectId,
  enabled: true,
  expiresAt: null,
  // A customer group at 20% off: the cost told to the client is what this customer pays.
  ...(organizationId === 'org' ? { priceMultiplier: '0.8' } : {}),
});

interface SseEvent {
  event?: string;
  data: Record<string, unknown>;
}
function sse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .map((block) => {
      const data = /^data: (\{.*\})$/m.exec(block)?.[1];
      const event = /^event: (.+)$/m.exec(block)?.[1];
      return data
        ? { ...(event ? { event } : {}), data: JSON.parse(data) as Record<string, unknown> }
        : undefined;
    })
    .filter((e): e is SseEvent => e !== undefined);
}

describe('request cost in the answer and by lookup', () => {
  let g: PolicyGateway;

  beforeAll(async () => {
    g = await policyGateway({
      models: [
        model('sold', { sale: { multiplier: '1.5', cacheMultiplier: '0' } }),
        model('embed', {
          upstreamModel: 'mock-embed',
          pricing: { inputPerMTok: '1', outputPerMTok: '0' },
          sale: { multiplier: '2', cacheMultiplier: '0' },
        }),
        { ...model('sold', { providerId: 'p2' }), id: 'org-2-sold', organizationId: 'org-2' },
      ],
      virtualKeys: [
        key(KEYS.teamA, 'vk-a', 'prj-a'),
        key(KEYS.teamB, 'vk-b', 'prj-b'),
        key(KEYS.other, 'vk-other', 'prj-a', 'org-2'),
      ],
    });
  });

  afterAll(async () => {
    await g.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${g.base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYS.teamA}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  /** The usage event of a request, by the id of its answer. */
  const eventOf = async (requestId: string | null): Promise<UsageEvent> => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const event = g.usage.find((e) => e.requestId === requestId);
      if (event) return event;
      if (Date.now() > deadline) throw new Error(`no usage event for ${String(requestId)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const chat = { model: 'sold', messages: [{ role: 'user', content: 'what does this cost?' }] };
  type Usage = { cost?: number; cost_usd?: string } & Record<string, unknown>;

  it('answers carry no cost unless the client asks for it', async () => {
    const res = await post('/v1/chat/completions', chat);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { usage: Usage };
    expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    expect('cost' in body.usage).toBe(false);
    expect(res.headers.get('x-dirouter-cost')).toBeNull();
  });

  it('every answer has the request id header, and a client id is kept', async () => {
    const res = await post('/v1/chat/completions', chat);
    expect(res.headers.get('x-request-id')).toMatch(/^req_/);
    // Without a client id both headers are the gateway's id.
    expect(res.headers.get('x-dirouter-request-id')).toBe(res.headers.get('x-request-id'));
    await res.text();
    const own = await post('/v1/chat/completions', chat, { 'x-request-id': 'my-trace.42' });
    // The client's id comes back as it was sent; the request's own id is still the gateway's.
    expect(own.headers.get('x-request-id')).toBe('my-trace.42');
    const served = own.headers.get('x-dirouter-request-id');
    expect(served).toMatch(/^req_/);
    await own.text();
    expect(await eventOf(served)).toMatchObject({
      requestId: served,
      idempotencyKey: served,
      clientRequestId: 'my-trace.42',
    });
    // Only the gateway itself can name the id of a request (an in-process inner request).
    for (const forged of ['req_forged', `${'A'.repeat(32)}.req_forged`]) {
      const inner = await post('/v1/chat/completions', chat, {
        'x-dirouter-inner-request-id': forged,
      });
      expect(inner.headers.get('x-dirouter-request-id')).toMatch(/^req_[0-9A-Z]{26}$/);
      await inner.text();
    }
    // A value the gateway does not accept as an id is not echoed and not kept.
    const odd = await post('/v1/chat/completions', chat, { 'x-request-id': 'no spaces/allowed' });
    expect(odd.headers.get('x-request-id')).toMatch(/^req_/);
    await odd.text();
    expect((await eventOf(odd.headers.get('x-request-id'))).clientRequestId).toBeUndefined();
    const refused = await post('/v1/chat/completions', { model: 'missing', messages: [] });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.headers.get('x-request-id')).toMatch(/^req_/);
    await refused.text();
  });

  it('a repeated client request id is a new request every time, billed every time', async () => {
    const sent = 'same-id.every-time';
    const paths: [string, unknown, Record<string, string>][] = [
      ['/v1/chat/completions', chat, {}],
      ['/v1/chat/completions', chat, {}],
      ['/v1/chat/completions', { ...chat, stream: true }, {}],
      ['/v1/embeddings', { model: 'embed', input: 'again' }, {}],
    ];
    const served: string[] = [];
    for (const [path, body, headers] of paths) {
      const res = await post(path, body, { ...headers, 'x-request-id': sent });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-request-id')).toBe(sent);
      served.push(res.headers.get('x-dirouter-request-id') ?? '');
      await res.text();
    }
    // Four requests, four ids of the gateway's own: none of them is the client's value.
    expect(new Set(served).size).toBe(4);
    for (const id of served) expect(id).toMatch(/^req_/);
    const events = await Promise.all(served.map((id) => eventOf(id)));
    // The billing key of every event is unique, so the worker charges each of them: an event
    // whose idempotency key it has seen is dropped as a duplicate.
    expect(new Set(events.map((e) => e.idempotencyKey)).size).toBe(4);
    for (const event of events) {
      expect(event.idempotencyKey).toBe(event.requestId);
      expect(event.clientRequestId).toBe(sent);
      expect(event.status).toBe('success');
      expect(parseUsd(event.chargeUsd ?? '0')).toBeGreaterThan(0n);
    }
    // No usage event is keyed by what the client sent.
    expect(g.usage.some((e) => e.requestId === sent || e.idempotencyKey === sent)).toBe(false);

    // The lookup still works with the client's id (the latest request sent with it), within the
    // caller's project and organization only; and with the gateway's id for each request.
    const get = (id: string, raw: string = KEYS.teamA) =>
      fetch(`${g.base}/v1/requests/${id}`, { headers: { authorization: `Bearer ${raw}` } });
    const latest = await get(sent);
    expect(latest.status).toBe(200);
    expect(await latest.json()).toMatchObject({ id: served[3], api: 'openai.embeddings' });
    const first = await get(served[0] ?? '');
    expect(await first.json()).toMatchObject({ id: served[0], api: 'openai.chat' });
    expect((await get(sent, KEYS.teamB)).status).toBe(404);
    expect((await get(sent, KEYS.other)).status).toBe(404);
  });

  it('the cost in a chat completion is the charge of the same request in its usage event', async () => {
    for (const ask of [
      () => post('/v1/chat/completions', chat, { 'x-dirouter-cost': 'true' }),
      // The OpenRouter convention.
      () => post('/v1/chat/completions', { ...chat, usage: { include: true } }),
    ]) {
      const res = await ask();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { usage: Usage };
      const event = await eventOf(res.headers.get('x-request-id'));
      expect(body.usage.cost_usd).toBe(event.chargeUsd);
      expect(body.usage.cost).toBe(Number(event.chargeUsd));
      // The sale price for this customer (cost × 1.5 × 0.8), not the platform's purchase cost.
      expect(parseUsd(event.chargeUsd ?? '0') * 10n).toBe(parseUsd(event.costUsd) * 12n);
      expect(body.usage.prompt_tokens).toBe(event.usage.inputTokens);
      expect(body.usage.completion_tokens).toBe(event.usage.outputTokens);
    }
    // The body opt-in is for the gateway; the provider never receives it.
    const stats = (await (await fetch(`${g.mockRoot}/__mock/stats`)).json()) as {
      last: Record<string, unknown>[];
    };
    expect(stats.last.length).toBeGreaterThan(0);
    expect(stats.last.some((sent) => 'usage' in sent)).toBe(false);
  });

  it('a stream carries the cost in its last usage chunk, equal to the usage event', async () => {
    const res = await post(
      '/v1/chat/completions',
      { ...chat, stream: true },
      { 'x-dirouter-cost': '1' },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    const events = sse(text);
    const last = events.at(-1)?.data as { choices: unknown[]; usage: Usage };
    const event = await eventOf(res.headers.get('x-request-id'));
    expect(last.choices).toEqual([]);
    expect(last.usage.cost_usd).toBe(event.chargeUsd);
    expect(last.usage.completion_tokens).toBe(event.usage.outputTokens);
    expect(parseUsd(event.chargeUsd ?? '0')).toBeGreaterThan(0n);
    // Only the last chunk has it.
    expect(
      events.filter((e) => (e.data.usage as Usage | null)?.cost_usd !== undefined),
    ).toHaveLength(1);
  });

  it('Messages answers and streams carry the cost of their usage event', async () => {
    const body = {
      model: 'sold',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'what does this cost?' }],
    };
    const json = await post('/v1/messages', body, { 'x-dirouter-cost': 'true' });
    expect(json.status).toBe(200);
    const answer = (await json.json()) as { usage: Usage };
    expect(answer.usage.cost_usd).toBe((await eventOf(json.headers.get('x-request-id'))).chargeUsd);
    expect(answer.usage.input_tokens).toBeGreaterThan(0);

    const stream = await post(
      '/v1/messages',
      { ...body, stream: true },
      { 'x-dirouter-cost': 'true' },
    );
    const delta = sse(await stream.text()).findLast((e) => e.data.type === 'message_delta');
    expect((delta?.data.usage as Usage).cost_usd).toBe(
      (await eventOf(stream.headers.get('x-request-id'))).chargeUsd,
    );
  });

  it('Responses answers and streams carry the cost of their usage event', async () => {
    const body = { model: 'sold', input: 'what does this cost?', usage: { include: true } };
    const json = await post('/v1/responses', body);
    expect(json.status).toBe(200);
    const answer = (await json.json()) as { usage: Usage };
    expect(answer.usage.cost_usd).toBe((await eventOf(json.headers.get('x-request-id'))).chargeUsd);

    const stream = await post('/v1/responses', { ...body, stream: true });
    const completed = sse(await stream.text()).findLast(
      (e) => e.data.type === 'response.completed',
    );
    expect((completed?.data.response as { usage: Usage }).usage.cost_usd).toBe(
      (await eventOf(stream.headers.get('x-request-id'))).chargeUsd,
    );
  });

  it('embeddings answer with the cost in a header', async () => {
    const res = await post(
      '/v1/embeddings',
      { model: 'embed', input: 'price me' },
      { 'x-dirouter-cost': 'true' },
    );
    expect(res.status).toBe(200);
    await res.text();
    const event = await eventOf(res.headers.get('x-request-id'));
    expect(res.headers.get('x-dirouter-cost')).toBe(event.chargeUsd);
    expect(parseUsd(event.chargeUsd ?? '0')).toBeGreaterThan(0n);
  });

  it('the lookup endpoint returns cost, provider and tokens of one request', async () => {
    const res = await post('/v1/chat/completions', chat, { 'x-dirouter-cost': 'true' });
    const answered = (await res.json()) as { usage: Usage };
    const id = res.headers.get('x-request-id') ?? '';
    const event = await eventOf(id);
    const get = (path: string, raw: string = KEYS.teamA) =>
      fetch(`${g.base}${path}`, { headers: { authorization: `Bearer ${raw}` } });

    const found = await get(`/v1/requests/${id}`);
    expect(found.status).toBe(200);
    const details = (await found.json()) as Record<string, unknown>;
    expect(details).toMatchObject({
      id,
      object: 'request',
      status: 'success',
      http_status: 200,
      api: 'openai.chat',
      model: 'sold',
      resolved_model: 'sold',
      provider: 'p',
      stream: false,
      usage: {
        input_tokens: event.usage.inputTokens,
        output_tokens: event.usage.outputTokens,
        total_tokens: event.usage.inputTokens + event.usage.outputTokens,
        estimated: false,
      },
      cost_usd: event.chargeUsd,
      cache_hit: false,
      source: 'gateway',
    });
    // The answer, the lookup and the usage event agree to the last digit.
    expect(details.cost_usd).toBe(answered.usage.cost_usd);
    // The purchase cost of the platform is not shown to the caller.
    expect(JSON.stringify(details)).not.toContain(event.costUsd);

    // The OpenRouter-style address is the same lookup.
    expect(await (await get(`/v1/generation?id=${id}`)).json()).toEqual(details);

    // The id alone opens nothing: another project, another organization, no key, a wrong id.
    expect((await get(`/v1/requests/${id}`, KEYS.teamB)).status).toBe(404);
    expect((await get(`/v1/requests/${id}`, KEYS.other)).status).toBe(404);
    expect((await get(`/v1/requests/${id}`, 'dr-not-a-key')).status).toBe(401);
    expect((await get('/v1/requests/req_unknown')).status).toBe(404);
    expect((await get('/v1/generation')).status).toBe(400);
  });
});

describe('cost helpers', () => {
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
  const sold = {
    pricing: {
      inputPerMTok: '2',
      outputPerMTok: '4',
      serviceTiers: { flex: { inputPerMTok: '1', outputPerMTok: '2' } },
    },
    sale: { multiplier: '1.5', cacheMultiplier: '0.5' },
  };

  it('bills cost and charge together: failures, cache hits, service tiers', () => {
    expect(billRequest(sold, usage, { ok: true })).toEqual({
      costUsd: '2.00000000',
      chargeUsd: '3.00000000',
    });
    expect(billRequest(sold, usage, { ok: true, priceMultiplier: '0.5' }).chargeUsd).toBe(
      '1.50000000',
    );
    expect(billRequest(sold, usage, { ok: true, cacheHit: true })).toEqual({
      costUsd: '0',
      chargeUsd: '1.50000000',
    });
    expect(billRequest(sold, usage, { ok: true, serviceTier: 'flex' })).toEqual({
      costUsd: '1.00000000',
      chargeUsd: '1.50000000',
    });
    expect(billRequest(sold, usage, { ok: false })).toEqual({
      costUsd: '0',
      chargeUsd: '0.00000000',
    });
    expect(billRequest(undefined, usage, { ok: true }).chargeUsd).toBe('0.00000000');
  });

  it('reads the opt-in from the header or the body', () => {
    expect(wantsCost({ headers: { 'x-dirouter-cost': 'true' } })).toBe(true);
    expect(wantsCost({ headers: { 'x-dirouter-cost': '1' } })).toBe(true);
    expect(wantsCost({ headers: { 'x-dirouter-cost': 'false' } })).toBe(false);
    expect(wantsCost({ headers: {}, body: null })).toBe(false);
    expect(wantsCost({ headers: {}, body: 'text' })).toBe(false);
    // The body opt-in is the gateway's: it is taken out so the provider never sees it, and the
    // answer is remembered for the rest of the request.
    const req = { headers: {}, body: { model: 'm', usage: { include: true } } };
    expect(wantsCost(req)).toBe(true);
    expect(req.body).toEqual({ model: 'm' });
    expect(wantsCost(req)).toBe(true);
    const off = { headers: {}, body: { model: 'm', usage: { include: false } } };
    expect(wantsCost(off)).toBe(false);
    expect(off.body).toEqual({ model: 'm' });
  });

  it('adds the cost to a JSON usage object, and leaves the Gemini format alone', () => {
    expect(withUsageCost('openai.chat', { usage: { prompt_tokens: 1 } }, '0.00000300')).toEqual({
      usage: { prompt_tokens: 1, cost: 0.000003, cost_usd: '0.00000300' },
    });
    expect(withUsageCost('openai.chat', { id: 'x' }, '1.00000000')).toEqual({
      id: 'x',
      usage: { cost: 1, cost_usd: '1.00000000' },
    });
    const gemini = { usageMetadata: { promptTokenCount: 1 } };
    expect(withUsageCost('gemini.generate', gemini, '1.00000000')).toBe(gemini);
  });

  it('adds the cost to the last usage of a stream ending only', () => {
    const tail =
      'data: {"choices":[],"usage":{"prompt_tokens":1}}\n\ndata: {"choices":[],"usage":{"prompt_tokens":2}}\n\ndata: [DONE]\n\n';
    const out = withStreamCost(tail, '0.50000000');
    expect(out).toBe(
      'data: {"choices":[],"usage":{"prompt_tokens":1}}\n\ndata: {"choices":[],"usage":{"prompt_tokens":2,"cost":0.5,"cost_usd":"0.50000000"}}\n\ndata: [DONE]\n\n',
    );
    expect(withStreamCost('data: [DONE]\n\n', '1.00000000')).toBe('data: [DONE]\n\n');
    expect(withStreamCost('data: {not json}\n\n', '1.00000000')).toBe('data: {not json}\n\n');
  });

  it('keeps recent requests per organization, bounded in count and age', () => {
    let now = 0;
    const recent = new RecentRequests({ max: 2, ttlMs: 1_000, now: () => now });
    const event = (organizationId: string, requestId: string) =>
      ({ organizationId, requestId }) as UsageEvent;
    recent.remember(event('a', 'r1'));
    recent.remember(event('b', 'r1'));
    expect(recent.find('a', 'r1')?.organizationId).toBe('a');
    expect(recent.find('b', 'r1')?.organizationId).toBe('b');
    expect(recent.find('c', 'r1')).toBeUndefined();
    recent.remember(event('a', 'r2'));
    expect(recent.size).toBe(2);
    expect(recent.find('a', 'r1')).toBeUndefined();
    recent.remember({ ...event('a', 'r3'), shadow: { policyId: 's' } } as UsageEvent);
    expect(recent.find('a', 'r3')).toBeUndefined();
    now = 2_000;
    expect(recent.find('a', 'r2')).toBeUndefined();
  });

  it('finds a recent request by the id the client sent, in its own organization only', () => {
    const recent = new RecentRequests({ max: 10 });
    const event = (organizationId: string, requestId: string, clientRequestId?: string) =>
      ({ organizationId, requestId, clientRequestId }) as UsageEvent;
    recent.remember(event('a', 'req_1', 'mine'));
    recent.remember(event('a', 'req_2', 'mine'));
    recent.remember(event('b', 'req_3', 'mine'));
    // The latest request of the organization with that id.
    expect(recent.find('a', 'mine')?.requestId).toBe('req_2');
    expect(recent.find('b', 'mine')?.requestId).toBe('req_3');
    expect(recent.find('c', 'mine')).toBeUndefined();
    // The gateway's own id still finds each request; it wins over a client id of the same text.
    expect(recent.find('a', 'req_1')?.requestId).toBe('req_1');
    recent.remember(event('a', 'req_4', 'req_1'));
    expect(recent.find('a', 'req_1')?.requestId).toBe('req_1');
  });
});

describe('lookup through the request log', () => {
  it('a request this replica does not remember is read from the control plane, in the key scope', async () => {
    const stored = {
      id: 'req_old',
      object: 'request',
      cost_usd: '0.12345678',
      cost: 0.12345678,
      provider: 'p',
      source: 'log',
    };
    const seen: { url: string; authorization: string | undefined }[] = [];
    const control = createServer((req, res) => {
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
      const known = req.url?.startsWith('/internal/requests/req_old?');
      res.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(known ? stored : { code: 'not_found' }));
    });
    await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${String((control.address() as AddressInfo).port)}`;
    try {
      const client = new RequestLogClient({ baseUrl, internalToken: 'internal-token' });
      const scope = { organizationId: 'org', projectId: 'prj-a' };
      expect(await client.find(scope, 'req_old')).toEqual(stored);
      expect(await client.find(scope, 'req_new')).toBeUndefined();
      expect(seen[0]).toEqual({
        url: '/internal/requests/req_old?organizationId=org&projectId=prj-a',
        authorization: 'Bearer internal-token',
      });
    } finally {
      await new Promise((resolve) => control.close(resolve));
    }
  });
});
