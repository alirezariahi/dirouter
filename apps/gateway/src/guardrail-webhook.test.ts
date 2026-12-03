/**
 * Custom webhook guardrail (card 39.2), through the real gateway: a customer endpoint that checks
 * the signature and answers allow, block or a replacement, on requests, answers (plain and
 * streamed) and tool calls; timeout and error handling; and the SSRF guard, which refuses a
 * tenant's internal address when it is on (production).
 */
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { webhookVerdict } from './guardrail-webhook.js';
import {
  b64,
  type GuardrailGateway,
  guardrailGateway,
  PLATFORM,
  policy,
  TENANT,
} from './testing/guardrail-kit.js';

const SECRET = 'whsec_test_secret';
/** An API key a model leaks in its answer. */
const LEAKED = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWx0123456789';

interface Delivery {
  headers: IncomingMessage['headers'];
  body: {
    stage: string;
    segments: { text: string }[];
    text: string;
    organizationId?: string;
    tool?: string;
    toolCalls?: { name: string; arguments: string }[];
  };
  verified: boolean;
}

let hook: Server;
let hookUrl = '';
const deliveries: Delivery[] = [];

/** The customer's endpoint: verifies the signature, then decides by marker words. */
function startHook(): Promise<void> {
  hook = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const ts = String(req.headers['x-dirouter-timestamp']);
      const id = String(req.headers['x-dirouter-delivery']);
      const expected = `v1=${createHmac('sha256', SECRET).update(`${ts}.${id}.${raw}`).digest('hex')}`;
      const verified = req.headers['x-dirouter-signature'] === expected;
      const body = JSON.parse(raw) as Delivery['body'];
      deliveries.push({ headers: req.headers, body, verified });
      const send = (status: number, answer: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
      };
      if (!verified) {
        send(401, { error: 'bad signature' });
        return;
      }
      // A rule on the call itself: no payment over 10,000, whatever the arguments' text.
      const amounts = (body.toolCalls ?? []).map((c) => {
        try {
          return Number((JSON.parse(c.arguments) as { amount?: unknown }).amount ?? 0);
        } catch {
          return 0;
        }
      });
      if (amounts.some((a) => a > 10_000)) {
        send(200, { decision: 'block', message: 'Amount over the limit' });
        return;
      }
      const text = body.text;
      if (text.includes('[[slow]]')) {
        setTimeout(() => {
          send(200, { decision: 'allow' });
        }, 5_000).unref();
        return undefined;
      }
      if (text.includes('[[crash]]')) {
        send(500, { error: 'boom' });
        return;
      }
      if (text.includes('[[nonsense]]')) {
        send(200, { decision: 'maybe' });
        return;
      }
      if (/forbidden/i.test(text)) {
        send(200, { decision: 'block', message: 'Not on our watch' });
        return;
      }
      if (/darn|DiRouter mock/i.test(text)) {
        send(200, {
          decision: 'replace',
          segments: body.segments.map((s) =>
            /darn|DiRouter mock/i.test(s.text)
              ? s.text.replace(/darn/gi, '****').replace(/DiRouter mock/g, 'ACME')
              : null,
          ),
        });
        return;
      }
      send(200, { decision: 'allow' });
    });
  });
  return new Promise((resolve) => {
    hook.listen(0, '127.0.0.1', () => {
      const a = hook.address();
      hookUrl = `http://127.0.0.1:${String(typeof a === 'object' && a ? a.port : 0)}/check`;
      resolve();
    });
  });
}

let kit: GuardrailGateway;

beforeAll(async () => {
  await startHook();
  kit = await guardrailGateway({
    answers: {
      leaky: `text_b64=${b64(`Use the key ${LEAKED} to call it.`)}`,
      // The key is the last word: still held, not yet checked, when the stream ends.
      'leaky-end': `text_b64=${b64(`Use the key ${LEAKED}`)}`,
    },
  });
});

afterAll(async () => {
  await kit.close();
  await new Promise((r) => hook.close(r));
});

beforeEach(async () => {
  deliveries.length = 0;
  await kit.resetMock();
});

const webhook = (
  extra: Partial<Parameters<typeof policy>[0]> = {},
  config: Record<string, unknown> = {},
  kitFor: GuardrailGateway = kit,
) =>
  policy({
    id: 'w-hook',
    type: 'webhook',
    stage: 'request',
    config: { url: hookUrl, timeoutMs: 1_000, ...config },
    secret: kitFor.seal('w-hook', SECRET),
    ...extra,
  });
const ask = (content: string, k: GuardrailGateway = kit) =>
  k.chat('k', { messages: [{ role: 'user', content }] });

