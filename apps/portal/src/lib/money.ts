/**
 * Display currency (card 35.3): every amount in the portal is a USD figure from the API; a signed-in
 * workspace chooses to see it in dollars, tomans or rials (kept on the organization), a visitor of
 * the model market chooses in the browser. The conversion uses the rate in force and is for display
 * only: the wallet and its ledger stay in USD.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api, signedIn } from './api';
import { usd } from './format';
import { useI18n } from './i18n';
import { orgId } from './session';

export type Currency = 'USD' | 'IRT' | 'IRR';
export const CURRENCIES: readonly Currency[] = ['USD', 'IRT', 'IRR'];
export const CURRENCY_STORAGE = 'dirouter.portal.currency';

export interface PublicRate {
  irrPerUsd: string;
  tomanPerUsd: string;
  fetchedAt: string | null;
  /** The rate source has stopped answering; this is the last rate it gave. */
  stale: boolean;
}
interface CurrencyState {
  displayCurrency: Currency;
  rate: PublicRate | null;
}

const isCurrency = (value: unknown): value is Currency =>
  (CURRENCIES as readonly unknown[]).includes(value);

/** Units of the currency for one USD, or undefined when the amount can only be shown in USD. */
export function unitsPerUsd(currency: Currency, rate: PublicRate | null): number | undefined {
  if (currency === 'USD' || !rate) return undefined;
  const value = Number(currency === 'IRT' ? rate.tomanPerUsd : rate.irrPerUsd);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * A USD amount in the display currency. Tomans and rials are whole numbers once they are large;
 * a tiny price (a fraction of a toman per request) keeps enough decimals to stay readable.
 */
export function formatMoney(
  value: string | null | undefined,
  currency: Currency,
  rate: PublicRate | null,
  lang: 'fa' | 'en',
  minDecimals = 2,
): string {
  const perUsd = unitsPerUsd(currency, rate);
  if (value === null || value === undefined || perUsd === undefined) return usd(value, minDecimals);
  const amount = Number(value) * perUsd;
  const size = Math.abs(amount);
  const text = amount.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US', {
    maximumFractionDigits: size >= 100 ? 0 : size >= 1 ? 2 : 4,
  });
  const unit =
    currency === 'IRT' ? (lang === 'fa' ? 'تومان' : 'Toman') : lang === 'fa' ? 'ریال' : 'Rial';
  return `${text} ${unit}`;
}

export function useMoney() {
  const { lang } = useI18n();
  const client = useQueryClient();
  const org = signedIn() ? orgId() : '';
  const key = ['currency', org || 'visitor'];
  const state = useQuery({
    queryKey: key,
    queryFn: async (): Promise<CurrencyState> => {
      if (org) return api<CurrencyState>(`/orgs/${org}/wallet/currency`);
      const { rate } = await api<{ rate: PublicRate | null }>('/portal/fx-rate');
      const saved = localStorage.getItem(CURRENCY_STORAGE);
      return { displayCurrency: isCurrency(saved) ? saved : 'USD', rate };
    },
    staleTime: 60_000,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (displayCurrency: Currency): Promise<CurrencyState> => {
      if (org)
        return api<CurrencyState>(`/orgs/${org}/wallet/currency`, {
          method: 'PUT',
          body: { displayCurrency },
        });
      localStorage.setItem(CURRENCY_STORAGE, displayCurrency);
      return { displayCurrency, rate: state.data?.rate ?? null };
    },
    onSuccess: (data) => {
      client.setQueryData(key, data);
    },
  });
  const rate = state.data?.rate ?? null;
  // Without a rate nothing can be converted, so the choice falls back to dollars.
  const currency: Currency = rate ? (state.data?.displayCurrency ?? 'USD') : 'USD';
  return {
    currency,
    rate,
    /** Whether a choice can be offered at all. */
    available: rate !== null,
    setCurrency: (c: Currency) => {
      change.mutate(c);
    },
    money: (value: string | null | undefined, minDecimals = 2) =>
      formatMoney(value, currency, rate, lang, minDecimals),
  };
}

export const isDisplayCurrency = isCurrency;
