/**
 * What the gateway does when no model has the context for a request (card 43.3): fail (the
 * default), drop the oldest turns, or summarize them with a small model.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import type { SubmitEvent } from '../lib/form';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { FormError } from './ui/field';

type Overflow = 'error' | 'truncate' | 'summarize';
interface Settings {
  overflow: Overflow;
  summaryModel: string | null;
}

const MODES: Overflow[] = ['error', 'truncate', 'summarize'];
const inputClass = 'h-10 rounded-lg border border-border bg-surface px-3 text-sm';

export function ContextOverflowSettings({
  orgId,
  canManage,
}: {
  orgId: string;
  canManage: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const url = `/orgs/${orgId}/context/settings`;
  const settings = useQuery({
    queryKey: ['context-settings', orgId],
    queryFn: () => api<Settings>(url),
  });
  const [draft, setDraft] = useState<Settings>();
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: (body: Settings) => api<Settings>(url, { method: 'PUT', body }),
    onSuccess: (next) => {
      setDraft(undefined);
      setSaved(true);
      qc.setQueryData(['context-settings', orgId], next);
    },
  });

  const current = draft ?? settings.data;
  const summaryMissing = current?.overflow === 'summarize' && !current.summaryModel?.trim();
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!current || summaryMissing) return;
    setSaved(false);
    save.mutate({
      overflow: current.overflow,
      summaryModel:
        current.overflow === 'summarize' ? (current.summaryModel?.trim() ?? null) : null,
    });
  };

  return (
    <Card data-testid="context-overflow">
      <h2 className="font-semibold">{t('contextOverflow.title')}</h2>
      <p className="mt-1 mb-3 text-sm text-muted">{t('contextOverflow.help')}</p>
      {current ? (
        <form
          aria-label={t('contextOverflow.title')}
          className="flex flex-col gap-3"
          onSubmit={submit}
        >
          <fieldset className="flex flex-col gap-2" disabled={!canManage}>
            {MODES.map((mode) => (
              <label key={mode} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="overflow"
                  value={mode}
                  className="mt-1"
                  disabled={!canManage}
                  checked={current.overflow === mode}
                  onChange={() => {
                    setDraft({ ...current, overflow: mode });
                  }}
                />
                <span>
                  {t(`contextOverflow.modes.${mode}`)}
                  <span className="block text-xs text-muted">
                    {t(`contextOverflow.hints.${mode}`)}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          {current.overflow === 'summarize' ? (
            <label className="flex max-w-sm flex-col gap-1 text-sm">
              <span>{t('contextOverflow.summaryModel')}</span>
              <input
                className={inputClass}
                dir="ltr"
                disabled={!canManage}
                value={current.summaryModel ?? ''}
                aria-invalid={summaryMissing ? true : undefined}
                onChange={(event) => {
                  setDraft({ ...current, summaryModel: event.target.value });
                }}
              />
            </label>
          ) : null}
          <p className="text-xs text-muted">{t('contextOverflow.marker')}</p>
          {canManage ? (
            <div>
              <Button type="submit" disabled={summaryMissing || save.isPending}>
                {t('contextOverflow.save')}
              </Button>
            </div>
          ) : null}
          <FormError message={save.error ? errorMessage(save.error, t) : undefined} />
          {saved ? (
            <p role="status" className="text-sm text-good">
              {t('contextOverflow.saved')}
            </p>
          ) : null}
        </form>
      ) : settings.isError ? (
        <FormError message={errorMessage(settings.error, t)} />
      ) : null}
    </Card>
  );
}
