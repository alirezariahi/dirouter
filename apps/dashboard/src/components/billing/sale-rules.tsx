/**
 * Tiered and expression-based sale price of one model, with a price preview (card 35.6).
 *
 * Context tiers replace the model's multiplier (or set a fixed price) once the prompt is longer
 * than their threshold; a price expression computes the price from the request's usage and cost.
 * The preview asks control-api to price a sample request with the draft as it stands, using the
 * function the gateway bills with, so the figures shown are the figures a ledger would get. The
 * API refuses an expression that does not compile or could give a negative price; its message is
 * shown as it is.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../../lib/api';
import { errorMessage } from '../../lib/errors';
import { Button } from '../ui/button';
import { inputClass, Money } from './common';

export interface SaleContextTier {
  aboveInputTokens: number;
  multiplier?: string;
  perRequestUsd?: string;
}
export interface SaleRulesModel {
  id: string;
  slug: string;
  sale: { contextTiers?: SaleContextTier[]; expression?: string | null };
}
interface TierDraft {
  above: string;
  multiplier: string;
  perRequest: string;
}
interface Preview {
  costUsd: string;
  listUsd: string;
  chargeUsd: string;
  profitUsd: string;
  marginPercent: number | null;
  contextTier: number | null;
  expressionApplied: boolean;
  belowCost: boolean;
}

const INT = /^\d{1,9}$/;
const MULTIPLIER = /^\d{1,6}(\.\d{1,8})?$/;
const USD = /^\d{1,10}(\.\d{1,8})?$/;

const draftOf = (tiers: SaleContextTier[] | undefined): TierDraft[] =>
  (tiers ?? []).map((t) => ({
    above: String(t.aboveInputTokens),
    multiplier: t.multiplier ?? '',
    perRequest: t.perRequestUsd ?? '',
  }));

/** The `sale` part of the request for the drafted rules, or undefined when a field is invalid. */
export function saleRulesBody(tiers: TierDraft[], expression: string) {
  const contextTiers: SaleContextTier[] = [];
  for (const t of tiers) {
    const above = t.above.trim();
    const multiplier = t.multiplier.trim();
    const perRequest = t.perRequest.trim();
    if (!INT.test(above) || Number(above) < 1) return undefined;
    if (!multiplier && !perRequest) return undefined;
    if (multiplier && !MULTIPLIER.test(multiplier)) return undefined;
    if (perRequest && !USD.test(perRequest)) return undefined;
    contextTiers.push({
      aboveInputTokens: Number(above),
      ...(multiplier ? { multiplier } : {}),
      ...(perRequest ? { perRequestUsd: perRequest } : {}),
    });
  }
  return { contextTiers, expression: expression.trim() || null };
}

