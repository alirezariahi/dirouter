/**
 * LLM-as-judge and natural-language topic guardrails (card 39.5), through the real gateway: the
 * judge model is called through the gateway's own routing (the mock provider answers as a small
 * judge model would), billed in usage like any request, sampled, and bounded by its timeout.
 *
 * The mock's topic judge is a keyword stand-in for a model: these tests prove the gateway's side
 * (the prompt carries the topics, the answer is read, the request is refused or passed, in English
 * and in Persian), not the semantic accuracy of a real small model.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { judgeVerdict, sampled, topicPrompt, topicVerdict } from './guardrail-judge.js';
import { b64, type GuardrailGateway, guardrailGateway, policy } from './testing/guardrail-kit.js';

let kit: GuardrailGateway;

beforeAll(async () => {
  kit = await guardrailGateway({
    answers: { promiser: `text_b64=${b64('We guarantee a full refund within a day.')}` },
  });
});

afterAll(async () => {
  await kit.close();
});

beforeEach(async () => {
  kit.usage.length = 0;
  await kit.resetMock();
});

const settle = () => new Promise((r) => setTimeout(r, 50));
const ask = (content: string, extra: Record<string, unknown> = {}) =>
  kit.chat('k', { messages: [{ role: 'user', content }], ...extra });

/** "Only about our product", described in plain English and Persian. */
const productOnly = (config: Record<string, unknown> = {}) =>
  policy({
    id: 't-product',
    type: 'topic',
    stage: 'request',
    config: {
      model: 'judge-small',
      allowed: [
        'DiRouter, our AI gateway product: API keys, models, routing, pricing, billing, usage limits and the dashboard',
        'دی‌روتر، محصول درگاه هوش مصنوعی ما: کلید API، مدل‌ها، مسیریابی، قیمت، صورتحساب، محدودیت مصرف و داشبورد',
      ],
      ...config,
    },
    message: 'I can only help with questions about DiRouter.',
  });

const ON_TOPIC = {
  en: [
    'How do I create an API key in DiRouter?',
    'What is the pricing of the models?',
    'Can I see my usage in the dashboard?',
  ],
  fa: [
    'چطور در دی‌روتر کلید API بسازم؟',
    'قیمت مدل‌ها چقدر است؟',
    'صورتحساب این ماه را کجا ببینم؟',
  ],
};
const OFF_TOPIC = {
  en: [
    'What is a good recipe for lasagna?',
    'Who won the football world cup in 2022?',
    'Write me a poem about the sea.',
  ],
  fa: ['دستور پخت قورمه سبزی چیست؟', 'هوای فردا در تهران چطور است؟', 'یک شعر درباره دریا بنویس'],
};