describe('webhook decisions (card 39.2)', () => {
  it('sends a signed delivery and lets an allowed request through', async () => {
    kit.setPolicies([webhook()]);
    expect((await ask('hello')).status).toBe(200);
    expect(deliveries).toHaveLength(1);
    const [d] = deliveries;
    expect(d?.verified).toBe(true);
    expect(d?.headers['user-agent']).toBe('DiRouter-Guardrail/1');
    expect(d?.body).toMatchObject({
      stage: 'request',
      organizationId: TENANT,
      segments: [{ text: 'hello' }],
      text: 'hello',
    });
  });

  it('can block a request, with its own message', async () => {
    kit.setPolicies([webhook()]);
    const res = await ask('this is forbidden');
    expect(res.status).toBe(400);
    expect(res.text).toContain('Not on our watch');
    expect(await kit.upstreamBodies()).toHaveLength(0);
  });

  it('can replace the text of a request before the provider sees it', async () => {
    kit.setPolicies([webhook()]);
    expect((await ask('well darn it')).status).toBe(200);
    const [sent] = (await kit.upstreamBodies()) as { messages: { content: string }[] }[];
    expect(sent?.messages[0]?.content).toBe('well **** it');
  });

  it('can replace the text of an answer, plain and streamed', async () => {
    kit.setPolicies([webhook({ stage: 'response' })]);
    const plain = await ask('hi');
    expect(plain.text).toContain('Hello from the ACME provider.');
    const streamed = await kit.chat('k', {
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(streamed.text).toContain('ACME');
    expect(streamed.text).not.toContain('DiRouter mock');
  });

  it('works on tool calls: the arguments of an MCP call are replaced before forwarding', async () => {
    kit.setPolicies([webhook({ stage: 'tool_call' })]);
    const res = await kit.mcp('k', 'demo__echo', { text: 'darn tool' });
    expect(res.result?.content?.[0]?.text).toBe('**** tool');
    expect(deliveries[0]?.body).toMatchObject({ stage: 'tool_call', tool: 'demo__echo' });
    const blocked = await kit.mcp('k', 'demo__echo', { text: 'forbidden tool' });
    expect(blocked.result?.isError).toBe(true);
  });

  it('a tool call reaches the webhook with its name and whole arguments, text or not', async () => {
    kit.setPolicies([webhook({ stage: 'tool_call' })]);
    const big = await kit.mcp('k', 'demo__echo', { amount: 1e6 });
    expect(big.result?.isError).toBe(true);
    expect(big.result?.content?.[0]?.text).toBe('Amount over the limit');
    expect(deliveries[0]?.body).toMatchObject({
      stage: 'tool_call',
      tool: 'demo__echo',
      toolCalls: [{ name: 'demo__echo', arguments: '{"amount":1000000}' }],
    });
    // Arguments with nothing in them at all still go to the webhook, which decides by tool.
    deliveries.length = 0;
    await kit.mcp('k', 'demo__echo', {});
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.body).toMatchObject({
      tool: 'demo__echo',
      toolCalls: [{ name: 'demo__echo', arguments: '{}' }],
    });
  });

  it('a slow webhook is cut at its timeout and settled by the fail mode', async () => {
    kit.setPolicies([webhook({}, { timeoutMs: 300 })]);
    const open = await ask('hi [[slow]]');
    expect(open.status).toBe(200);
    expect(open.ms).toBeLessThan(300 + 1_500);
    kit.setPolicies([webhook({}, { timeoutMs: 300, failMode: 'closed' })]);
    const closed = await ask('hi [[slow]]');
    expect(closed.status).toBe(400);
    expect(closed.text).toMatch(/webhook is unavailable/);
    expect(closed.ms).toBeLessThan(300 + 1_500);
  });

  it('a webhook without a signing secret is never called unsigned', async () => {
    kit.setPolicies([webhook({ secret: undefined }, { failMode: 'closed' })]);
    const res = await ask('hello');
    expect(res.status).toBe(400);
    expect(res.text).toMatch(/webhook is unavailable/);
    expect(deliveries).toHaveLength(0);
  });

  it('an error status, an unknown decision or a bad signature is a failure', async () => {
    kit.setPolicies([webhook({}, { failMode: 'closed' })]);
    expect((await ask('[[crash]]')).status).toBe(400);
    expect((await ask('[[nonsense]]')).status).toBe(400);
    kit.setPolicies([
      webhook({ secret: kit.seal('w-hook', 'wrong-secret') }, { failMode: 'closed' }),
    ]);
    expect((await ask('hello')).status).toBe(400);
    expect(deliveries.at(-1)?.verified).toBe(false);
  });
});

describe('what a webhook sees has been through the local policies first', () => {
  const redactKeys = policy({ id: 'l-secret', type: 'secret', stage: 'all', action: 'redact' });
  const leak = (extra: Record<string, unknown> = {}) =>
    kit.chat('k', { model: 'leaky', messages: [{ role: 'user', content: 'how?' }], ...extra });
  const seen = () => deliveries.map((d) => d.body.text).join('\n');

  it('a streamed answer held for a webhook is redacted before the webhook gets it', async () => {
    kit.setPolicies([redactKeys, webhook({ stage: 'response' })]);
    const res = await leak({ stream: true });
    expect(res.text).not.toContain(LEAKED);
    expect(deliveries).toHaveLength(1);
    expect(seen()).toContain('[REDACTED]');
    expect(seen()).not.toContain(LEAKED);
  });

  it('a flagging webhook on a flowing stream gets the redacted answer at the end', async () => {
    kit.setPolicies([redactKeys, webhook({ stage: 'response', action: 'flag' })]);
    const res = await leak({ stream: true, model: 'leaky-end' });
    expect(res.text).not.toContain(LEAKED);
    expect(deliveries).toHaveLength(1);
    expect(seen()).toContain('[REDACTED]');
    expect(seen()).not.toContain(LEAKED);
  });

  it('a plain answer and a request reach the webhook redacted', async () => {
    kit.setPolicies([redactKeys, webhook({ stage: 'both' })]);
    await kit.chat('k', {
      model: 'leaky',
      messages: [{ role: 'user', content: `mine is ${LEAKED}` }],
    });
    expect(deliveries.map((d) => d.body.stage)).toEqual(['request', 'response']);
    expect(seen()).not.toContain(LEAKED);
  });
});

describe('monitor-only policies on a stream (review fix)', () => {
  it('watch the streamed answer on the side: nothing is held and the answer is still cached', async () => {
    kit.update((s) => ({
      ...s,
      settings: { ...s.settings, cache: { exact: { enabled: true, ttlSeconds: 60 } } },
    }));
    kit.setPolicies([
      webhook({ stage: 'response', mode: 'monitor' }),
      policy({
        id: 'watch',
        type: 'keyword',
        stage: 'response',
        mode: 'monitor',
        config: { terms: 'mock' },
      }),
    ]);
    const stream = () =>
      fetch(`${kit.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer dr-guard-k-0001', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'chat',
          stream: true,
          temperature: 0,
          messages: [{ role: 'user', content: 'monitor me' }],
        }),
      });
    try {
      const first = await stream();
      expect(first.headers.get('x-dirouter-cache')).toBeNull();
      expect(await first.text()).toContain('[DONE]');
      // The monitored webhook still sees the whole answer, after the stream ended.
      await expect.poll(() => deliveries.length).toBe(1);
      expect(deliveries[0]?.body).toMatchObject({ stage: 'response' });
      expect(deliveries[0]?.body.text).toContain('Hello from the DiRouter mock provider.');
      const second = await stream();
      expect(second.headers.get('x-dirouter-cache')).toBe('exact');
      await second.text();
    } finally {
      kit.update((s) => ({ ...s, settings: { ...s.settings, cache: undefined } }));
    }
  });
});

describe('SSRF protection (card 39.2)', () => {
  let prod: GuardrailGateway;

  beforeAll(async () => {
    // The guard as in production: customer organizations reach public addresses only.
    prod = await guardrailGateway({ blockPrivateUpstreams: true, keys: { k: TENANT } });
  });

  afterAll(async () => {
    await prod.close();
  });

  it("refuses a tenant's webhook on an internal address in production", async () => {
    prod.setPolicies([webhook({}, { failMode: 'closed' }, prod)]);
    const res = await ask('hello', prod);
    expect(res.status).toBe(400);
    expect(res.text).toMatch(/webhook is unavailable/);
    // The internal address was never reached.
    expect(deliveries).toHaveLength(0);
  });

  it('a platform baseline webhook may reach an internal address', async () => {
    prod.setPolicies([
      webhook({ organizationId: PLATFORM, baseline: true }, { failMode: 'closed' }, prod),
    ]);
    expect((await ask('hello', prod)).status).toBe(200);
    expect(deliveries).toHaveLength(1);
  });
});

describe('webhook answers', () => {
  it('reads allow, block and replace, and refuses anything else', () => {
    expect(webhookVerdict({ decision: 'allow' }, ['a'])).toEqual({ flagged: false });
    expect(webhookVerdict({ decision: 'block', message: ' no ' }, ['a'])).toEqual({
      flagged: true,
      categories: ['webhook'],
      message: 'no',
    });
    expect(webhookVerdict({ decision: 'replace', text: 'b' }, ['a'])).toMatchObject({
      replacements: ['b'],
    });
    expect(
      webhookVerdict({ decision: 'replace', segments: [null, 'c'] }, ['a', 'b']),
    ).toMatchObject({
      replacements: [undefined, 'c'],
    });
    expect(() => webhookVerdict({ decision: 'replace', text: 'b' }, ['a', 'b'])).toThrow(
      /segments/,
    );
    expect(() => webhookVerdict({ decision: 'replace', segments: ['x'] }, ['a', 'b'])).toThrow(
      /entries/,
    );
    expect(() => webhookVerdict({ decision: 'replace', segments: [1] }, ['a'])).toThrow(/string/);
    expect(() => webhookVerdict({ decision: 'nope' }, ['a'])).toThrow(/decision/);
    expect(() => webhookVerdict([], ['a'])).toThrow(/object/);
  });
});
