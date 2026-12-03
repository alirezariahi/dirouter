import { describe, expect, it } from 'vitest';

import { couponDiscount, couponRefundableUnits, couponRevokeUnits } from './coupons.js';
import { coverRewardDebt, referralReward } from './referrals.js';

describe('coupon discount (card 35.5)', () => {
  const percent = (value: string, maxDiscountUsd: string | null = null) => ({
    kind: 'percent',
    percent: value,
    amountUsd: null,
    maxDiscountUsd,
  });
  const amount = (value: string) => ({
    kind: 'amount',
    percent: null,
    amountUsd: value,
    maxDiscountUsd: null,
  });
  const usd = (units: bigint) => (Number(units) / 1e8).toFixed(8);

  it('takes the percentage of the top-up, rounded down', () => {
    expect(usd(couponDiscount(percent('25'), '20'))).toBe('5.00000000');
    expect(usd(couponDiscount(percent('12.5'), '9.99'))).toBe('1.24875000');
    expect(usd(couponDiscount(percent('33.33'), '0.00000100'))).toBe('0.00000000');
  });

  it('caps a percentage at the coupon maximum', () => {
    expect(usd(couponDiscount(percent('50', '3'), '100'))).toBe('3.00000000');
    expect(usd(couponDiscount(percent('50', '3'), '4'))).toBe('2.00000000');
  });

  it('a fixed amount is the same on every top-up', () => {
    expect(usd(couponDiscount(amount('5'), '20'))).toBe('5.00000000');
    expect(usd(couponDiscount(amount('5'), '500'))).toBe('5.00000000');
  });

  it('always leaves the smallest chargeable amount to pay', () => {
    // A 100% coupon and a fixed amount above the top-up: 0.50 is still paid.
    expect(usd(couponDiscount(percent('100'), '10'))).toBe('9.50000000');
    expect(usd(couponDiscount(amount('50'), '10'))).toBe('9.50000000');
    expect(usd(couponDiscount(amount('50'), '0.4'))).toBe('0.00000000');
  });
});

describe('refund of a coupon top-up (card 35.5)', () => {
  // A top-up of 20 with a 25% coupon: 15 paid, 5 of discount in the grant.
  const topup = { paidUsd: '15', discountUsd: '5', grantRemainingUsd: '5', leftUsd: '15' };
  const usd = (units: bigint | null) => (units === null ? null : (Number(units) / 1e8).toFixed(8));

  it('with nothing spent everything paid is refundable and takes its share of the discount', () => {
    expect(usd(couponRefundableUnits(topup))).toBe('15.00000000');
    expect(usd(couponRevokeUnits({ ...topup, refundUsd: '6' }))).toBe('2.00000000');
    expect(usd(couponRevokeUnits({ ...topup, refundUsd: '15' }))).toBe('5.00000000');
  });

  it('the last refund takes what the grant still holds, so rounding leaves nothing behind', () => {
    // Three refunds of 5: a third of the discount each, rounded down twice.
    const third = couponRevokeUnits({ ...topup, refundUsd: '5' });
    expect(usd(third)).toBe('1.66666666');
    const last = couponRevokeUnits({
      ...topup,
      grantRemainingUsd: '1.66666668',
      leftUsd: '5',
      refundUsd: '5',
    });
    expect(usd(last)).toBe('1.66666668');
  });

  it('a spent part of the discount keeps the same share of the payment from being refunded', () => {
    const spent = { ...topup, grantRemainingUsd: '3' };
    expect(usd(couponRefundableUnits(spent))).toBe('9.00000000');
    expect(usd(couponRevokeUnits({ ...spent, refundUsd: '9' }))).toBe('3.00000000');
    expect(couponRevokeUnits({ ...spent, refundUsd: '9.00000300' })).toBeNull();
    expect(usd(couponRefundableUnits({ ...topup, grantRemainingUsd: '0' }))).toBe('0.00000000');
  });

  it('a payment without a discount is not limited', () => {
    const plain = { paidUsd: '15', discountUsd: '0', grantRemainingUsd: '0', leftUsd: '4' };
    expect(usd(couponRefundableUnits(plain))).toBe('4.00000000');
    expect(usd(couponRevokeUnits({ ...plain, refundUsd: '4' }))).toBe('0.00000000');
  });
});

