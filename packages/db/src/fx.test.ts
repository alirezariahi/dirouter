import { describe, expect, it } from 'vitest';

import { applyMargin, FX_DEFAULTS, fxSettings, rialsToUsd } from './fx.js';
import { toUnits } from './ledger.js';

describe('exchange rate arithmetic (card 35.3)', () => {
  it('adds the operator margin to a source rate, half up to 8 decimals', () => {
    expect(applyMargin('1050000', '2')).toBe('1071000.00000000');
    expect(applyMargin('1050000', '0')).toBe('1050000.00000000');
    expect(applyMargin('1050000.5', '2.5')).toBe('1076250.51250000');
    expect(applyMargin('0.00000001', '50')).toBe('0.00000002');
  });

  it('credits the USD a rial payment buys, rounded down so the credit never exceeds the payment', () => {
    expect(rialsToUsd(5_355_000n, '1071000')).toBe('5.00000000');
    expect(rialsToUsd(1_000_010n, '1071000')).toBe('0.93371615');
    for (const [rials, rate] of [
      [1_000_010n, '1071000'],
      [7n, '1050000.5'],
      [123_456_789n, '999999.99999999'],
    ] as const) {
      const credit = toUnits(rialsToUsd(rials, rate));
      // credit × rate ≤ rials, and one more ledger unit would exceed it.
      expect(credit * toUnits(rate)).toBeLessThanOrEqual(rials * 10n ** 16n);
      expect((credit + 1n) * toUnits(rate)).toBeGreaterThan(rials * 10n ** 16n);
    }
    expect(() => rialsToUsd(10n, '0')).toThrow(RangeError);
  });

  it('reads the fx settings with defaults for anything missing or invalid', () => {
    expect(fxSettings(undefined)).toEqual(FX_DEFAULTS);
    expect(
      fxSettings({ fx: { source: 'auto', marginPercent: '1.5', staleAfterMinutes: 30 } }),
    ).toEqual({ source: 'auto', marginPercent: '1.5', staleAfterMinutes: 30 });
    expect(
      fxSettings({ fx: { source: 'bank', marginPercent: '200', staleAfterMinutes: -1 } }),
    ).toEqual(FX_DEFAULTS);
  });
});
