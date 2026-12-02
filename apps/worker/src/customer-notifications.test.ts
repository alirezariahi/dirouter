import { readEventPreferences } from '@dirouter/db';
import { describe, expect, it } from 'vitest';

import { priceChangeLines, salePrices } from './customer-notifications.js';

const decimal = (value: string) => ({ toFixed: (digits: number) => Number(value).toFixed(digits) });

describe('customer notification texts', () => {
  it('the sale price is cost times the sale multiplier, or the fixed per-request price', () => {
    const base = {
      inputPrice: decimal('2'),
      outputPrice: decimal('8'),
      cacheReadPrice: null,
      saleMultiplier: decimal('1.25'),
      salePerRequestUsd: null,
    };
    expect(salePrices(base)).toEqual({
      inputPerMTok: '2.50000000',
      outputPerMTok: '10.00000000',
    });
    expect(salePrices({ ...base, cacheReadPrice: decimal('0.2') })).toMatchObject({
      cacheReadPerMTok: '0.25000000',
    });
    expect(salePrices({ ...base, salePerRequestUsd: decimal('0.04') })).toEqual({
      perRequestUsd: '0.04000000',
    });
  });

  it('names only the prices that changed, without trailing zeros', () => {
    expect(
      priceChangeLines(
        { inputPerMTok: '3.00000000', outputPerMTok: '12.00000000' },
        { inputPerMTok: '2.50000000', outputPerMTok: '12.00000000' },
      ),
    ).toEqual(['input per million tokens: $3 → $2.5']);
    // Switching to a per-request price changes every line.
    expect(
      priceChangeLines(
        { inputPerMTok: '3.00000000', outputPerMTok: '12.00000000' },
        { perRequestUsd: '0.04000000' },
      ),
    ).toEqual([
      'input per million tokens: $3 → not set',
      'output per million tokens: $12 → not set',
      'per request: not set → $0.04',
    ]);
    expect(
      priceChangeLines({ inputPerMTok: '1.00000000' }, { inputPerMTok: '1.00000000' }),
    ).toEqual([]);
  });
});

describe('stored event preferences', () => {
  it('default to on and inbox only, and ignore anything malformed', () => {
    expect(readEventPreferences(null).price_change).toEqual({ enabled: true, channels: [] });
    const read = readEventPreferences({
      price_change: { enabled: true, channels: ['telegram', 'email', 'pager', 7] },
      new_model: { enabled: false },
      low_balance: 'yes',
      unknown_event: { enabled: true },
    });
    // Channels come back in a fixed order, unknown ones dropped.
    expect(read.price_change).toEqual({ enabled: true, channels: ['email', 'telegram'] });
    expect(read.new_model).toEqual({ enabled: false, channels: [] });
    expect(read.low_balance).toEqual({ enabled: true, channels: [] });
    expect(Object.keys(read)).toEqual([
      'low_balance',
      'price_change',
      'deprecation',
      'new_model',
      'budget_threshold',
    ]);
  });
});
