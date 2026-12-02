/**
 * Rial exchange rate (card 35.3): manual or automatic with a margin, the rate in force, what the
 * source last said and a warning when it has stopped answering. Part of the gateway settings form;
 * the choice is saved with the rest of the settings.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { inputClass, Notice } from '../../components/billing/common';
import type { FxDraft } from '../../components/billing/model';
import { Section } from '../../components/s2/common';
import { Button } from '../../components/ui/button';
import { api } from '../../lib/api';

export interface FxStatus {
  sourceConfigured: string | null;
  rate: {
    irrPerUsd: string;
    baseRate: string;
    marginPercent: string;
    source: string;
    fetchedAt: string | null;
    stale: boolean;
  } | null;
  warning: string | null;
  lastError: { at: string; error: string } | null;
}

/** `1071000.00000000` as an operator reads it: `1,071,000`. */
const plain = (rate: string) => Number(rate).toLocaleString('en-US', { maximumFractionDigits: 2 });

export function FxSection({
  orgId,
  write,
  fx,
  onChange,
}: {
  orgId: string;
  write: boolean;
  fx: FxDraft;
  onChange: (fx: FxDraft) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ['billing', orgId, 'fx-rate'];
  const status = useQuery({
    queryKey: key,
    queryFn: () => api<FxStatus>(`/orgs/${orgId}/billing/fx-rate`),
    enabled: Boolean(orgId),
    refetchInterval: 60_000,
  });
  const refresh = useMutation({
    mutationFn: () =>
      api<FxStatus & { result: { ok: boolean; error?: string } }>(
        `/orgs/${orgId}/billing/fx-rate/refresh`,
        { method: 'POST' },
      ),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
    },
  });
  const s = status.data;
  return (
    <Section title={t('billing.settings.fx.title')} help={t('billing.settings.fx.help')}>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-medium text-fg-2">
            {t('billing.settings.fx.source')}
          </span>
          <select
            className={`${inputClass} w-56`}
            aria-label={t('billing.settings.fx.source')}
            value={fx.source}
            onChange={(e) => {
              onChange({ ...fx, source: e.target.value === 'auto' ? 'auto' : 'manual' });
            }}
          >
            <option value="manual">{t('billing.settings.fx.manual')}</option>
            <option value="auto">{t('billing.settings.fx.auto')}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-medium text-fg-2">
            {t('billing.settings.fx.margin')}
          </span>
          <input
            className={`${inputClass} w-28`}
            dir="ltr"
            inputMode="decimal"
            aria-label={t('billing.settings.fx.margin')}
            disabled={fx.source !== 'auto'}
            value={fx.marginPercent}
            onChange={(e) => {
              onChange({ ...fx, marginPercent: e.target.value });
            }}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-medium text-fg-2">
            {t('billing.settings.fx.staleAfter')}
          </span>
          <input
            className={`${inputClass} w-28`}
            dir="ltr"
            inputMode="numeric"
            aria-label={t('billing.settings.fx.staleAfter')}
            disabled={fx.source !== 'auto'}
            value={fx.staleAfterMinutes}
            onChange={(e) => {
              onChange({ ...fx, staleAfterMinutes: e.target.value });
            }}
          />
        </label>
      </div>
      {s ? (
        <div className="flex flex-col gap-2 text-sm" data-testid="fx-status">
          <p>
            {t('billing.settings.fx.inForce')}:{' '}
            {s.rate ? (
              <bdi dir="ltr" className="font-medium">
                {plain(s.rate.irrPerUsd)} IRR
              </bdi>
            ) : (
              t('billing.settings.fx.none')
            )}
            {s.rate ? ` · ${t('billing.settings.fx.from')} ${s.rate.source}` : ''}
            {s.rate && s.rate.source !== 'manual' && s.rate.marginPercent !== '0'
              ? ` · ${plain(s.rate.baseRate)} + ${s.rate.marginPercent}%`
              : ''}
          </p>
          {s.warning ? <Notice tone="warn">{s.warning}</Notice> : null}
          {s.lastError ? (
            <p className="text-fg-2">
              {t('billing.settings.fx.lastError')}: {s.lastError.error} ({s.lastError.at})
            </p>
          ) : null}
          {s.sourceConfigured ? (
            <Button
              variant="outline"
              className="self-start"
              type="button"
              disabled={!write || refresh.isPending}
              onClick={() => {
                refresh.mutate();
              }}
            >
              {t('billing.settings.fx.refresh')}
            </Button>
          ) : (
            <p className="text-fg-2">{t('billing.settings.fx.noSource')}</p>
          )}
          {refresh.data && !refresh.data.result.ok ? (
            <Notice tone="danger">{refresh.data.result.error}</Notice>
          ) : null}
        </div>
      ) : null}
    </Section>
  );
}
