/**
 * Customer BYOK for the operator (card 35.8): whether customers may register their own provider
 * keys in the portal, and the fee, a percentage of the normal sale price charged on requests such
 * a key served (the customer pays the provider itself). Saved apart from the other billing
 * settings; the gateway gets it with the next config snapshot.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../../lib/api';
import { useBillingAccess } from '../../lib/billing';
import { errorMessage } from '../../lib/errors';
import { useFormat } from '../../lib/s2-format';
import { Section } from '../s2/common';
import { Button } from '../ui/button';
import { inputClass } from './common';

interface ByokAdmin {
  enabled: boolean;
  feePercent: string;
  keys: number;
  customers: number;
}

const PERCENT = /^(100(\.0{1,4})?|\d{1,2}(\.\d{1,4})?)$/;

export function ByokSettings() {
  const { t } = useTranslation();
  const { n } = useFormat();
  const qc = useQueryClient();
  const { orgId, write } = useBillingAccess();
  const path = `/orgs/${orgId}/billing/byok`;
  const settings = useQuery({
    queryKey: ['billing', orgId, 'byok'],
    queryFn: () => api<ByokAdmin>(path),
    enabled: Boolean(orgId),
  });
  const [draft, setDraft] = useState<{ enabled: boolean; feePercent: string }>();
  const current = draft ?? {
    enabled: settings.data?.enabled ?? false,
    feePercent: settings.data?.feePercent ?? '5',
  };
  const save = useMutation({
    mutationFn: () =>
      api<ByokAdmin>(path, {
        method: 'PUT',
        body: { enabled: current.enabled, feePercent: current.feePercent.trim() },
      }),
    onSuccess: async () => {
      setDraft(undefined);
      await qc.invalidateQueries({ queryKey: ['billing', orgId, 'byok'] });
    },
  });
  const valid = PERCENT.test(current.feePercent.trim());
  const change = (next: Partial<typeof current>) => {
    setDraft({ ...current, ...next });
    save.reset();
  };

  return (
    <Section title={t('billing.byok.title')} help={t('billing.byok.help')}>
      {settings.isError ? (
        <p role="alert" className="text-sm text-danger">
          {errorMessage(settings.error, t)}
        </p>
      ) : (
        <fieldset
          disabled={!write || settings.isPending || save.isPending}
          className="flex flex-wrap items-end gap-4"
          data-testid="byok-settings"
        >
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={current.enabled}
              onChange={(e) => {
                change({ enabled: e.target.checked });
              }}
            />
            {t('billing.byok.enabled')}
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t('billing.byok.fee')}
            <input
              className={`${inputClass} h-9 w-28`}
              dir="ltr"
              inputMode="decimal"
              aria-invalid={valid ? undefined : true}
              value={current.feePercent}
              onChange={(e) => {
                change({ feePercent: e.target.value });
              }}
            />
          </label>
          <Button
            disabled={!draft || !valid}
            onClick={() => {
              save.mutate();
            }}
          >
            {t('billing.common.save')}
          </Button>
          {settings.data ? (
            <p className="text-xs text-muted">
              {t('billing.byok.count', {
                keys: n(settings.data.keys),
                customers: n(settings.data.customers),
              })}
            </p>
          ) : null}
        </fieldset>
      )}
      {save.error ? (
        <p role="alert" className="text-sm text-danger">
          {errorMessage(save.error, t)}
        </p>
      ) : save.isSuccess ? (
        <p role="status" className="text-sm text-good">
          {t('billing.byok.saved')}
        </p>
      ) : null}
    </Section>
  );
}