export function SaleRules({
  orgId,
  model,
  canEdit,
}: {
  orgId: string;
  model: SaleRulesModel;
  canEdit: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [tiers, setTiers] = useState<TierDraft[]>(() => draftOf(model.sale.contextTiers));
  const [expression, setExpression] = useState(model.sale.expression ?? '');
  const [inputTokens, setInputTokens] = useState('1000');
  const [outputTokens, setOutputTokens] = useState('500');
  const [invalid, setInvalid] = useState(false);
  const body = saleRulesBody(tiers, expression);
  const sample = INT.test(inputTokens.trim()) && INT.test(outputTokens.trim());

  const preview = useMutation({
    mutationFn: (sale: NonNullable<typeof body>) =>
      api<Preview>(`/orgs/${orgId}/models/${model.id}/sale-preview`, {
        method: 'POST',
        body: {
          sale,
          usage: { inputTokens: Number(inputTokens), outputTokens: Number(outputTokens) },
        },
      }),
  });
  const save = useMutation({
    mutationFn: (sale: NonNullable<typeof body>) =>
      api<unknown>(`/orgs/${orgId}/models/${model.id}`, { method: 'PATCH', body: { sale } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['billing', orgId, 'platform-models'] }),
  });
  const changed = () => {
    setInvalid(false);
    preview.reset();
    save.reset();
  };
  const setTier = (index: number, key: keyof TierDraft, value: string) => {
    setTiers((current) => current.map((x, i) => (i === index ? { ...x, [key]: value } : x)));
    changed();
  };
  const run = (action: typeof preview | typeof save) => {
    if (!body || (action === preview && !sample)) setInvalid(true);
    else action.mutate(body);
  };
  const failure = preview.error ?? save.error;
  const cell = `${inputClass} h-9 w-28`;

  return (
    <details className="text-sm" data-testid="sale-rules">
      <summary className="cursor-pointer text-fg-2">
        {t('billing.pricing.rules.title')}
        {model.sale.contextTiers?.length || model.sale.expression ? (
          <span className="ms-2 text-xs text-good">{t('billing.pricing.rules.active')}</span>
        ) : null}
      </summary>
      <div className="mt-3 flex flex-col gap-4">
        <fieldset disabled={!canEdit || save.isPending} className="flex flex-col gap-2">
          <legend className="font-medium">{t('billing.pricing.rules.tiers')}</legend>
          <p className="text-xs text-muted">{t('billing.pricing.rules.tiersHelp')}</p>
          {tiers.map((tier, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2" data-testid="sale-tier">
              <input
                className={cell}
                dir="ltr"
                inputMode="numeric"
                aria-label={t('billing.pricing.rules.above', { n: i + 1 })}
                placeholder={t('billing.pricing.rules.abovePlaceholder')}
                value={tier.above}
                onChange={(e) => {
                  setTier(i, 'above', e.target.value);
                }}
              />
              <input
                className={cell}
                dir="ltr"
                inputMode="decimal"
                aria-label={t('billing.pricing.rules.tierMultiplier', { n: i + 1 })}
                placeholder={t('billing.pricing.col.multiplier')}
                value={tier.multiplier}
                onChange={(e) => {
                  setTier(i, 'multiplier', e.target.value);
                }}
              />
              <input
                className={cell}
                dir="ltr"
                inputMode="decimal"
                aria-label={t('billing.pricing.rules.tierPerRequest', { n: i + 1 })}
                placeholder={t('billing.pricing.col.perRequest')}
                value={tier.perRequest}
                onChange={(e) => {
                  setTier(i, 'perRequest', e.target.value);
                }}
              />
              <Button
                variant="ghost"
                className="text-danger"
                aria-label={t('billing.pricing.rules.removeTier', { n: i + 1 })}
                onClick={() => {
                  setTiers((current) => current.filter((_, at) => at !== i));
                  changed();
                }}
              >
                {t('billing.common.remove')}
              </Button>
            </div>
          ))}
          <div>
            <Button
              variant="outline"
              disabled={tiers.length >= 8}
              onClick={() => {
                setTiers((current) => [...current, { above: '', multiplier: '', perRequest: '' }]);
                changed();
              }}
            >
              {t('billing.pricing.rules.addTier')}
            </Button>
          </div>
        </fieldset>

        <label className="flex flex-col gap-1">
          <span className="font-medium">{t('billing.pricing.rules.expression')}</span>
          <span className="text-xs text-muted">{t('billing.pricing.rules.expressionHelp')}</span>
          <textarea
            className={`${inputClass} min-h-16 font-mono text-xs`}
            dir="ltr"
            spellCheck={false}
            maxLength={2000}
            disabled={!canEdit || save.isPending}
            placeholder="max(cost.usd * 1.3, 0.0005)"
            value={expression}
            onChange={(e) => {
              setExpression(e.target.value);
              changed();
            }}
          />
        </label>

        <div className="flex flex-col gap-2">
          <span className="font-medium">{t('billing.pricing.rules.preview')}</span>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs">
              {t('billing.pricing.rules.inputTokens')}
              <input
                className={cell}
                dir="ltr"
                inputMode="numeric"
                value={inputTokens}
                onChange={(e) => {
                  setInputTokens(e.target.value);
                  changed();
                }}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              {t('billing.pricing.rules.outputTokens')}
              <input
                className={cell}
                dir="ltr"
                inputMode="numeric"
                value={outputTokens}
                onChange={(e) => {
                  setOutputTokens(e.target.value);
                  changed();
                }}
              />
            </label>
            <Button
              variant="outline"
              disabled={preview.isPending}
              onClick={() => {
                run(preview);
              }}
            >
              {t('billing.pricing.rules.runPreview')}
            </Button>
            <Button
              disabled={!canEdit || save.isPending}
              onClick={() => {
                run(save);
              }}
            >
              {t('billing.pricing.rules.save')}
            </Button>
          </div>
          {invalid ? (
            <p role="alert" className="text-xs text-danger">
              {t('billing.pricing.rules.invalid')}
            </p>
          ) : failure ? (
            <p role="alert" className="text-xs text-danger">
              {errorMessage(failure, t)}
            </p>
          ) : save.isSuccess ? (
            <p role="status" className="text-xs text-good">
              {t('billing.pricing.saved')}
            </p>
          ) : null}
          {preview.data ? (
            <dl
              className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs sm:grid-cols-4"
              data-testid="sale-preview"
            >
              <div>
                <dt className="text-muted">{t('billing.pricing.rules.cost')}</dt>
                <dd>
                  <Money value={preview.data.costUsd} />
                </dd>
              </div>
              <div>
                <dt className="text-muted">{t('billing.pricing.rules.price')}</dt>
                <dd>
                  <Money value={preview.data.chargeUsd} />
                </dd>
              </div>
              <div>
                <dt className="text-muted">{t('billing.pricing.rules.profit')}</dt>
                <dd className={preview.data.belowCost ? 'text-danger' : undefined}>
                  <Money value={preview.data.profitUsd} />
                  {preview.data.marginPercent !== null ? (
                    <bdi className="ms-1">({preview.data.marginPercent}%)</bdi>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt className="text-muted">{t('billing.pricing.rules.applied')}</dt>
                <dd>
                  {preview.data.expressionApplied
                    ? t('billing.pricing.rules.byExpression')
                    : preview.data.contextTier !== null
                      ? t('billing.pricing.rules.byTier', { n: preview.data.contextTier })
                      : t('billing.pricing.rules.byStandard')}
                </dd>
              </div>
              {preview.data.belowCost ? (
                <p role="alert" className="col-span-full text-danger">
                  {t('billing.pricing.rules.belowCost')}
                </p>
              ) : null}
            </dl>
          ) : null}
        </div>
      </div>
    </details>
  );
}

/** Volume tiers of a customer group as text: `100=0.95, 1000=0.9` (monthly USD = multiplier). */
export function volumeTiersText(tiers: { aboveMonthlyUsd: string; multiplier: string }[] = []) {
  return tiers.map((t) => `${t.aboveMonthlyUsd}=${t.multiplier}`).join(', ');
}

/** The tiers a text describes, or undefined when it cannot be read. */
export function parseVolumeTiers(text: string) {
  const out: { aboveMonthlyUsd: string; multiplier: string }[] = [];
  for (const part of text.split(/[,;\n]/)) {
    if (!part.trim()) continue;
    const [above = '', multiplier = '', ...rest] = part.split('=').map((x) => x.trim());
    if (rest.length > 0 || !USD.test(above) || !MULTIPLIER.test(multiplier)) return undefined;
    if (Number(multiplier) <= 0) return undefined;
    out.push({ aboveMonthlyUsd: above, multiplier });
  }
  return out.length <= 8 ? out : undefined;
}
