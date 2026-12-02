/** Per-request, tiered and expression-based sale prices (card 35.6). */
import { describe, expect, it } from 'vitest';

import { compileExpression } from './rules-expr.js';
import { compilePriceExpression, priceExpressionProblem } from './price-expr.js';
import { estimatedPriceUsd } from './preferences.js';
import {
  chargeUsd,
  listPriceUnits,
  multiplyMultipliers,
  salePriceProblem,
  saleVolumeTier,
  volumeTiersProblem,
} from './sale-price.js';

const usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});
// $2 + $4 per million tokens.
const pricing = { inputPerMTok: '2', outputPerMTok: '4' };
const base = { multiplier: '1.5', cacheMultiplier: '0' };

describe('context tiers of the sale price', () => {
  const model = {
    pricing,
    sale: {
      ...base,
      contextTiers: [
        { aboveInputTokens: 200_000, multiplier: '2' },
        { aboveInputTokens: 500_000, perRequestUsd: '9' },
      ],
    },
  };

  it('a prompt at or under the threshold is sold at the model multiplier', () => {
    // 200k in at $2/M = $0.40, × 1.5
    expect(chargeUsd(usage(200_000, 0), model)).toBe('0.60000000');
  });

  it('a prompt over the threshold is sold at the tier multiplier', () => {
    // 200,001 tokens × $2/M = 0.400002, × 2
    expect(chargeUsd(usage(200_001, 0), model)).toBe('0.80000400');
    // 300k in + 100k out = $0.60 + $0.40 = $1, × 2
    expect(chargeUsd(usage(300_000, 100_000), model)).toBe('2.00000000');
  });

  it('the highest tier the prompt exceeds wins, and may be a fixed price', () => {
    expect(chargeUsd(usage(600_000, 100_000), model)).toBe('9.00000000');
    expect(chargeUsd(usage(600_000, 100_000), model, { groupMultiplier: '0.5' })).toBe(
      '4.50000000',
    );
  });

  it('applies on top of the provider cost tiers of the same request', () => {
    const tiered = {
      pricing: {
        ...pricing,
        tiers: [{ aboveInputTokens: 200_000, inputPerMTok: '4', outputPerMTok: '8' }],
      },
      sale: { ...base, contextTiers: [{ aboveInputTokens: 200_000, multiplier: '2' }] },
    };
    // Cost at the provider tier: 300k × $4/M = $1.20; sold at × 2.
    const priced = listPriceUnits(usage(300_000, 0), tiered);
    expect(priced.cost).toBe(120_000_000n);
    expect(priced.list).toBe(240_000_000n);
    expect(priced.tier?.aboveInputTokens).toBe(200_000);
  });

  it('a tier with only a multiplier replaces a fixed price per request', () => {
    const fixed = {
      pricing,
      sale: {
        ...base,
        perRequestUsd: '0.01',
        contextTiers: [{ aboveInputTokens: 1_000, multiplier: '3' }],
      },
    };
    expect(chargeUsd(usage(1_000, 0), fixed)).toBe('0.01000000');
    // 1M in at $2/M, × 3
    expect(chargeUsd(usage(1_000_000, 0), fixed)).toBe('6.00000000');
  });
});

