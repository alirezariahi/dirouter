import { describe, expect, it } from 'vitest';

import { estimateCost, inDisplayCurrency, toUnits } from './cost';

describe('cost calculator', () => {
  const price = { inputPerMTok: '3.00000000', outputPerMTok: '12.00000000' };

  it('multiplies tokens by the per-million price for every request', () => {
    // 1 000 requests × (2 000 in × $3/M + 500 out × $12/M) = 1 000 × $0.012 = $12
    expect(estimateCost(price, { requests: 1000, inputTokens: 2000, outputTokens: 500 })).toBe(
      '12.00000000',
    );
    expect(estimateCost(price, { requests: 0, inputTokens: 2000, outputTokens: 500 })).toBe(
      '0.00000000',
    );
  });

  it('charges cached input at the cache price when the model has one', () => {
    const cached = { ...price, cacheReadPerMTok: '0.30000000' };
    // 1 000 000 in, 800 000 of them cached: 0.2 × $3 + 0.8 × $0.30 = $0.84
    const workload = {
      requests: 1,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 800_000,
    };
    expect(estimateCost(cached, workload)).toBe('0.84000000');
    // Without a cache price, cached tokens cost the input price.
    expect(estimateCost(price, workload)).toBe('3.00000000');
    // More cached tokens than input tokens cannot make the input negative.
    expect(estimateCost(cached, { ...workload, cachedTokens: 9_000_000 })).toBe('0.30000000');
  });

  it('uses the fixed price of a per-request model and ignores bad input', () => {
    expect(
      estimateCost(
        { perRequestUsd: '0.04000000' },
        { requests: 250, inputTokens: 5, outputTokens: 5 },
      ),
    ).toBe('10.00000000');
    expect(estimateCost(price, { requests: Number.NaN, inputTokens: -5, outputTokens: 1 })).toBe(
      '0.00000000',
    );
  });

  it('keeps tiny prices exact', () => {
    expect(toUnits('0.00000015')).toBe(15n);
    // A whole amount only: no numeric prefix, and an unreadable price counts as zero.
    expect(toUnits('1.5abc')).toBe(0n);
    expect(toUnits('-1.5')).toBe(-150_000_000n);
    expect(
      estimateCost(
        { inputPerMTok: '0.07500000', outputPerMTok: '0.30000000' },
        { requests: 3, inputTokens: 1, outputTokens: 1 },
      ),
    ).toBe('0.00000113');
  });
});

describe('display currency hook', () => {
  it('shows nothing without a currency and converts with the given rate', () => {
    expect(inDisplayCurrency('2.50000000', undefined, 'en')).toBeUndefined();
    expect(inDisplayCurrency('2.50000000', { label: 'IRT', perUsd: '100000' }, 'en')).toBe(
      '250,000 IRT',
    );
    expect(inDisplayCurrency('1', { label: 'EUR', perUsd: '0.9', decimals: 2 }, 'en')).toBe(
      '0.90 EUR',
    );
  });
});
