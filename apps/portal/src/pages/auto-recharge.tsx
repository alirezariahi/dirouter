/**
 * Auto-recharge and the low-balance alert (card 35.1): threshold, amount, gateway and the daily
 * limit, how the next recharge is paid, and what went wrong the last time.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type SyntheticEvent, useState } from 'react';

import { api } from '../lib/api';
import { date } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, Field, Notice } from '../lib/ui';

export interface AutoRecharge {
  enabled: boolean;
  thresholdUsd: string | null;
  amountUsd: string | null;
  provider: string | null;
  maxPerDay: number;
  mode: 'stored_method' | 'payment_link' | null;
  storedMethods: { provider: string; label: string | null }[];
  attemptsToday: number;
  lastFailureReason: string | null;
  pausedAt: string | null;
  pendingPayment: { paymentId: string; checkoutUrl: string } | null;
  lowBalanceAlertUsd: string | null;
}

/** `12.50000000` as the form shows it: `12.5`. */
const plain = (v: string | null, fallback: string) =>
  v === null ? fallback : v.replace(/\.?0+$/, '') || '0';

export function AutoRechargeCard({ providers }: { providers: string[] }) {
  const org = orgId();
  const settings = useQuery({
    queryKey: ['auto-recharge', org],
    queryFn: () => api<AutoRecharge>(`/orgs/${org}/wallet/auto-recharge`),
  });
  // The fields start from the saved settings, so the form appears once they have loaded.
  return settings.data ? <Form initial={settings.data} providers={providers} /> : null;
}

function Form({ initial, providers }: { initial: AutoRecharge; providers: string[] }) {
  const { t, lang } = useI18n();
  const org = orgId();
  const client = useQueryClient();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [threshold, setThreshold] = useState(plain(initial.thresholdUsd, '5'));
  const [amount, setAmount] = useState(plain(initial.amountUsd, '20'));
  const [provider, setProvider] = useState(initial.provider ?? providers[0] ?? '');
  const [maxPerDay, setMaxPerDay] = useState(String(initial.maxPerDay));
  const [alertAt, setAlertAt] = useState(plain(initial.lowBalanceAlertUsd, ''));
  const done = (data: AutoRecharge) => {
    client.setQueryData(['auto-recharge', org], data);
  };
  const save = useMutation({
    mutationFn: () =>
      api<AutoRecharge>(`/orgs/${org}/wallet/auto-recharge`, {
        method: 'PUT',
        body: {
          enabled,
          thresholdUsd: threshold,
          amountUsd: amount,
          provider,
          maxPerDay: Number(maxPerDay),
          lowBalanceAlertUsd: alertAt.trim() === '' ? null : alertAt.trim(),
        },
      }),
    onSuccess: done,
  });
  const forget = useMutation({
    mutationFn: (p: string) =>
      api<AutoRecharge>(`/orgs/${org}/wallet/stored-methods/${p}`, { method: 'DELETE' }),
    onSuccess: done,
  });
  const current = save.data ?? forget.data ?? initial;
  const stored = current.storedMethods.find((m) => m.provider === provider);
  return (
    <Card title={t.autoRecharge}>
      <p className="mb-3 text-sm text-stone-600">{t.autoRechargeHint}</p>
      {current.pausedAt && (
        <div className="mb-3">
          <Notice tone="error">
            {t.autoRechargePaused} ({date(current.pausedAt, lang)})
          </Notice>
        </div>
      )}
      {current.lastFailureReason && (
        <div className="mb-3">
          <Notice tone="error">
            {t.autoRechargeLastFailure}: {current.lastFailureReason}
          </Notice>
        </div>
      )}
      {current.pendingPayment && (
        <div className="mb-3">
          <Notice>
            {t.autoRechargeLinkReady}{' '}
            <a
              className="font-medium text-teal-700 underline"
              href={current.pendingPayment.checkoutUrl}
            >
              {t.pay}
            </a>
          </Notice>
        </div>
      )}
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e: SyntheticEvent<HTMLFormElement>) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              setEnabled(e.target.checked);
            }}
          />
          {t.autoRechargeEnable}
        </label>
        <Field
          label={t.autoRechargeThreshold}
          type="number"
          min="0"
          step="0.01"
          value={threshold}
          onChange={(e) => {
            setThreshold(e.target.value);
          }}
          dir="ltr"
          required
        />
        <Field
          label={t.autoRechargeAmount}
          type="number"
          min="0"
          step="0.01"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
          }}
          dir="ltr"
          required
        />
        <label className="block text-sm">
          <span className="mb-1 block text-stone-600">{t.autoRechargeProvider}</span>
          <select
            className="w-full rounded-md border border-stone-300 bg-white px-3 py-2 text-stone-900"
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
            }}
          >
            {providers.map((p) => (
              <option key={p} value={p}>
                {t.gateways[p] ?? p}
              </option>
            ))}
          </select>
        </label>
        <Field
          label={t.autoRechargeMaxPerDay}
          type="number"
          min="1"
          max="10"
          step="1"
          value={maxPerDay}
          onChange={(e) => {
            setMaxPerDay(e.target.value);
          }}
          dir="ltr"
          required
        />
        <p className="text-sm text-stone-600 sm:col-span-2">
          {stored ? (
            <>
              {t.autoRechargeStored}: <bdi dir="ltr">{stored.label ?? stored.provider}</bdi>{' '}
              <Button
                variant="quiet"
                className="ms-2 py-1"
                disabled={forget.isPending}
                onClick={() => {
                  forget.mutate(stored.provider);
                }}
              >
                {t.autoRechargeForget}
              </Button>
            </>
          ) : (
            t.autoRechargeByLink
          )}
        </p>
        <div className="sm:col-span-2">
          <Field
            label={t.lowBalanceAlert}
            type="number"
            min="0"
            step="0.01"
            value={alertAt}
            onChange={(e) => {
              setAlertAt(e.target.value);
            }}
            dir="ltr"
          />
        </div>
        <div className="flex items-center gap-3 sm:col-span-2">
          <Button type="submit" disabled={save.isPending || provider === ''}>
            {t.save}
          </Button>
          {save.isSuccess && <span className="text-sm text-teal-700">{t.saved}</span>}
          <span className="text-sm text-stone-500">
            {t.autoRechargeToday}: {current.attemptsToday}/{current.maxPerDay}
          </span>
        </div>
        {(save.error ?? forget.error) && (
          <div className="sm:col-span-2">
            <Notice tone="error">{(save.error ?? forget.error)?.message}</Notice>
          </div>
        )}
      </form>
    </Card>
  );
}