describe('price expressions', () => {
  it('computes the price from usage, cost and the standard price', () => {
    const model = {
      pricing,
      sale: { ...base, expression: 'max(cost.usd * 1.2, 0.001) + usage.output_tokens * 0.000001' },
    };
    // cost = $6; 6 × 1.2 + 1 = 8.2
    expect(chargeUsd(usage(1_000_000, 1_000_000), model)).toBe('8.20000000');
    // a tiny request pays the floor
    expect(chargeUsd(usage(1, 0), model)).toBe('0.00100000');
  });

  it('can branch on the prompt length and read the standard price', () => {
    const model = {
      pricing,
      sale: { ...base, expression: 'usage.input_tokens > 1000 ? price.usd * 2 : price.usd' },
    };
    expect(chargeUsd(usage(1_000, 0), model)).toBe('0.00300000');
    expect(chargeUsd(usage(1_000_000, 0), model)).toBe('6.00000000');
  });

  it('the group and cache multipliers still apply to an expression price', () => {
    const model = { pricing, sale: { multiplier: '1', cacheMultiplier: '0.5', expression: '2' } };
    expect(chargeUsd(usage(1, 1), model, { groupMultiplier: '0.5' })).toBe('1.00000000');
    expect(chargeUsd(usage(1, 1), model, { cacheHit: true })).toBe('1.00000000');
  });

  it('reads media counts', () => {
    const model = { pricing, sale: { ...base, expression: 'media.images * 0.04' } };
    expect(chargeUsd(usage(0, 0), model, { media: { images: 3 } })).toBe('0.12000000');
  });

  it('falls back to the standard price when the expression has no usable value', () => {
    // Never saved through the API (validation refuses them); a hand-written snapshot could hold them.
    for (const expression of ['cost.usd - 100', '1 / usage.output_tokens', 'not an expression'])
      expect(chargeUsd(usage(1_000_000, 0), { pricing, sale: { ...base, expression } })).toBe(
        '3.00000000',
      );
  });

  it('is refused when it does not compile, is not a number, or reads an unknown variable', () => {
    expect(priceExpressionProblem('cost.usd *')).toMatch(/expected a value/);
    expect(priceExpressionProblem('usage.input_tokens > 5')).toMatch(/must be a number/);
    expect(priceExpressionProblem('request.model')).toMatch(/unknown variable 'request'/);
    expect(priceExpressionProblem('usage.nope')).toMatch(/unknown field 'usage.nope'/);
    expect(priceExpressionProblem('usage.constructor')).toMatch(/unknown field/);
  });

  it('is refused when it could give a negative price', () => {
    expect(priceExpressionProblem('cost.usd - 0.01')).toMatch(/negative/);
    expect(priceExpressionProblem('price.usd - cost.usd')).toMatch(/negative/);
    expect(priceExpressionProblem('0 - 1')).toMatch(/negative/);
    expect(priceExpressionProblem('usage.input_tokens > 100 ? 0 - usage.input_tokens : 1')).toMatch(
      /negative/,
    );
    expect(salePriceProblem({ expression: 'cost.usd * (1 - usage.output_tokens)' })).toMatch(
      /price expression: .*negative/,
    );
  });

  it('is refused when it can divide by zero', () => {
    expect(priceExpressionProblem('cost.usd / usage.total_tokens')).toMatch(/division by zero/);
  });

  it('accepts guarded and plain non-negative expressions', () => {
    for (const ok of [
      'cost.usd * 1.3',
      'max(0, price.usd - cost.usd * 0.1)',
      'usage.total_tokens > 0 ? cost.usd / usage.total_tokens * 1000 : 0',
      'min(price.usd, 5) + media.seconds * 0.001',
      // More variables than every combination can cover: the sampled check.
      'usage.input_tokens + usage.output_tokens + usage.cache_read_tokens + usage.cache_write_tokens + usage.reasoning_tokens + usage.total_tokens + cost.usd + price.usd',
    ])
      expect(priceExpressionProblem(ok)).toBeUndefined();
  });

  it('lists the variables an expression reads', () => {
    expect(compilePriceExpression('cost.usd + usage.input_tokens').uses.sort()).toEqual([
      'cost.usd',
      'usage.input_tokens',
    ]);
  });
});

describe('the shared expression language', () => {
  const input = {
    request: {
      model: 'm',
      api: 'openai.chat',
      stream: false,
      headers: {},
      metadata: {},
      estimated_tokens: 10,
      max_output_tokens: 5,
      user: '',
      has_tools: false,
      has_images: false,
    },
    key: { id: 'k', project: 'p', team: '', organization: 'o' },
    budget: { key: 0, project: 0, team: 0, max: 0 },
  };

  it('routing rules gained the conditional and min/max without changing meaning', () => {
    expect(
      compileExpression('(request.stream ? 1 : 2) == 2 && max(1, 3) == 3').evaluate(input),
    ).toBe(true);
    expect(compileExpression('min(request.estimated_tokens, 3) == 3').evaluate(input)).toBe(true);
    expect(() => compileExpression('request.stream ? 1 : "a"')).toThrow(/one type/);
    expect(() => compileExpression('min(1)')).toThrow(/two to eight/);
    expect(() => compileExpression('cost.usd > 1')).toThrow(/unknown variable 'cost'/);
  });
});

describe('sale settings validation and volume tiers', () => {
  it('refuses two context tiers with one threshold', () => {
    expect(
      salePriceProblem({
        contextTiers: [
          { aboveInputTokens: 10, multiplier: '1' },
          { aboveInputTokens: 10, multiplier: '2' },
        ],
      }),
    ).toMatch(/same threshold/);
    expect(salePriceProblem({ contextTiers: [{ aboveInputTokens: 10, multiplier: '1' }] })).toBe(
      undefined,
    );
  });

  it('picks the highest monthly volume tier the customer has passed', () => {
    const tiers = [
      { aboveMonthlyUsd: '1000', multiplier: '0.9' },
      { aboveMonthlyUsd: '100', multiplier: '0.95' },
    ];
    expect(saleVolumeTier(tiers, '100')).toBeUndefined();
    expect(saleVolumeTier(tiers, '100.00000001')?.multiplier).toBe('0.95');
    expect(saleVolumeTier(tiers, '5000')?.multiplier).toBe('0.9');
    expect(multiplyMultipliers('1.2', '0.95')).toBe('1.14');
    expect(multiplyMultipliers('1', '1')).toBe('1');
    expect(volumeTiersProblem(tiers)).toBeUndefined();
    expect(volumeTiersProblem([...tiers, { aboveMonthlyUsd: '100.0', multiplier: '1' }])).toMatch(
      /same threshold/,
    );
    expect(volumeTiersProblem([{ aboveMonthlyUsd: '1', multiplier: '0' }])).toMatch(/positive/);
  });

  it('route price estimates use tiers and expressions', () => {
    const model = {
      pricing,
      sale: { ...base, contextTiers: [{ aboveInputTokens: 1_000, perRequestUsd: '3' }] },
    } as never;
    expect(estimatedPriceUsd(model, 2_000, 10)).toBe(3);
    expect(estimatedPriceUsd(model, 2_000, 10, '0.5')).toBe(1.5);
  });
});