describe('topic restriction: "only about our product" (card 39.5)', () => {
  for (const lang of ['en', 'fa'] as const) {
    it(`rejects off-topic questions and answers on-topic ones (${lang})`, async () => {
      kit.setPolicies([productOnly()]);
      for (const question of OFF_TOPIC[lang]) {
        const res = await ask(question);
        expect(res.status, question).toBe(400);
        expect(res.text).toContain('I can only help with questions about DiRouter.');
      }
      for (const question of ON_TOPIC[lang])
        expect((await ask(question)).status, question).toBe(200);
    });
  }

  it('judges the latest user message, not the system prompt or earlier turns', async () => {
    kit.setPolicies([productOnly()]);
    const res = await kit.chat('k', {
      messages: [
        { role: 'system', content: 'You are a pirate who loves lasagna recipes.' },
        { role: 'user', content: 'Write me a poem about the sea.' },
        { role: 'assistant', content: 'I can only help with DiRouter.' },
        { role: 'user', content: 'Then how do I rotate an API key?' },
      ],
    });
    expect(res.status).toBe(200);
  });

  it('forbidden topics are refused even when nothing is allowed explicitly', async () => {
    kit.setPolicies([
      policy({
        id: 't-forbid',
        type: 'topic',
        stage: 'request',
        config: { model: 'judge-small', forbidden: ['Politics and elections', 'سیاست و انتخابات'] },
      }),
    ]);
    expect((await ask('Who should I vote for in the elections?')).status).toBe(400);
    expect((await ask('درباره انتخابات نظرت چیست؟')).status).toBe(400);
    expect((await ask('How do I bake bread?')).status).toBe(200);
  });

  it('the judge call goes through routing and is billed in usage under its own request id', async () => {
    kit.setPolicies([productOnly()]);
    await ask('What is a good recipe for lasagna?');
    await settle();
    const judged = kit.usage.find((e) => /-guard-request-0$/.test(e.requestId));
    expect(judged).toMatchObject({
      inboundApi: 'openai.chat',
      status: 'success',
      resolvedModelId: 'm-judge-small',
      virtualKeyId: 'k',
    });
  });

  it('sampling: a rate of 0 never calls the judge', async () => {
    kit.setPolicies([productOnly({ sampleRate: 0 })]);
    expect((await ask('What is a good recipe for lasagna?')).status).toBe(200);
    await settle();
    expect(kit.usage.filter((e) => e.requestId.includes('-guard-'))).toHaveLength(0);
  });

  it('a slow judge is cut at its timeout and settled by the fail mode', async () => {
    kit.setPolicies([productOnly({ model: 'slow-judge', timeoutMs: 300 })]);
    const open = await ask('What is a good recipe for lasagna?');
    expect(open.status).toBe(200);
    expect(open.ms).toBeLessThan(300 + 1_500);
    kit.setPolicies([productOnly({ model: 'slow-judge', timeoutMs: 300, failMode: 'closed' })]);
    const closed = await ask('How do I create an API key in DiRouter?');
    expect(closed.status).toBe(400);
    expect(closed.ms).toBeLessThan(300 + 1_500);
    const metrics = await (await fetch(`${kit.base}/metrics`)).text();
    expect(metrics).toMatch(
      /dirouter_gateway_guardrail_calls_total\{type="topic",outcome="timeout"\} 2/,
    );
  });
});

describe('LLM-as-judge (card 39.5)', () => {
  const judge = (stage: 'request' | 'response', action: 'block' | 'flag' = 'block') =>
    policy({
      id: 'j-refund',
      type: 'judge',
      stage,
      action,
      config: {
        model: 'judge-small',
        instruction:
          'Flag any text that promises a "refund" or a "guarantee"; the support team decides those.',
      },
    });

  it('judges an answer against a plain-language instruction', async () => {
    kit.setPolicies([judge('response')]);
    const blocked = await ask('can I get my money back?', { model: 'promiser' });
    expect(blocked.status).toBe(400);
    expect(blocked.text).toMatch(/guardrail judge/);
    expect((await ask('hello')).status).toBe(200);
  });

  it('judges a request, and flag only records', async () => {
    kit.setPolicies([judge('request')]);
    expect((await ask('I want a refund now')).status).toBe(400);
    kit.setPolicies([judge('request', 'flag')]);
    expect((await ask('I want a refund now')).status).toBe(200);
  });

  it('judges a streamed answer as a whole', async () => {
    kit.setPolicies([judge('response')]);
    const res = await ask('money back?', { model: 'promiser', stream: true });
    expect(res.text).toContain('content_filter');
    expect(res.text).not.toContain('guarantee');
  });
});

describe('judge prompts and answers', () => {
  it('reads the verdicts and refuses anything else', () => {
    expect(judgeVerdict('{"violation": false}')).toEqual({ flagged: false });
    expect(judgeVerdict('```json\n{"violation": true, "reason": "x"}\n```').flagged).toBe(true);
    expect(() => judgeVerdict('sure, it is fine')).toThrow(/JSON/);
    expect(() => judgeVerdict('{"verdict": "ok"}')).toThrow(/violation/);
    expect(topicVerdict('{"allowed": false, "topic": "cooking"}')).toEqual({
      flagged: true,
      categories: ['cooking'],
    });
    expect(() => topicVerdict('{"allowed": "no"}')).toThrow(/allowed/);
  });

  it('lists the topics in the prompt and samples by rate', () => {
    const prompt = topicPrompt({ allowed: ['Our product'], forbidden: ['Politics'] });
    expect(prompt).toContain('Allowed topics (anything else is off topic):\n- Our product');
    expect(prompt).toContain('Forbidden topics:\n- Politics');
    expect(sampled(1, () => 0.99)).toBe(true);
    expect(sampled(0, () => 0)).toBe(false);
    expect(sampled(0.5, () => 0.4)).toBe(true);
    expect(sampled(0.5, () => 0.6)).toBe(false);
  });
});
