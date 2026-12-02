/**
 * Tiered and expression-based sale prices on real requests (card 35.6): what the gateway puts in
 * the usage event is what the worker writes to the request log and debits from the wallet.
 */
import type { ConfigSnapshotInput, UsageEvent } from '@dirouter/contracts';
import { parseUsd } from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { KEYS, policyGateway, type PolicyGateway } from './testing/policy-kit.js';

type Model = ConfigSnapshotInput['models'][number];
const model = (slug: string, fields: Partial<Model>): Model => ({
  id: `org-${slug}`,
  organizationId: 'org',
  slug,
  providerId: 'p',
  upstreamModel: 'mock-small',
  enabled: true,
  pricing: { inputPerMTok: '2', outputPerMTok: '4' },
  capabilities: { embeddings: true },
  ...fields,
});

const THRESHOLD = 60;
const LONG = 'a long prompt about nothing in particular. '.repeat(40);

describe('sale price tiers and expressions on the request path', () => {
  let g: PolicyGateway;

  beforeAll(async () => {
    g = await policyGateway({
      models: [
        model('tiered', {
          sale: {
            multiplier: '1.5',
            cacheMultiplier: '0',
            contextTiers: [{ aboveInputTokens: THRESHOLD, multiplier: '3' }],
          },
        }),
        model('flat-above', {
          sale: {
            multiplier: '1.5',
            cacheMultiplier: '0',
            contextTiers: [{ aboveInputTokens: THRESHOLD, perRequestUsd: '0.25' }],
          },
        }),
        model('formula', {
          sale: {
            multiplier: '1',
            cacheMultiplier: '0',
            expression: 'max(cost.usd * 2, 0.001) + usage.output_tokens * 0.00001',
          },
        }),
        model('embed', {
          upstreamModel: 'mock-embed',
          pricing: { inputPerMTok: '1', outputPerMTok: '0' },
          sale: {
            multiplier: '2',
            cacheMultiplier: '0',
            contextTiers: [{ aboveInputTokens: THRESHOLD, multiplier: '5' }],
          },
        }),
      ],
    });
  });

  afterAll(async () => {
    await g.close();
  });

  const last = async (count: number): Promise<UsageEvent> => {
    const deadline = Date.now() + 5_000;
    while (g.usage.length < count && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    const event = g.usage.at(-1);
    if (!event || g.usage.length < count) throw new Error('no usage event');
    return event;
  };
  const times = (usd: string, factor: bigint) => parseUsd(usd) * factor;

  it('a prompt under the context threshold is charged at the model multiplier', async () => {
    const before = g.usage.length;
    expect((await g.chat(KEYS.teamA, 'tiered', { text: 'hi' })).status).toBe(200);
    const event = await last(before + 1);
    expect(event.usage.inputTokens).toBeLessThanOrEqual(THRESHOLD);
    expect(parseUsd(event.costUsd)).toBeGreaterThan(0n);
    // × 1.5, exactly: cost × 3 / 2 in fixed point.
    expect(parseUsd(event.chargeUsd ?? '0') * 2n).toBe(times(event.costUsd, 3n));
  });

  it('a prompt above the context threshold is charged at the tier price', async () => {
    const before = g.usage.length;
    expect((await g.chat(KEYS.teamA, 'tiered', { text: LONG })).status).toBe(200);
    const event = await last(before + 1);
    expect(event.usage.inputTokens).toBeGreaterThan(THRESHOLD);
    expect(parseUsd(event.chargeUsd ?? '0')).toBe(times(event.costUsd, 3n));
  });

  it('a tier may be a fixed price per request, on a stream too', async () => {
    const before = g.usage.length;
    const res = await fetch(`${g.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEYS.teamA}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'flat-above',
        stream: true,
        messages: [{ role: 'user', content: LONG }],
      }),
    });
    expect(res.status).toBe(200);
    await res.text();
    const event = await last(before + 1);
    expect(event.stream).toBe(true);
    expect(event.usage.inputTokens).toBeGreaterThan(THRESHOLD);
    expect(event.chargeUsd).toBe('0.25000000');
  });

  it('a price expression computes the charge from the cost and the usage', async () => {
    const before = g.usage.length;
    expect((await g.chat(KEYS.teamA, 'formula', { text: LONG })).status).toBe(200);
    const event = await last(before + 1);
    const cost = Number(event.costUsd);
    const expected = Math.max(cost * 2, 0.001) + event.usage.outputTokens * 0.00001;
    expect(event.chargeUsd).toBe(expected.toFixed(8));
    expect(parseUsd(event.chargeUsd ?? '0')).toBeGreaterThan(parseUsd(event.costUsd));
  });

  it('the metered paths (embeddings) price long input at the tier as well', async () => {
    const embed = (input: string) =>
      fetch(`${g.base}/v1/embeddings`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEYS.teamA}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'embed', input }),
      });
    let before = g.usage.length;
    const short = await embed('hi');
    expect(short.status).toBe(200);
    await short.text();
    const small = await last(before + 1);
    expect(small.usage.inputTokens).toBeLessThanOrEqual(THRESHOLD);
    expect(parseUsd(small.chargeUsd ?? '0')).toBe(times(small.costUsd, 2n));
    before = g.usage.length;
    const long = await embed(LONG);
    expect(long.status).toBe(200);
    await long.text();
    const big = await last(before + 1);
    expect(big.usage.inputTokens).toBeGreaterThan(THRESHOLD);
    expect(parseUsd(big.chargeUsd ?? '0')).toBe(times(big.costUsd, 5n));
  });
});
