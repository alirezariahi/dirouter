/** Shapes the billing API returns and the pure rules the billing pages apply to them. */
import { useQuery } from '@tanstack/react-query';

import { api } from '../../lib/api';

export interface CustomerWallet {
  organizationId: string;
  name: string;
  slug: string;
  prepaid: boolean;
  walletId: string | null;
  balanceUsd: string;
  /** Price group (card 25.2); null for list price. */
  customerGroupId?: string | null;
}

/** Every customer organization with its balance (shared by several billing pages). */
export function useCustomers(orgId: string) {
  return useQuery({
    queryKey: ['billing', orgId, 'wallets'],
    queryFn: () => api<CustomerWallet[]>(`/orgs/${orgId}/billing/wallets`),
    enabled: Boolean(orgId),
  });
}

// ───────────── Gift codes ─────────────

export interface Batch {
  id: string;
  name: string;
  kind: 'gift' | 'recharge';
  amountUsd: string;
  maxRedemptions: number;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  codes: number;
  redemptions: number;
  creditedUsd: string;
}

export function batchState(b: Batch, now = Date.now()): 'active' | 'revoked' | 'expired' {
  if (b.revokedAt) return 'revoked';
  if (b.expiresAt && new Date(b.expiresAt).getTime() <= now) return 'expired';
  return 'active';
}

export const CODE_HEADER = [
  'code',
  'batch_id',
  'batch',
  'kind',
  'amount_usd',
  'max_redemptions',
  'expires_at',
] as const;

/** The created codes as CSV rows: one line per code with what it is worth. */
export function codeRows(batch: Batch, codes: readonly string[]) {
  return codes.map((code) => [
    code,
    batch.id,
    batch.name,
    batch.kind,
    batch.amountUsd,
    String(batch.maxRedemptions),
    batch.expiresAt ?? '',
  ]);
}

// ───────────── Gateway settings ─────────────

export const PROVIDERS = ['zarinpal', 'zibal', 'nextpay', 'vandar', 'stripe'] as const;
/** Gateways that charge rials and so need an IRR rate (card 35.4). */
export const RIAL_PROVIDERS: readonly string[] = ['zarinpal', 'zibal', 'nextpay', 'vandar'];
export type Provider = (typeof PROVIDERS)[number];
const DECIMAL = /^\d{1,10}(\.\d{1,8})?$/;
const CURRENCY = /^[A-Z]{3}$/;

/** Which rial rate is in force (card 35.3); the numbers are text while they are being edited. */
export interface FxDraft {
  source: 'manual' | 'auto';
  marginPercent: string;
  staleAfterMinutes: string;
}
export interface BillingSettings {
  exchangeRates: Record<string, string>;
  topup: { minUsd: string; maxUsd: string };
  providers: Provider[];
  portal: { signupEnabled: boolean; welcomeCreditUsd: string };
  /** Absent on an API older than card 35.3. */
  fx?: { source: 'manual' | 'auto'; marginPercent: string; staleAfterMinutes: number };
  /** Invoice tax (card 26.1); not edited on this page, sent back as it came. */
  tax?: { vatPercent: string };
  available: Provider[];
}
export interface SettingsDraft {
  providers: Provider[];
  rates: { currency: string; rate: string }[];
  minUsd: string;
  maxUsd: string;
  signupEnabled: boolean;
  welcomeCreditUsd: string;
  fx?: FxDraft | undefined;
  tax?: BillingSettings['tax'];
}

export const draftOf = (s: BillingSettings): SettingsDraft => ({
  providers: s.providers,
  rates: Object.entries(s.exchangeRates).map(([currency, rate]) => ({ currency, rate })),
  minUsd: s.topup.minUsd,
  maxUsd: s.topup.maxUsd,
  signupEnabled: s.portal.signupEnabled,
  welcomeCreditUsd: s.portal.welcomeCreditUsd,
  ...(s.fx
    ? { fx: { ...s.fx, staleAfterMinutes: String(s.fx.staleAfterMinutes) } satisfies FxDraft }
    : {}),
  // The settings are one record: what this page does not edit must go back unchanged.
  ...(s.tax ? { tax: s.tax } : {}),
});

export type SettingsProblem =
  'currency' | 'rate' | 'amount' | 'limits' | 'irr' | 'margin' | 'stale';

/** The PUT body, or the first thing the API (or Zarinpal) would refuse it for. */
export function settingsBody(
  draft: SettingsDraft,
): { body: Omit<BillingSettings, 'available'> } | { problem: SettingsProblem } {
  const rates: Record<string, string> = {};
  for (const r of draft.rates) {
    const currency = r.currency.trim().toUpperCase();
    const rate = r.rate.trim();
    if (!currency && !rate) continue;
    if (!CURRENCY.test(currency)) return { problem: 'currency' };
    if (!DECIMAL.test(rate) || Number(rate) <= 0) return { problem: 'rate' };
    rates[currency] = rate;
  }
  const minUsd = draft.minUsd.trim();
  const maxUsd = draft.maxUsd.trim();
  const welcomeCreditUsd = draft.welcomeCreditUsd.trim();
  if (![minUsd, maxUsd, welcomeCreditUsd].every((v) => DECIMAL.test(v)))
    return { problem: 'amount' };
  if (Number(minUsd) > Number(maxUsd)) return { problem: 'limits' };
  if (draft.providers.some((p) => RIAL_PROVIDERS.includes(p)) && !rates.IRR)
    return { problem: 'irr' };
  let fx: BillingSettings['fx'];
  if (draft.fx) {
    const marginPercent = draft.fx.marginPercent.trim();
    const staleAfterMinutes = Number(draft.fx.staleAfterMinutes.trim());
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(marginPercent)) return { problem: 'margin' };
    if (!Number.isInteger(staleAfterMinutes) || staleAfterMinutes < 1 || staleAfterMinutes > 10_080)
      return { problem: 'stale' };
    fx = { source: draft.fx.source, marginPercent, staleAfterMinutes };
  }
  return {
    body: {
      exchangeRates: rates,
      topup: { minUsd, maxUsd },
      providers: draft.providers,
      portal: { signupEnabled: draft.signupEnabled, welcomeCreditUsd },
      ...(fx ? { fx } : {}),
      ...(draft.tax ? { tax: draft.tax } : {}),
    },
  };
}
