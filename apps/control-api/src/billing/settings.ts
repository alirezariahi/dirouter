/**
 * Operator billing settings (card 19.2, extended by 19.4): stored as one JSON row and read on every
 * use, so a change applies at once without a deploy.
 */
import { z } from 'zod';

import { PAYMENT_PROVIDERS } from './payments/providers.js';

const Decimal = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,8})?$/, 'a non-negative decimal with at most 8 decimals');

export const BillingSettings = z.object({
  /** Units of each currency per USD, e.g. `{ "IRR": "1050000" }`. USD is always 1. */
  exchangeRates: z.record(z.string().regex(/^[A-Z]{3}$/), Decimal).default({}),
  topup: z
    .object({ minUsd: Decimal.default('1'), maxUsd: Decimal.default('1000') })
    .default({ minUsd: '1', maxUsd: '1000' }),
  /**
   * Which rial rate is in force (card 35.3). `manual` uses `exchangeRates.IRR` as typed (the manual
   * override); `auto` uses the newest rate of the automatic source plus `marginPercent`, and warns
   * once that rate is older than `staleAfterMinutes`.
   */
  fx: z
    .object({
      source: z.enum(['manual', 'auto']).default('manual'),
      marginPercent: z
        .string()
        .trim()
        .regex(/^\d{1,2}(\.\d{1,2})?$/, 'a percentage below 100 with at most 2 decimals')
        .default('0'),
      staleAfterMinutes: z.int().min(1).max(10_080).default(120),
    })
    .default({ source: 'manual', marginPercent: '0', staleAfterMinutes: 120 }),
  /** Payment providers offered to customers (each also needs its credentials in env). */
  providers: z.array(z.enum(PAYMENT_PROVIDERS)).default([]),
  /** Self-service portal (card 19.5). */
  portal: z
    .object({
      /** Anyone may sign up; off by default so an install never opens itself by surprise. */
      signupEnabled: z.boolean().default(false),
      /** Credit given to every new self-service organization (from the promo account). */
      welcomeCreditUsd: Decimal.default('0'),
    })
    .default({ signupEnabled: false, welcomeCreditUsd: '0' }),
  /**
   * Referral rewards (card 35.5): a share of what a referred organization really pays (`topup`)
   * or of the paid credit it spends (`usage`), given to the referrer as credit that cannot be
   * withdrawn. Off by default.
   */
  referral: z
    .object({
      enabled: z.boolean().default(false),
      basis: z.enum(['topup', 'usage']).default('topup'),
      rewardPercent: z
        .string()
        .trim()
        .regex(/^\d{1,2}(\.\d{1,2})?$|^100$/, 'a percentage up to 100 with at most 2 decimals')
        .default('10'),
      /** Real money the referred organization must have paid before anything is rewarded. */
      minTopupUsd: Decimal.default('5'),
      /** Most one referral can earn; 0 means no cap. */
      maxRewardUsd: Decimal.default('0'),
      /** Days a reward stays valid; 0 means it never expires. */
      rewardValidDays: z.int().min(0).max(3_650).default(0),
    })
    .default({
      enabled: false,
      basis: 'topup',
      rewardPercent: '10',
      minTopupUsd: '5',
      maxRewardUsd: '0',
      rewardValidDays: 0,
    }),
  /** Refunds of unspent credit (card 35.7). */
  refunds: z
    .object({
      /** Days after a payment in which the customer may ask for a refund; 0 turns asking off. */
      requestWindowDays: z.int().min(0).max(3_650).default(30),
      /**
       * Days after a payment in which a request is carried out at once, without the operator,
       * when the payment provider can refund. 0 means every request waits for the operator.
       */
      autoWindowDays: z.int().min(0).max(3_650).default(0),
    })
    .default({ requestWindowDays: 30, autoWindowDays: 0 }),
  /**
   * Invoice tax (card 26.1). Charges include VAT: each invoice splits what the customer paid for
   * services into net + VAT at this rate, as of the day it is issued. 0 (the default) means no VAT.
   */
  tax: z
    .object({
      vatPercent: z
        .string()
        .trim()
        .regex(/^\d{1,2}(\.\d{1,2})?$/, 'a percentage below 100 with at most 2 decimals')
        .default('0'),
    })
    .default({ vatPercent: '0' }),
});
export type BillingSettings = z.infer<typeof BillingSettings>;
export type BillingSettingsInput = z.input<typeof BillingSettings>;
