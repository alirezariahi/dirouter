import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '../../components/ui/card';
import { api } from '../../lib/api';
import { formatNumber } from '../../lib/date';
import { type SubmitEvent } from '../../lib/form';
import { currentOrg } from '../../lib/session';
import { Check, Select } from './fields';
import {
  FALLBACK_CLASSES,
  PREVIEW_TOKENS,
  STRATEGIES,
  TIMEOUT_KEYS,
  comboDraft,
  executionOrder,
  type Combo,
  type ComboDraft,
  type LiveSimulation,
  type Model,
  type Strategy,
  validateCombo,
} from './logic';

export function ComboEditor({
  initial,
  models,
  names,
  onCancel,
  onSaved,
}: {
  initial?: Combo;
  models: Model[];
  names: string[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language === 'fa' ? 'fa' : 'en';
  const org = currentOrg();
  const [draft, setDraft] = useState(() => comboDraft(initial));
  const [selectedModel, setSelectedModel] = useState(models[0]?.id ?? '');
  const [dragged, setDragged] = useState<number>();
  const [preview, setPreview] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const update = (patch: Partial<ComboDraft>) => {
    setDraft((old) => ({ ...old, ...patch }));
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= draft.targets.length || from === to) return;
    const targets = [...draft.targets];
    const [item] = targets.splice(from, 1);
    if (!item) return;
    targets.splice(to, 0, item);
    update({ targets: targets.map((target, order) => ({ ...target, order })) });
  };
  const modelName = (id: string) => models.find((model) => model.id === id)?.slug ?? id;
  const order = executionOrder(draft, preview, Math.random, models);
  const modelById = new Map(models.map((model) => [model.id, model]));
  const live = useMutation({
    mutationFn: (slug: string) =>
      api<LiveSimulation>(`/orgs/${org?.id ?? ''}/routes/simulate`, {
        method: 'POST',
        body: {
          model: slug,
          estimatedInputTokens: PREVIEW_TOKENS.input,
          maxOutputTokens: PREVIEW_TOKENS.output,
        },
      }),
  });
  const totalWeight = draft.targets.reduce((sum, target) => sum + target.weight, 0);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const validation = validateCombo(draft);
    if (validation) {
      setError(validation);
      return;
    }
    if (names.includes(draft.slug)) {
      setError('models.validation.nameTaken');
      return;
    }
    const timeouts = Object.fromEntries(
      TIMEOUT_KEYS.filter((key) => draft.timeouts[key] !== '').map((key) => [
        key,
        Number(draft.timeouts[key]),
      ]),
    );
    const body = {
      slug: draft.slug,
      strategy: draft.strategy,
      targets: draft.targets.map((target, order) => ({
        modelId: target.modelId,
        order,
        weight: target.weight,
      })),
      fallbackOn: draft.fallbackOn,
      retryMaxAttempts: Number(draft.retryMaxAttempts),
      timeouts: Object.keys(timeouts).length > 0 ? timeouts : null,
    };
    setBusy(true);
    setError(undefined);
    try {
      await api(`/orgs/${org?.id ?? ''}/combos${initial ? `/${initial.id}` : ''}`, {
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
        className="flex flex-col gap-4"
        data-testid="combo-editor"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-medium">{t(initial ? 'models.editCombo' : 'models.newCombo')}</h2>
          <button type="button" className="text-sm text-muted" onClick={onCancel}>
            ×
          </button>
        </div>
        {error && (
          <p
            role="alert"
            className="rounded border border-danger/40 bg-danger/10 p-2 text-sm text-danger"
          >
            {t(error, error)}
          </p>
        )}
        <div className="grid gap-3 md:grid-cols-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('models.slug')}</span>
            <input
              required
              pattern="[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}"
              dir="ltr"
              value={draft.slug}
              onChange={(event) => {
                update({ slug: event.target.value });
              }}
              className="h-10 rounded-lg border border-border bg-surface px-3 outline-none focus:border-brand"
            />
          </label>
          <Select
            label={t('models.strategy')}
            value={draft.strategy}
            onChange={(event) => {
              update({ strategy: event.target.value as Strategy });
            }}
          >
            {STRATEGIES.map((strategy) => (
              <option key={strategy} value={strategy}>
                {t(`models.strategyType.${strategy}`)}
              </option>
            ))}
          </Select>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('models.retryMaxAttempts')}</span>
            <input
              required
              type="number"
              min={1}
              max={10}
              step={1}
              value={draft.retryMaxAttempts}
              onChange={(event) => {
                update({ retryMaxAttempts: event.target.value });
              }}
              className="h-10 rounded-lg border border-border bg-surface px-3 outline-none focus:border-brand"
            />
          </label>
        </div>
        <p data-testid="strategy-help" className="-mt-2 text-xs text-muted">
          {t(`models.strategyHelp.${draft.strategy}`)}
        </p>

        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">{t('models.targets')}</h3>
          {draft.targets.length === 0 && (
            <p className="text-sm text-muted">{t('models.noTargets')}</p>
          )}
          <ol className="flex flex-col gap-2" aria-label={t('models.targets')}>
            {draft.targets.map((target, index) => (
              <li
                key={target.modelId}
                draggable
                data-testid="combo-target"
                onDragStart={(event) => {
                  setDragged(index);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', target.modelId);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragged !== undefined) move(dragged, index);
                  setDragged(undefined);
                }}
                onDragEnd={() => {
                  setDragged(undefined);
                }}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-2/40 p-2"
              >
                <span aria-hidden="true" className="cursor-grab px-1 text-muted">
                  ⋮⋮
                </span>
                <span className="min-w-32 flex-1" dir="ltr">
                  {index + 1}. {modelName(target.modelId)}
                </span>
                {draft.strategy === 'weighted' && (
                  <label className="flex items-center gap-1 text-xs">
                    {t('models.weight')}
                    <input
                      aria-label={`${t('models.weight')} ${modelName(target.modelId)}`}
                      type="number"
                      min={0}
                      max={1000}
                      step={1}
                      value={target.weight}
                      onChange={(event) => {
                        const targets = draft.targets.map((item, i) =>
                          i === index ? { ...item, weight: Number(event.target.value) } : item,
                        );
                        update({ targets });
                      }}
                      className="h-8 w-20 rounded border border-border bg-surface px-2"
                    />
                  </label>
                )}
                {draft.strategy === 'cost' && (
                  <span className="text-xs text-muted" data-testid="target-price">
                    {t('models.strategyField.price')}:{' '}
                    <span dir="ltr">
                      ${modelById.get(target.modelId)?.pricing.inputPerMTok ?? '0'} / $
                      {modelById.get(target.modelId)?.pricing.outputPerMTok ?? '0'}
                    </span>
                  </span>
                )}
                {draft.strategy === 'headroom' && (
                  <span className="text-xs text-muted" data-testid="target-context">
                    {t('models.strategyField.context')}:{' '}
                    {modelById.get(target.modelId)?.contextWindow
                      ? formatNumber(modelById.get(target.modelId)?.contextWindow ?? 0, lang)
                      : t('models.strategyField.unlimited')}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={`${t('models.moveUp')} ${modelName(target.modelId)}`}
                  disabled={index === 0}
                  onClick={() => {
                    move(index, index - 1);
                  }}
                  className="rounded border border-border px-2 py-1 disabled:opacity-40"
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={`${t('models.moveDown')} ${modelName(target.modelId)}`}
                  disabled={index === draft.targets.length - 1}
                  onClick={() => {
                    move(index, index + 1);
                  }}
                  className="rounded border border-border px-2 py-1 disabled:opacity-40"
                >
                  ↓
                </button>
                <button
                  type="button"
                  aria-label={`${t('models.removeTarget')} ${modelName(target.modelId)}`}
                  onClick={() => {
                    update({
                      targets: draft.targets
                        .filter((_, i) => i !== index)
                        .map((item, order) => ({ ...item, order })),
                    });
                  }}
                  className="rounded px-2 py-1 text-danger hover:bg-danger/10"
                >
                  ×
                </button>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-end gap-2">
            <Select
              label={t('models.addTarget')}
              value={selectedModel}
              onChange={(event) => {
                setSelectedModel(event.target.value);
              }}
            >
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.slug}
                </option>
              ))}
            </Select>
            <button
              type="button"
              className="h-10 rounded-lg border border-border px-3 text-sm hover:bg-border/40"
              disabled={
                !selectedModel ||
                draft.targets.length >= 20 ||
                draft.targets.some((target) => target.modelId === selectedModel)
              }
              onClick={() => {
                if (
                  !selectedModel ||
                  draft.targets.some((target) => target.modelId === selectedModel)
                )
                  return;
                update({
                  targets: [
                    ...draft.targets,
                    { modelId: selectedModel, order: draft.targets.length, weight: 1 },
                  ],
                });
              }}
            >
              {t('models.add')}
            </button>
          </div>
          <p className="text-xs text-muted">
            {t('models.dragHint')}
            {draft.strategy !== 'priority' && draft.strategy !== 'round-robin'
              ? ` ${t(draft.strategy === 'weighted' ? 'models.strategyField.weight' : 'models.strategyField.order')}`
              : ''}
          </p>
        </div>

        <fieldset>
          <legend className="mb-2 text-sm font-medium">{t('models.fallbackOn')}</legend>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            {FALLBACK_CLASSES.map((kind) => (
              <Check
                key={kind}
                label={t(`models.errorClass.${kind}`)}
                checked={draft.fallbackOn.includes(kind)}
                onChange={(event) => {
                  update({
                    fallbackOn: event.target.checked
                      ? [...draft.fallbackOn, kind]
                      : draft.fallbackOn.filter((item) => item !== kind),
                  });
                }}
              />
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend className="mb-2 text-sm font-medium">{t('models.timeouts')}</legend>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {TIMEOUT_KEYS.map((key) => (
              <label key={key} className="flex flex-col gap-1 text-xs">
                {t(`models.timeout.${key}`)}
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={draft.timeouts[key]}
                  onChange={(event) => {
                    update({ timeouts: { ...draft.timeouts, [key]: event.target.value } });
                  }}
                  className="h-9 rounded border border-border bg-surface px-2"
                />
              </label>
            ))}
          </div>
        </fieldset>

        <section
          aria-label={t('models.executionPreview')}
          className="rounded-lg border border-border bg-surface-2/30 p-3"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">{t('models.executionPreview')}</h3>
            <button
              type="button"
              className="text-xs text-brand"
              onClick={() => {
                setPreview((value) => value + 1);
              }}
            >
              {t('models.simulateNext')}
            </button>
          </div>
          {order.length === 0 ? (
            <p className="text-sm text-muted">{t('models.noTargets')}</p>
          ) : (
            <ol data-testid="execution-preview" className="flex flex-wrap gap-2">
              {order.map((target, index) => (
                <li
                  key={target.modelId}
                  className="rounded border border-border bg-surface px-2 py-1 text-xs"
                >
                  <span className="text-muted">{index + 1}. </span>
                  <span dir="ltr">{modelName(target.modelId)}</span>
                  {draft.strategy === 'weighted' && (
                    <span className="ms-1 text-muted">
                      ({totalWeight === 0 ? 0 : Math.round((target.weight / totalWeight) * 100)}%)
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}
          <p className="mt-2 text-xs text-muted">{t(`models.previewHelp.${draft.strategy}`)}</p>
          {initial && (
            <div className="mt-3 border-t border-border pt-3">
              <button
                type="button"
                className="text-xs text-brand disabled:opacity-50"
                disabled={live.isPending}
                onClick={() => {
                  live.mutate(initial.slug);
                }}
              >
                {t('models.liveSimulate')}
              </button>
              <p className="mt-1 text-xs text-muted">{t('models.liveSimulateHint')}</p>
              {live.isError || (live.data && !live.data.ok) ? (
                <p role="status" className="mt-2 text-xs text-danger">
                  {t('models.liveFailed')}
                  {live.data?.error?.code ? ` (${live.data.error.code})` : ''}
                </p>
              ) : null}
              {live.data?.ok ? (
                <div className="mt-2">
                  <p className="text-xs font-medium">
                    {t('models.liveResult')}:{' '}
                    {t(`models.strategyType.${live.data.combo?.strategy ?? draft.strategy}`)}
                  </p>
                  <ol data-testid="live-preview" className="mt-1 flex flex-wrap gap-2">
                    {(live.data.candidates ?? []).map((candidate, index) => (
                      <li
                        key={`${candidate.modelId}:${candidate.credentialId}`}
                        className="rounded border border-border bg-surface px-2 py-1 text-xs"
                      >
                        <span className="text-muted">{index + 1}. </span>
                        <span dir="ltr">{candidate.model}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </div>
          )}
        </section>
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={busy}
            className="h-9 rounded-lg bg-brand px-3 text-sm font-medium text-brand-fg disabled:opacity-50"
          >
            {t('models.save')}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded-lg border border-border px-3 text-sm"
          >
            {t('models.cancel')}
          </button>
        </div>
      </form>
    </Card>
  );
}
