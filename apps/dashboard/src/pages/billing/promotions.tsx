/**
 * Packages and gift credit (card 35.2): credit packages on sale (price, bonus, validity, allowed
 * models) and gift credit with an expiry date for one customer, with that customer's grants.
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
import { idempotencyKey, trimUsd, useBillingAccess } from '../../lib/billing';
import { formatDate } from '../../lib/date';
import { errorMessage, fieldError } from '../../lib/errors';
import type { SubmitEvent } from '../../lib/form';
import { listOf, useFormat } from '../../lib/s2-format';
import { CouponsSection, ReferralsSection } from './growth-sections';

interface Package {
  id: string;
  name: string;
  priceUsd: string;
  bonusPercent: string;
  creditUsd: string;
  validityDays: number;
  allowedModels: string[];
  active: boolean;
}
interface Grant {
  id: string;
  source: string;
  amountUsd: string;
  remainingUsd: string;
  allowedModels: string[];
  expiresAt: string | null;
  expired: boolean;
}
interface Customer {
  organizationId: string;
  name: string;
}
interface ModelOption {
  id: string;
  slug: string;
}

const EMPTY_PACKAGE = { name: '', priceUsd: '', bonusPercent: '0', validityDays: '30' };
const EMPTY_GRANT = { amountUsd: '', validDays: '30', reason: '' };

/** Checkbox list of the platform's models; nothing ticked means every model. */
function ModelPicker({
  legend,
  models,
  value,
  onChange,
}: {
  legend: string;
  models: ModelOption[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <fieldset className="flex flex-col gap-1.5 text-sm">
      <legend className="text-[13px] font-medium text-fg-2">{legend}</legend>
      <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
        {models.map((m) => (
          <label key={m.id} className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={value.includes(m.id)}
              onChange={(e) => {
                onChange(e.target.checked ? [...value, m.id] : value.filter((id) => id !== m.id));
              }}
            />
            <bdi dir="ltr">{m.slug}</bdi>
          </label>
        ))}
      </div>
      <span className="text-xs text-muted">{t('billing.packages.modelsHint')}</span>
    </fieldset>
  );
}

export default function PromotionsPage() {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const qc = useQueryClient();
  const { orgId, write } = useBillingAccess();
  const base = `/orgs/${orgId}/billing`;
  const refresh = () => qc.invalidateQueries({ queryKey: ['billing', orgId] });
  const date = (value: string) =>
    formatDate(value, { calendar: settings.calendar, lang: settings.lang });

  const models = useQuery({
    queryKey: ['billing', orgId, 'platform-models'],
    queryFn: () => api<unknown>(`/orgs/${orgId}/models`),
    enabled: Boolean(orgId),
  });
  const modelList = listOf<ModelOption>(models.data);
  const slug = (id: string) => modelList.find((m) => m.id === id)?.slug ?? id;
  const modelNames = (ids: string[]) =>
    ids.length === 0 ? t('billing.packages.allModels') : ids.map(slug).join(', ');

  // ───────────── Packages ─────────────
  const packages = useQuery({
    queryKey: ['billing', orgId, 'packages'],
    queryFn: () => api<Package[]>(`${base}/packages`),
    enabled: Boolean(orgId),
  });
  const [draft, setDraft] = useState(EMPTY_PACKAGE);
  const [draftModels, setDraftModels] = useState<string[]>([]);
  const createPackage = useMutation({
    mutationFn: () =>
      api<Package>(`${base}/packages`, {
        method: 'POST',
        body: {
          name: draft.name.trim(),
          priceUsd: draft.priceUsd.trim(),
          bonusPercent: draft.bonusPercent.trim() || '0',
          validityDays: Number(draft.validityDays),
          allowedModels: draftModels,
        },
      }),
    onSuccess: async () => {
      setDraft(EMPTY_PACKAGE);
      setDraftModels([]);
      await refresh();
    },
  });
  const updatePackage = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api<Package>(`${base}/packages/${id}`, { method: 'PATCH', body: { active } }),
    onSuccess: refresh,
  });

  // ───────────── Gift credit ─────────────
  const customers = useQuery({
    queryKey: ['billing', orgId, 'wallets'],
    queryFn: () => api<Customer[]>(`${base}/wallets`),
    enabled: Boolean(orgId),
  });
  const [customer, setCustomer] = useState('');
  const [gift, setGift] = useState(EMPTY_GRANT);
  const [giftModels, setGiftModels] = useState<string[]>([]);
  const [key, setKey] = useState(idempotencyKey);
  const [message, setMessage] = useState<string>();
  const grants = useQuery({
    queryKey: ['billing', orgId, 'grants', customer],
    queryFn: () => api<Grant[]>(`${base}/wallets/${customer}/grants?all=true`),
    enabled: Boolean(orgId) && customer !== '',
  });
  const give = useMutation({
    mutationFn: () =>
      api<{ transactionId: string; created: boolean }>(`${base}/wallets/${customer}/grants`, {
        method: 'POST',
        body: {
          amountUsd: gift.amountUsd.trim(),
          validDays: Number(gift.validDays),
          reason: gift.reason.trim(),
          idempotencyKey: key,
          ...(giftModels.length > 0 ? { allowedModels: giftModels } : {}),
        },
      }),
    onSuccess: async (result) => {
      setMessage(
        t(result.created ? 'billing.grants.done' : 'billing.grants.duplicate', {
          id: result.transactionId,
        }),
      );
      setGift(EMPTY_GRANT);
      setGiftModels([]);
      setKey(idempotencyKey());
      await refresh();
    },
  });
  const settle = useMutation({
    mutationFn: () =>
      api<{ expired: number; expiredUsd: string }>(`${base}/grants/expire`, { method: 'POST' }),
    onSuccess: async (result) => {
      setMessage(
        t('billing.grants.settled', { n: result.expired, usd: trimUsd(result.expiredUsd) }),
      );
      await refresh();
    },
  });

  const list = packages.data ?? [];
  const grantList = grants.data ?? [];
  return (
    <div className="flex flex-col gap-6">
      <Section title={t('billing.packages.title')} help={t('billing.packages.help')}>
        <FormError
          message={updatePackage.error ? errorMessage(updatePackage.error, t) : undefined}
        />
        {packages.isError ? (
          <ErrorState error={packages.error} onRetry={() => void packages.refetch()} />
        ) : packages.isPending ? (
          <Loading />
        ) : list.length === 0 ? (
          <p className="text-sm text-muted">{t('billing.packages.none')}</p>
        ) : (
          <DataTable
            testId="package-table"
            minWidth={860}
            caption={t('billing.packages.title')}
            columns={[
              { key: 'name', label: t('billing.packages.col.name') },
              { key: 'price', label: t('billing.packages.col.price'), numeric: true },
              { key: 'bonus', label: t('billing.packages.col.bonus'), numeric: true },
              { key: 'credit', label: t('billing.packages.col.credit'), numeric: true },
              { key: 'days', label: t('billing.packages.col.days') },
              { key: 'models', label: t('billing.packages.col.models') },
              { key: 'state', label: t('billing.packages.col.state') },
            ]}
          >
            {list.map((p) => (
              <tr key={p.id} className={rowClass} data-testid="package-row">
                <td className={`${cellClass} font-medium`}>{p.name}</td>
                <td className={numClass}>
                  <Money value={p.priceUsd} />
                </td>
                <td className={numClass}>
                  <bdi dir="ltr">{trimUsd(p.bonusPercent)}%</bdi>
                </td>
                <td className={numClass}>
                  <Money value={p.creditUsd} />
                </td>
                <td className={cellClass}>
                  {t('billing.packages.daysValue', { n: p.validityDays })}
                </td>
                <td className={cellClass}>{modelNames(p.allowedModels)}</td>
                <td className={cellClass}>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={p.active}
                      disabled={!write || updatePackage.isPending}
                      aria-label={t('billing.packages.sellOf', { name: p.name })}
                      onChange={(e) => {
                        updatePackage.mutate({ id: p.id, active: e.target.checked });
                      }}
                    />
                    <span aria-hidden>
                      {t(p.active ? 'billing.packages.onSale' : 'billing.packages.hidden')}
                    </span>
                  </label>
                </td>
              </tr>
            ))}
          </DataTable>
        )}
        <form
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            createPackage.mutate();
          }}
          aria-label={t('billing.packages.create')}
          className="flex flex-col gap-3 border-t border-border pt-4"
        >
          <h3 className="text-sm font-medium">{t('billing.packages.create')}</h3>
          <fieldset disabled={!write || createPackage.isPending} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <Field
                label={t('billing.packages.name')}
                name="packageName"
                required
                maxLength={100}
                value={draft.name}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                }}
                error={fieldError(createPackage.error, 'name')}
              />
              <Field
                label={t('billing.packages.price')}
                name="packagePrice"
                required
                dir="ltr"
                inputMode="decimal"
                className="w-28"
                value={draft.priceUsd}
                onChange={(e) => {
                  setDraft({ ...draft, priceUsd: e.target.value });
                }}
                error={fieldError(createPackage.error, 'priceUsd')}
              />
              <Field
                label={t('billing.packages.bonus')}
                name="packageBonus"
                dir="ltr"
                inputMode="decimal"
                className="w-28"
                value={draft.bonusPercent}
                onChange={(e) => {
                  setDraft({ ...draft, bonusPercent: e.target.value });
                }}
                error={fieldError(createPackage.error, 'bonusPercent')}
              />
              <Field
                label={t('billing.packages.days')}
                name="packageDays"
                required
                type="number"
                min={1}
                dir="ltr"
                className="w-28"
                value={draft.validityDays}
                onChange={(e) => {
                  setDraft({ ...draft, validityDays: e.target.value });
                }}
                error={fieldError(createPackage.error, 'validityDays')}
              />
            </div>
            <ModelPicker
              legend={t('billing.packages.models')}
              models={modelList}
              value={draftModels}
              onChange={setDraftModels}
            />
            <Button type="submit" className="self-start">
              {t('billing.packages.add')}
            </Button>
          </fieldset>
          <FormError
            message={createPackage.error ? errorMessage(createPackage.error, t) : undefined}
          />
        </form>
      </Section>

      <Section title={t('billing.grants.title')} help={t('billing.grants.help')}>
        <form
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            setMessage(undefined);
            give.mutate();
          }}
          aria-label={t('billing.grants.title')}
          className="flex flex-col gap-3"
        >
          <fieldset disabled={!write || give.isPending} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="text-[13px] font-medium text-fg-2">
                  {t('billing.grants.customer')}
                </span>
                <select
                  className={inputClass}
                  required
                  value={customer}
                  onChange={(e) => {
                    setCustomer(e.target.value);
                  }}
                >
                  <option value="">{t('billing.grants.pick')}</option>
                  {(customers.data ?? []).map((c) => (
                    <option key={c.organizationId} value={c.organizationId}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <Field
                label={t('billing.grants.amount')}
                name="grantAmount"
                required
                dir="ltr"
                inputMode="decimal"
                className="w-28"
                value={gift.amountUsd}
                onChange={(e) => {
                  setGift({ ...gift, amountUsd: e.target.value });
                }}
                error={fieldError(give.error, 'amountUsd')}
              />
              <Field
                label={t('billing.grants.days')}
                name="grantDays"
                required
                type="number"
                min={1}
                dir="ltr"
                className="w-28"
                value={gift.validDays}
                onChange={(e) => {
                  setGift({ ...gift, validDays: e.target.value });
                }}
                error={fieldError(give.error, 'validDays')}
              />
              <Field
                label={t('billing.grants.reason')}
                name="grantReason"
                required
                minLength={3}
                maxLength={500}
                value={gift.reason}
                onChange={(e) => {
                  setGift({ ...gift, reason: e.target.value });
                }}
                error={fieldError(give.error, 'reason')}
              />
            </div>
            <ModelPicker
              legend={t('billing.packages.models')}
              models={modelList}
              value={giftModels}
              onChange={setGiftModels}
            />
            <div className="flex flex-wrap gap-2">
              <Button type="submit">{t('billing.grants.submit')}</Button>
              <Button
                variant="outline"
                disabled={!write || settle.isPending}
                onClick={() => {
                  setMessage(undefined);
                  settle.mutate();
                }}
              >
                {t('billing.grants.settle')}
              </Button>
            </div>
          </fieldset>
          <FormError
            message={
              give.error
                ? errorMessage(give.error, t)
                : settle.error
                  ? errorMessage(settle.error, t)
                  : undefined
            }
          />
          {message ? <Notice tone="good">{message}</Notice> : null}
        </form>

        {customer === '' ? null : grants.isError ? (
          <ErrorState error={grants.error} onRetry={() => void grants.refetch()} />
        ) : grants.isPending ? (
          <Loading />
        ) : grantList.length === 0 ? (
          <p className="text-sm text-muted">{t('billing.grants.none')}</p>
        ) : (
          <DataTable
            testId="grant-table"
            caption={t('billing.grants.list')}
            columns={[
              { key: 'source', label: t('billing.grants.col.source') },
              { key: 'amount', label: t('billing.grants.col.amount'), numeric: true },
              { key: 'left', label: t('billing.grants.col.left'), numeric: true },
              { key: 'expires', label: t('billing.grants.col.expires') },
              { key: 'models', label: t('billing.grants.col.models') },
              { key: 'state', label: t('billing.grants.col.state') },
            ]}
          >
            {grantList.map((g) => {
              const spent = /^0+(\.0+)?$/.test(g.remainingUsd);
              return (
                <tr key={g.id} className={rowClass} data-testid="grant-row">
                  <td className={cellClass}>
                    {t(`billing.grants.source.${g.source}`, { defaultValue: g.source })}
                  </td>
                  <td className={numClass}>
                    <Money value={g.amountUsd} />
                  </td>
                  <td className={numClass}>
                    <Money value={g.remainingUsd} />
                  </td>
                  <td className={`${cellClass} whitespace-nowrap`}>
                    {g.expiresAt ? date(g.expiresAt) : t('billing.grants.never')}
                  </td>
                  <td className={cellClass}>{modelNames(g.allowedModels)}</td>
                  <td className={cellClass}>
                    <Status
                      tone={g.expired ? 'muted' : spent ? 'muted' : 'good'}
                      label={t(
                        g.expired
                          ? 'billing.grants.expired'
                          : spent
                            ? 'billing.grants.spent'
                            : 'billing.grants.active',
                      )}
                    />
                  </td>
                </tr>
              );
            })}
          </DataTable>
        )}
      </Section>

      <CouponsSection />
      <ReferralsSection />
    </div>
  );
}
