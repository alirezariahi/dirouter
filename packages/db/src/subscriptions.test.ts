import { describe, expect, it } from 'vitest';

import { toUnits } from './ledger.js';
import { prorate } from './subscriptions.js';

const START = new Date('2026-03-01T00:00:00.000Z');
const END = new Date('2026-03-31T00:00:00.000Z');
const day = (n: number) => new Date(START.getTime() + n * 86_400_000);

const change = (over: Partial<Parameters<typeof prorate>[0]>) =>
  prorate({
    oldPriceUsd: '30',
    oldIncludedUsd: '30',
    usedUsd: '0',
    newPriceUsd: '90',
    newIncludedUsd: '120',
    periodStart: START,
    periodEnd: END,
    at: day(15),
    ...over,
  });

describe('plan change proration (card 35.7)', () => {
  it('an upgrade at mid-period pays the price difference for the half that is left', () => {
    // Half of the 30-day period is left: 15 back from the old plan, 45 for the new one.
    expect(change({})).toMatchObject({
      creditUsd: '15.00000000',
      chargeUsd: '45.00000000',
      netUsd: '30.00000000',
      allowanceUsd: '60.00000000',
      usedUsd: '60.00000000',
    });
  });

  it('a downgrade credits the difference back to the wallet', () => {
    // 20 of 30 days are left: 60 back from the 90 plan, 20 for the 30 plan.
    const result = change({
      oldPriceUsd: '90',
      oldIncludedUsd: '120',
      newPriceUsd: '30',
      newIncludedUsd: '30',
      at: day(10),
    });
    expect(result).toMatchObject({
      creditUsd: '60.00000000',
      chargeUsd: '20.00000000',
      netUsd: '-40.00000000',
      allowanceUsd: '20.00000000',
      usedUsd: '10.00000000',
    });
  });

  it('gives nothing back for time whose allowance is already used', () => {
    // On day 3 the whole allowance is gone: 27 days are left but there is nothing unused to return.
    expect(change({ usedUsd: '30', at: day(3) })).toMatchObject({
      creditUsd: '0.00000000',
      chargeUsd: '81.00000000',
      netUsd: '81.00000000',
    });
    // Two thirds used, 90% of the time left: the unused third (10) caps the credit.
    expect(change({ usedUsd: '20', at: day(3) }).creditUsd).toBe('10.00000000');
    // Less used than time passed: time is the limit.
    expect(change({ usedUsd: '5', at: day(15) }).creditUsd).toBe('15.00000000');
  });

  it('a plan without an allowance is prorated by time alone', () => {
    expect(change({ oldIncludedUsd: '0', usedUsd: '0', at: day(20) }).creditUsd).toBe(
      '10.00000000',
    );
  });

  it('at the period boundaries everything or nothing is left', () => {
    expect(change({ at: START })).toMatchObject({
      creditUsd: '30.00000000',
      chargeUsd: '90.00000000',
      usedUsd: '0.00000000',
    });
    expect(change({ at: END })).toMatchObject({
      creditUsd: '0.00000000',
      chargeUsd: '0.00000000',
      netUsd: '0.00000000',
      usedUsd: '120.00000000',
    });
    // A clock outside the period is clamped to it.
    expect(change({ at: new Date(END.getTime() + 1_000) }).netUsd).toBe('0.00000000');
    expect(change({ at: new Date(START.getTime() - 1_000) }).netUsd).toBe('60.00000000');
  });

  it('rounds in the house favour by at most one unit and never loses money', () => {
    // A third of a 3 ms period of prices that do not divide evenly.
    const result = prorate({
      oldPriceUsd: '0.00000010',
      oldIncludedUsd: '0',
      usedUsd: '0',
      newPriceUsd: '0.00000010',
      newIncludedUsd: '0.00000010',
      periodStart: new Date(0),
      periodEnd: new Date(3),
      at: new Date(2),
    });
    expect(result).toMatchObject({
      creditUsd: '0.00000003',
      chargeUsd: '0.00000004',
      netUsd: '0.00000001',
      allowanceUsd: '0.00000003',
    });
  });

  it('switching to the same price at any moment never pays the customer (property)', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    for (let i = 0; i < 300; i++) {
      const price = (rand() * 500).toFixed(8);
      const included = (rand() * 500).toFixed(8);
      const used = (rand() * 600).toFixed(8);
      const at = new Date(START.getTime() + Math.floor(rand() * (END.getTime() - START.getTime())));
      const result = prorate({
        oldPriceUsd: price,
        oldIncludedUsd: included,
        usedUsd: used,
        newPriceUsd: price,
        newIncludedUsd: included,
        periodStart: START,
        periodEnd: END,
        at,
      });
      expect(toUnits(result.netUsd)).toBeGreaterThanOrEqual(0n);
      expect(toUnits(result.creditUsd)).toBeLessThanOrEqual(toUnits(price));
      expect(toUnits(result.chargeUsd)).toBeLessThanOrEqual(toUnits(price));
    }
  });

  it('refuses a period without length', () => {
    expect(() => change({ periodEnd: START })).toThrow('no length');
  });
});
