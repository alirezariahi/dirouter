import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '../../components/ui/card';
import { api } from '../../lib/api';
import { type SubmitEvent } from '../../lib/form';
import { currentOrg } from '../../lib/session';
import { RequestPolicyFields } from '../../components/request-policy';
import { policyBody, type RequestPolicy } from '../../lib/request-policy';
import { Check, Select } from './fields';
import {
  CAPABILITIES,
  PRICE_PATTERN,
  SLUG_PATTERN,
  integer,
  modelDraft,
  type Model,
  type ModelDraft,
  type Pricing,
  type Resources,
} from './logic';

export function ModelEditor({
  initial,
  resources,
  names,
  onCancel,
  onSaved,
}: {
  initial?: Model;
  resources: Resources;
  names: string[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const org = currentOrg();
  const [draft, setDraft] = useState(() => modelDraft(initial, resources.providers));
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [followCatalog, setFollowCatalog] = useState(false);
  const [policy, setPolicy] = useState<RequestPolicy>(initial?.requestPolicy ?? {});
  const update = (patch: Partial<ModelDraft>) => {
    setDraft((old) => ({ ...old, ...patch }));
  };
  const pricingKeys = [
    'inputPerMTok',
    'outputPerMTok',
    'cacheReadPerMTok',
    'cacheWritePerMTok',
    'reasoningPerMTok',
    'perImageUsd',
    'perMCharUsd',
    'perSecondUsd',
    'perRequestUsd',
    'perSearchUsd',
    'audioInputPerMTok',
    'audioOutputPerMTok',
  ] as const;

  function chooseCatalog(key: string) {
    const entry = resources.catalog.models.find((item) => item.key === key);
    update({
      catalogKey: key,
      ...(entry?.upstreamModel && !initial ? { upstreamModel: entry.upstreamModel } : {}),
      ...(entry?.displayName && !initial ? { displayName: entry.displayName } : {}),
      ...(entry?.contextWindow ? { contextWindow: String(entry.contextWindow) } : {}),
      ...(entry?.maxOutputTokens ? { maxOutputTokens: String(entry.maxOutputTokens) } : {}),
      ...(entry?.pricing
        ? Object.fromEntries(pricingKeys.map((price) => [price, entry.pricing?.[price] ?? '']))
        : {}),
      ...(entry?.capabilities
        ? { capabilities: { ...draft.capabilities, ...entry.capabilities } }
        : {}),
    });
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!SLUG_PATTERN.test(draft.slug)) {
      setError('models.validation.slug');
      return;
    }
    if (names.includes(draft.slug)) {
      setError('models.validation.nameTaken');
      return;
    }
    if (draft.providerId === '' || !draft.upstreamModel) {
      setError('models.validation.modelRequired');
      return;
    }
    if (
      (['contextWindow', 'maxOutputTokens'] as const).some(
        (key) => draft[key] && !integer(draft[key]),
      )
    ) {
      setError('models.validation.positiveInteger');
      return;
    }
    if (pricingKeys.some((key) => draft[key] && !PRICE_PATTERN.test(draft[key]))) {
      setError('models.validation.price');
      return;
    }
    if (!draft.catalogKey && (!draft.inputPerMTok || !draft.outputPerMTok)) {
      setError('models.validation.basePrice');
      return;
    }
    // Only prices that differ from the catalog entry (or the saved model) are sent: an explicit
    // price makes the model the organization's own, and catalog price changes skip it (card 27.5).
    const catalogChanged = draft.catalogKey !== (initial?.catalogKey ?? '');
    const entry = resources.catalog.models.find((item) => item.key === draft.catalogKey);
    const reference: Partial<Pricing> | undefined =
      draft.catalogKey && (catalogChanged || !initial) ? entry?.pricing : initial?.pricing;
    const pricing = Object.fromEntries(
      pricingKeys
        .filter((key) => draft[key] !== '' && draft[key] !== (reference?.[key] ?? ''))
        .map((key) => [key, draft[key]]),
    );
    const follow =
      Boolean(draft.catalogKey) &&
      Object.keys(pricing).length === 0 &&
      (followCatalog || (Boolean(initial) && catalogChanged));
    const body = {
      ...(initial ? {} : { providerId: draft.providerId, upstreamModel: draft.upstreamModel }),
      slug: draft.slug,
      displayName: draft.displayName || null,
      enabled: draft.enabled,
      contextWindow: draft.contextWindow ? Number(draft.contextWindow) : null,
      maxOutputTokens: draft.maxOutputTokens ? Number(draft.maxOutputTokens) : null,
      ...(Object.keys(pricing).length > 0 || !reference ? { pricing } : {}),
      ...(draft.catalogKey && catalogChanged ? { catalogKey: draft.catalogKey } : {}),
      ...(follow && initial ? { followCatalog: true } : {}),
      capabilities: draft.capabilities,
      requestPolicy: policyBody(policy),
    };
    setBusy(true);
    setError(undefined);
    try {
      await api(`/orgs/${org?.id ?? ''}/models${initial ? `/${initial.id}` : ''}`, {
        method: initial ? 'PATCH' : 'POST',
        body,
      });
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('state.error'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <form
        onSubmit={(event) => void submit(event)}
        className="flex flex-col gap-3"
        data-testid="model-editor"
      >
        <div className="flex justify-between">
          <h2 className="font-medium">{t(initial ? 'models.editModel' : 'models.newModel')}</h2>
          <button type="button" onClick={onCancel}>
            ×
          </button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {t(error, error)}
          </p>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <Select
            label={t('models.catalogKey')}
            value={draft.catalogKey}
            onChange={(event) => {
              chooseCatalog(event.target.value);
            }}
          >
            <option value="">{t('models.customModel')}</option>
            {resources.catalog.models.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.displayName ?? entry.key}
              </option>
            ))}
          </Select>
          <Select
            label={t('models.provider')}
            value={draft.providerId}
            disabled={Boolean(initial)}
            onChange={(event) => {
              update({ providerId: event.target.value });
            }}
          >
            {resources.providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name} ({provider.slug})
              </option>
            ))}
          </Select>
          {(
            ['slug', 'upstreamModel', 'displayName', 'contextWindow', 'maxOutputTokens'] as const
          ).map((key) => (
            <label key={key} className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t(`models.${key}`)}</span>
              <input
                dir="ltr"
                required={key === 'slug' || key === 'upstreamModel'}
                disabled={Boolean(initial) && key === 'upstreamModel'}
                type={key === 'contextWindow' || key === 'maxOutputTokens' ? 'number' : 'text'}
                min={1}
                value={draft[key]}
                onChange={(event) => {
                  update({ [key]: event.target.value });
                }}
                className="h-10 rounded border border-border bg-surface px-3 disabled:opacity-60"
              />
            </label>
          ))}
          {pricingKeys.map((key) => (
            <label key={key} className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t(`models.price.${key}`)}</span>
              <input
                dir="ltr"
                inputMode="decimal"
                required={!draft.catalogKey && (key === 'inputPerMTok' || key === 'outputPerMTok')}
                value={draft[key]}
                onChange={(event) => {
                  update({ [key]: event.target.value });
                }}
                className="h-10 rounded border border-border bg-surface px-3"
              />
            </label>
          ))}
        </div>
        {initial?.priceOverride && initial.catalogKey ? (
          <Check
            label={t('models.followCatalog')}
            checked={followCatalog}
            onChange={(event) => {
              setFollowCatalog(event.target.checked);
              if (event.target.checked) chooseCatalog(initial.catalogKey ?? '');
            }}
          />
        ) : null}
        <div className="flex flex-wrap gap-4">
          {CAPABILITIES.map((key) => (
            <Check
              key={key}
              label={t(`models.capability.${key}`)}
              checked={draft.capabilities[key]}
              onChange={(event) => {
                update({ capabilities: { ...draft.capabilities, [key]: event.target.checked } });
              }}
            />
          ))}
        </div>
        <RequestPolicyFields value={policy} onChange={setPolicy} />
        <Check
          label={t('models.enabled')}
          checked={draft.enabled}
          onChange={(event) => {
            update({ enabled: event.target.checked });
          }}
        />
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={busy}
            className="h-9 rounded bg-brand px-3 text-sm text-brand-fg"
          >
            {t('models.save')}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded border border-border px-3 text-sm"
          >
            {t('models.cancel')}
          </button>
        </div>
      </form>
    </Card>
  );
}
