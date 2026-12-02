/**
 * Coupons and referrals (card 35.5), shown on the packages page: discount coupons for top-ups
 * with their limits and uses, the referral terms, and every referral with what it has earned.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  cellClass,
  DataTable,
  inputClass,
  Money,
  Notice,
  numClass,
  rowClass,
  Status,
} from '../../components/billing/common';
import { Section } from '../../components/s2/common';
import { Button } from '../../components/ui/button';
import { Field, FormError } from '../../components/ui/field';
import { ErrorState, Loading } from '../../components/ui/states';
import { api } from '../../lib/api';
import { trimUsd, useBillingAccess } from '../../lib/billing';
import { formatDate } from '../../lib/date';
import { errorMessage, fieldError } from '../../lib/errors';
import type { SubmitEvent } from '../../lib/form';
import { useFormat } from '../../lib/s2-format';

interface Coupon {
  id: string;
  code: string;
  kind: 'percent' | 'amount';
  percent: string | null;
  amountUsd: string | null;
  maxDiscountUsd: string | null;
  minTopupUsd: string;
  maxRedemptions: number | null;
  perOrganization: number;
  redemptions: number;
  expiresAt: string | null;
  active: boolean;
  usable: boolean;
}

const EMPTY_COUPON = {
  code: '',
  kind: 'percent' as 'percent' | 'amount',
  value: '',
  maxDiscountUsd: '',
  minTopupUsd: '',
  maxRedemptions: '',
  expiresOn: '',
};

export function CouponsSection() {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const qc = useQueryClient();
  const { orgId, write } = useBillingAccess();
  const base = `/orgs/${orgId}/billing`;
  const refresh = () => qc.invalidateQueries({ queryKey: ['billing', orgId] });
  const coupons = useQuery({
    queryKey: ['billing', orgId, 'coupons'],
    queryFn: () => api<Coupon[]>(`${base}/coupons`),
    enabled: Boolean(orgId),
  });
  const [draft, setDraft] = useState(EMPTY_COUPON);
  const create = useMutation({
    mutationFn: () =>
      api<Coupon>(`${base}/coupons`, {
        method: 'POST',
        body: {
          code: draft.code.trim(),
          kind: draft.kind,
          ...(draft.kind === 'percent'
            ? { percent: draft.value.trim() }
            : { amountUsd: draft.value.trim() }),
          ...(draft.kind === 'percent' && draft.maxDiscountUsd.trim()
            ? { maxDiscountUsd: draft.maxDiscountUsd.trim() }
            : {}),
          ...(draft.minTopupUsd.trim() ? { minTopupUsd: draft.minTopupUsd.trim() } : {}),
          ...(draft.maxRedemptions.trim() ? { maxRedemptions: Number(draft.maxRedemptions) } : {}),
          // The coupon is valid through the chosen day (UTC).
          ...(draft.expiresOn ? { expiresAt: `${draft.expiresOn}T23:59:59.000Z` } : {}),
        },
      }),
    onSuccess: async () => {
      setDraft(EMPTY_COUPON);
      await refresh();
    },
  });
  const toggle = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api<Coupon>(`${base}/coupons/${id}`, { method: 'PATCH', body: { active } }),
    onSuccess: refresh,
  });
  const list = coupons.data ?? [];
  return (
    <Section title={t('billing.coupons.title')} help={t('billing.coupons.help')}>
      <FormError message={toggle.error ? errorMessage(toggle.error, t) : undefined} />
      {coupons.isError ? (
        <ErrorState error={coupons.error} onRetry={() => void coupons.refetch()} />
      ) : coupons.isPending ? (
        <Loading />
      ) : list.length === 0 ? (
        <p className="text-sm text-muted">{t('billing.coupons.none')}</p>
      ) : (
        <DataTable
          testId="coupon-table"
          minWidth={860}
          caption={t('billing.coupons.title')}
          columns={[
            { key: 'code', label: t('billing.coupons.col.code') },
            { key: 'discount', label: t('billing.coupons.col.discount') },
            { key: 'min', label: t('billing.coupons.col.min'), numeric: true },
            { key: 'used', label: t('billing.coupons.col.used'), numeric: true },
            { key: 'expires', label: t('billing.coupons.col.expires') },
            { key: 'state', label: t('billing.coupons.col.state') },
          ]}
        >
          {list.map((c) => (
            <tr key={c.id} className={rowClass} data-testid="coupon-row">
              <td className={`${cellClass} font-medium`}>
                <bdi dir="ltr">{c.code}</bdi>
              </td>
              <td className={cellClass}>
                {c.kind === 'percent' ? (
                  <>
                    <bdi dir="ltr">{trimUsd(c.percent ?? '0')}%</bdi>
                    {c.maxDiscountUsd ? (
                      <span className="text-xs text-muted">
                        {' '}
                        {t('billing.coupons.upTo')} <Money value={c.maxDiscountUsd} />
                      </span>
                    ) : null}
                  </>
                ) : (
                  <Money value={c.amountUsd ?? '0'} />
                )}
              </td>
              <td className={numClass}>
                <Money value={c.minTopupUsd} />
              </td>
              <td className={numClass}>
                <bdi dir="ltr">
                  {c.redemptions} / {c.maxRedemptions ?? '∞'}
                </bdi>
              </td>
              <td className={`${cellClass} whitespace-nowrap`}>
                {c.expiresAt
                  ? formatDate(c.expiresAt, { calendar: settings.calendar, lang: settings.lang })
                  : t('billing.coupons.never')}
              </td>
              <td className={cellClass}>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={c.active}
                    disabled={!write || toggle.isPending}
                    aria-label={t('billing.coupons.activeOf', { code: c.code })}
                    onChange={(e) => {
                      toggle.mutate({ id: c.id, active: e.target.checked });
                    }}
                  />
                  <Status
                    tone={c.usable ? 'good' : 'muted'}
                    label={t(c.usable ? 'billing.coupons.usable' : 'billing.coupons.unusable')}
                  />
                </label>
              </td>
            </tr>
          ))}
        </DataTable>
      )}
      <form
        onSubmit={(event: SubmitEvent) => {
          event.preventDefault();
          create.mutate();
        }}
        aria-label={t('billing.coupons.create')}
        className="flex flex-col gap-2 border-t border-border pt-4"
      >
        <h3 className="text-sm font-medium">{t('billing.coupons.create')}</h3>
        <fieldset disabled={!write || create.isPending} className="flex flex-wrap items-end gap-3">
          <Field
            label={t('billing.coupons.code')}
            name="couponCode"
            required
            dir="ltr"
            maxLength={40}
            value={draft.code}
            onChange={(e) => {
              setDraft({ ...draft, code: e.target.value });
            }}
            error={fieldError(create.error, 'code')}
          />
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-[13px] font-medium text-fg-2">{t('billing.coupons.kind')}</span>
            <select
              className={inputClass}
              value={draft.kind}
              onChange={(e) => {
                setDraft({ ...draft, kind: e.target.value === 'amount' ? 'amount' : 'percent' });
              }}
            >
              <option value="percent">{t('billing.coupons.percent')}</option>
              <option value="amount">{t('billing.coupons.amount')}</option>
            </select>
          </label>
          <Field
            label={t(
              draft.kind === 'percent'
                ? 'billing.coupons.percentValue'
                : 'billing.coupons.amountValue',
            )}
            name="couponValue"
            required
            dir="ltr"
            inputMode="decimal"
            className="w-28"
            value={draft.value}
            onChange={(e) => {
              setDraft({ ...draft, value: e.target.value });
            }}
            error={fieldError(create.error, draft.kind === 'percent' ? 'percent' : 'amountUsd')}
          />
          {draft.kind === 'percent' ? (
            <Field
              label={t('billing.coupons.maxDiscount')}
              name="couponMaxDiscount"
              dir="ltr"
              inputMode="decimal"
              className="w-28"
              value={draft.maxDiscountUsd}
              onChange={(e) => {
                setDraft({ ...draft, maxDiscountUsd: e.target.value });
              }}
            />
          ) : null}
          <Field
            label={t('billing.coupons.minTopup')}
            name="couponMinTopup"
            dir="ltr"
            inputMode="decimal"
            className="w-28"
            value={draft.minTopupUsd}
            onChange={(e) => {
              setDraft({ ...draft, minTopupUsd: e.target.value });
            }}
          />
          <Field
            label={t('billing.coupons.maxUses')}
            name="couponMaxUses"
            type="number"
            min={1}
            dir="ltr"
            className="w-28"
            value={draft.maxRedemptions}
            onChange={(e) => {
              setDraft({ ...draft, maxRedemptions: e.target.value });
            }}
          />
          <Field
            label={t('billing.coupons.expiresOn')}
            name="couponExpires"
            type="date"
            dir="ltr"
            value={draft.expiresOn}
            onChange={(e) => {
              setDraft({ ...draft, expiresOn: e.target.value });
            }}
          />
          <Button type="submit">{t('billing.coupons.add')}</Button>
        </fieldset>
        <FormError message={create.error ? errorMessage(create.error, t) : undefined} />
      </form>
    </Section>
  );
}

interface ReferralTerms {
  enabled: boolean;
  basis: 'topup' | 'usage';
  rewardPercent: string;
  minTopupUsd: string;
  maxRewardUsd: string;
  rewardValidDays: number;
}
interface Referral {
  id: string;
  referrerName: string;
  referredName: string;
  status: string;
  blockedReason: string | null;
  rewardBaseUsd: string;
  rewardedUsd: string;
  createdAt: string;
}

export function ReferralsSection() {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const qc = useQueryClient();
  const { orgId, write } = useBillingAccess();
  const base = `/orgs/${orgId}/billing`;
  const refresh = () => qc.invalidateQueries({ queryKey: ['billing', orgId] });
  const stored = useQuery({
    queryKey: ['billing', orgId, 'settings'],
    queryFn: () => api<{ referral: ReferralTerms }>(`${base}/settings`),
    enabled: Boolean(orgId),
  });
  const referrals = useQuery({
    queryKey: ['billing', orgId, 'referrals'],
    queryFn: () => api<Referral[]>(`${base}/referrals`),
    enabled: Boolean(orgId),
  });
  const [edited, setEdited] = useState<ReferralTerms>();
  const terms = edited ?? stored.data?.referral;
  const [message, setMessage] = useState<string>();
  const save = useMutation({
    mutationFn: (referral: ReferralTerms) =>
      // Only this section is sent; the API keeps every other setting as it is.
      api(`${base}/settings`, { method: 'PUT', body: { referral } }),
    onSuccess: async () => {
      setMessage(t('billing.referrals.saved'));
      await refresh();
    },
  });
  const settle = useMutation({
    mutationFn: () =>
      api<{ grantedUsd: string; takenBackUsd: string }>(`${base}/referrals/settle`, {
        method: 'POST',
      }),
    onSuccess: async (result) => {
      setMessage(
        t('billing.referrals.settled', {
          granted: trimUsd(result.grantedUsd),
          taken: trimUsd(result.takenBackUsd),
        }),
      );
      await refresh();
    },
  });
  const list = referrals.data ?? [];
  const tone = (status: string) =>
    status === 'qualified' ? 'good' : status === 'blocked' ? 'danger' : 'muted';
  return (
    <Section title={t('billing.referrals.title')} help={t('billing.referrals.help')}>
      {terms ? (
        <form
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            setMessage(undefined);
            save.mutate(terms);
          }}
          aria-label={t('billing.referrals.terms')}
          className="flex flex-col gap-2"
        >
          <fieldset disabled={!write || save.isPending} className="flex flex-wrap items-end gap-3">
            <label className="flex h-10 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={terms.enabled}
                onChange={(e) => {
                  setEdited({ ...terms, enabled: e.target.checked });
                }}
              />
              {t('billing.referrals.enabled')}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="text-[13px] font-medium text-fg-2">
                {t('billing.referrals.basis')}
              </span>
              <select
                className={inputClass}
                value={terms.basis}
                onChange={(e) => {
                  setEdited({ ...terms, basis: e.target.value === 'usage' ? 'usage' : 'topup' });
                }}
              >
                <option value="topup">{t('billing.referrals.basisTopup')}</option>
                <option value="usage">{t('billing.referrals.basisUsage')}</option>
              </select>
            </label>
            <Field
              label={t('billing.referrals.percent')}
              name="referralPercent"
              required
              dir="ltr"
              inputMode="decimal"
              className="w-28"
              value={terms.rewardPercent}
              onChange={(e) => {
                setEdited({ ...terms, rewardPercent: e.target.value });
              }}
            />
            <Field
              label={t('billing.referrals.minTopup')}
              name="referralMinTopup"
              required
              dir="ltr"
              inputMode="decimal"
              className="w-28"
              value={terms.minTopupUsd}
              onChange={(e) => {
                setEdited({ ...terms, minTopupUsd: e.target.value });
              }}
            />
            <Field
              label={t('billing.referrals.maxReward')}
              name="referralMaxReward"
              required
              dir="ltr"
              inputMode="decimal"
              className="w-28"
              value={terms.maxRewardUsd}
              onChange={(e) => {
                setEdited({ ...terms, maxRewardUsd: e.target.value });
              }}
            />
            <Field
              label={t('billing.referrals.validDays')}
              name="referralValidDays"
              required
              type="number"
              min={0}
              dir="ltr"
              className="w-28"
              value={String(terms.rewardValidDays)}
              onChange={(e) => {
                setEdited({ ...terms, rewardValidDays: Number(e.target.value) });
              }}
            />
            <Button type="submit">{t('billing.referrals.save')}</Button>
            <Button
              variant="outline"
              disabled={!write || settle.isPending}
              onClick={() => {
                setMessage(undefined);
                settle.mutate();
              }}
            >
              {t('billing.referrals.settle')}
            </Button>
          </fieldset>
          <FormError
            message={
              save.error
                ? errorMessage(save.error, t)
                : settle.error
                  ? errorMessage(settle.error, t)
                  : undefined
            }
          />
          {message ? <Notice tone="good">{message}</Notice> : null}
        </form>
      ) : stored.isError ? (
        <ErrorState error={stored.error} onRetry={() => void stored.refetch()} />
      ) : (
        <Loading />
      )}
      {referrals.isError ? (
        <ErrorState error={referrals.error} onRetry={() => void referrals.refetch()} />
      ) : referrals.isPending ? (
        <Loading />
      ) : list.length === 0 ? (
        <p className="text-sm text-muted">{t('billing.referrals.none')}</p>
      ) : (
        <DataTable
          testId="referral-table"
          caption={t('billing.referrals.title')}
          columns={[
            { key: 'when', label: t('billing.referrals.col.when') },
            { key: 'referrer', label: t('billing.referrals.col.referrer') },
            { key: 'referred', label: t('billing.referrals.col.referred') },
            { key: 'base', label: t('billing.referrals.col.base'), numeric: true },
            { key: 'reward', label: t('billing.referrals.col.reward'), numeric: true },
            { key: 'state', label: t('billing.referrals.col.state') },
          ]}
        >
          {list.map((r) => (
            <tr key={r.id} className={rowClass} data-testid="referral-row">
              <td className={`${cellClass} whitespace-nowrap`}>
                {formatDate(r.createdAt, { calendar: settings.calendar, lang: settings.lang })}
              </td>
              <td className={cellClass}>{r.referrerName}</td>
              <td className={cellClass}>{r.referredName}</td>
              <td className={numClass}>
                <Money value={r.rewardBaseUsd} />
              </td>
              <td className={numClass}>
                <Money value={r.rewardedUsd} />
              </td>
              <td className={cellClass}>
                <Status
                  tone={tone(r.status)}
                  label={t(`billing.referrals.status.${r.status}`, { defaultValue: r.status })}
                />
                {r.blockedReason ? <p className="text-xs text-muted">{r.blockedReason}</p> : null}
              </td>
            </tr>
          ))}
        </DataTable>
      )}
    </Section>
  );
}