describe('referral reward (card 35.5)', () => {
  const terms = {
    basis: 'topup' as const,
    rewardPercent: '10',
    minTopupUsd: '5',
    maxRewardUsd: '0',
  };
  const reward = (over: Partial<Parameters<typeof referralReward>[0]>) =>
    referralReward({
      terms,
      paidUsd: '0',
      usageUsd: '0',
      rewardBaseUsd: '0',
      rewardedUsd: '0',
      ...over,
    });

  it('nothing is earned before the referred organization has really paid the threshold', () => {
    expect(reward({ paidUsd: '0' })).toEqual({ baseUsd: '0.00000000', deltaUsd: '0.00000000' });
    expect(reward({ paidUsd: '4.99' }).deltaUsd).toBe('0.00000000');
    // Usage alone, with nothing paid, earns nothing on either basis.
    expect(
      reward({ terms: { ...terms, basis: 'usage' }, paidUsd: '0', usageUsd: '100' }).deltaUsd,
    ).toBe('0.00000000');
  });

  it('once the threshold is reached everything paid so far counts', () => {
    expect(reward({ paidUsd: '5' })).toEqual({ baseUsd: '5.00000000', deltaUsd: '0.50000000' });
    expect(reward({ paidUsd: '30', rewardBaseUsd: '5', rewardedUsd: '0.5' })).toEqual({
      baseUsd: '30.00000000',
      deltaUsd: '2.50000000',
    });
    // Nothing new, nothing to do.
    expect(reward({ paidUsd: '30', rewardBaseUsd: '30', rewardedUsd: '3' }).deltaUsd).toBe(
      '0.00000000',
    );
  });

  it('stops at the cap per referral', () => {
    const capped = { ...terms, maxRewardUsd: '2' };
    expect(reward({ terms: capped, paidUsd: '100' }).deltaUsd).toBe('2.00000000');
    expect(
      reward({ terms: capped, paidUsd: '200', rewardBaseUsd: '100', rewardedUsd: '2' }).deltaUsd,
    ).toBe('0.00000000');
  });

  it('a refund takes back the same share of the reward', () => {
    // 30 paid and rewarded with 3; 10 is refunded.
    expect(reward({ paidUsd: '20', rewardBaseUsd: '30', rewardedUsd: '3' })).toEqual({
      baseUsd: '20.00000000',
      deltaUsd: '-1.00000000',
    });
    // A refund below the threshold takes everything back.
    expect(reward({ paidUsd: '4', rewardBaseUsd: '30', rewardedUsd: '3' })).toEqual({
      baseUsd: '0.00000000',
      deltaUsd: '-3.00000000',
    });
  });

  it('a reward first covers what an earlier refund could not take back', () => {
    // Nothing owed: the whole reward is granted.
    expect(coverRewardDebt('2', '0')).toEqual({ grantUsd: '2.00000000', debtUsd: '0.00000000' });
    // 3 owed, 8 earned: 5 is granted and the debt is gone.
    expect(coverRewardDebt('8', '3')).toEqual({ grantUsd: '5.00000000', debtUsd: '0.00000000' });
    // 2 owed, 0.5 earned: nothing is granted and 1.5 is still owed.
    expect(coverRewardDebt('0.5', '2')).toEqual({ grantUsd: '0.00000000', debtUsd: '1.50000000' });
  });

  it('on the usage basis the base is the paid credit that was spent, never more than was paid', () => {
    const usage = { ...terms, basis: 'usage' as const };
    expect(reward({ terms: usage, paidUsd: '50', usageUsd: '12' })).toEqual({
      baseUsd: '12.00000000',
      deltaUsd: '1.20000000',
    });
    expect(reward({ terms: usage, paidUsd: '50', usageUsd: '80' }).baseUsd).toBe('50.00000000');
  });
});
