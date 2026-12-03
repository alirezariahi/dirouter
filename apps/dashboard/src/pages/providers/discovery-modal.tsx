/** Lists the models a provider serves and adds the selected ones to the catalog. */
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Field } from '../../components/ui/field';
import { Empty, Loading } from '../../components/ui/states';
import { api } from '../../lib/api';
import { Badge, ProbeNotice } from './fields';
import {
  type DiscoveredModel,
  type Discovery,
  DISCOVER_MUTATION_KEY,
  type Provider,
  PROVIDER_PATH,
} from './logic';

/** Mounted per opening: discovery for `provider` starts as the modal opens. */
export function DiscoveryModal({
  org,
  provider,
  onClose,
  onAdded,
  onError,
}: {
  org: string;
  provider: Provider;
  onClose: () => void;
  /** The selected models were added; `notice` reports how many. */
  onAdded: (notice: string) => void;
  /** Discovery or adding a model failed; shown in the page's error banner. */
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const [discovery, setDiscovery] = useState<Discovery>();
  const [addModelForms, setAddModelForms] = useState<
    Record<string, { inputPerMTok: string; outputPerMTok: string }>
  >({});
  const [addingModel, setAddingModel] = useState('');
  const discover = useMutation({
    mutationKey: DISCOVER_MUTATION_KEY(org),
    mutationFn: (providerId: string) =>
      api<Discovery>(`${PROVIDER_PATH(org, providerId)}/discover`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      setDiscovery(result);
      setAddModelForms({});
    },
    onError,
  });
  const addModels = useMutation({
    mutationFn: async () => {
      if (!discovery) return 0;
      let added = 0;
      const failures: string[] = [];
      for (const model of discovery.models) {
        const pricing = addModelForms[model.upstreamModel];
        if (!pricing || model.inCatalog) continue;
        setAddingModel(model.upstreamModel);
        try {
          await api(`/orgs/${org}/models`, {
            method: 'POST',
            body: {
              providerId: provider.id,
              upstreamModel: model.upstreamModel,
              ...(model.catalog
                ? { catalogKey: model.catalog.key }
                : {
                    pricing: {
                      inputPerMTok: pricing.inputPerMTok.trim(),
                      outputPerMTok: pricing.outputPerMTok.trim(),
                    },
                  }),
            },
          });
          added += 1;
        } catch {
          failures.push(model.upstreamModel);
        }
      }
      if (failures.length)
        throw new Error(t('providers.modelAddFailed', { models: failures.join(', ') }));
      return added;
    },
    onSuccess: (added) => {
      onAdded(t('providers.modelsAdded', { count: added }));
    },
    onError,
    onSettled: () => {
      setAddingModel('');
    },
  });

  // Discovery starts when the modal opens. The ref keeps StrictMode's repeated effect run from
  // posting a second discovery.
  const started = useRef(false);
  const { mutate: startDiscovery } = discover;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    startDiscovery(provider.id);
  }, [startDiscovery, provider.id]);

  function toggleModel(model: DiscoveredModel, checked: boolean) {
    setAddModelForms((old) => {
      const next = { ...old };
      if (checked)
        next[model.upstreamModel] = old[model.upstreamModel] ?? {
          inputPerMTok: '0',
          outputPerMTok: '0',
        };
      else {
        const { [model.upstreamModel]: _removed, ...rest } = next;
        return rest;
      }
      return next;
    });
  }

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/50 backdrop-blur-[2px] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('providers.discover')}
    >
      <Card className="mx-auto my-8 w-full max-w-2xl">
        <div className="mb-4 flex items-center gap-3">
          <div>
            <h2 className="text-xl font-semibold">{t('providers.discoveredModels')}</h2>
            <p className="text-sm text-muted">{provider.name}</p>
          </div>
          <Button
            variant="ghost"
            className="ms-auto"
            aria-label={t('providers.close')}
            onClick={onClose}
          >
            ×
          </Button>
        </div>
        {discover.isPending ? <Loading /> : null}
        {discovery ? (
          <div className="flex flex-col gap-3">
            <ProbeNotice result={discovery} />
            <p className="text-xs text-muted">{t('providers.discoveryHelp')}</p>
            {discovery.models.length === 0 ? (
              <Empty title={t('providers.noModels')} />
            ) : (
              <ul className="max-h-80 divide-y divide-border overflow-y-auto">
                {discovery.models.map((model) => {
                  const selectable = !model.inCatalog;
                  const selected = Boolean(addModelForms[model.upstreamModel]);
                  return (
                    <li key={model.upstreamModel} className="flex flex-col gap-2 py-3">
                      <div className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          aria-label={t('providers.selectModel', {
                            model: model.upstreamModel,
                          })}
                          disabled={!selectable}
                          checked={selected}
                          onChange={(e) => {
                            toggleModel(model, e.target.checked);
                          }}
                        />
                        <code dir="ltr">{model.upstreamModel}</code>
                        {model.inCatalog ? (
                          <Badge tone="muted">{t('providers.inCatalog')}</Badge>
                        ) : model.catalog ? (
                          <Badge tone="good">{t('providers.newModel')}</Badge>
                        ) : (
                          <Badge tone="warn">{t('providers.pricingRequired')}</Badge>
                        )}
                        {model.catalog?.contextWindow ? (
                          <span className="ms-auto text-xs text-muted">
                            {model.catalog.contextWindow.toLocaleString()} {t('providers.tokens')}
                          </span>
                        ) : null}
                      </div>
                      {selected && !model.catalog ? (
                        <div className="grid gap-2 ps-7 sm:grid-cols-2">
                          <Field
                            label={t('providers.inputPrice')}
                            aria-label={t('providers.inputPriceFor', {
                              model: model.upstreamModel,
                            })}
                            type="number"
                            min={0}
                            step="any"
                            required
                            value={addModelForms[model.upstreamModel]?.inputPerMTok ?? '0'}
                            onChange={(e) => {
                              const value = e.target.value;
                              setAddModelForms((old) => ({
                                ...old,
                                [model.upstreamModel]: {
                                  inputPerMTok: value,
                                  outputPerMTok: old[model.upstreamModel]?.outputPerMTok ?? '0',
                                },
                              }));
                            }}
                            dir="ltr"
                          />
                          <Field
                            label={t('providers.outputPrice')}
                            aria-label={t('providers.outputPriceFor', {
                              model: model.upstreamModel,
                            })}
                            type="number"
                            min={0}
                            step="any"
                            required
                            value={addModelForms[model.upstreamModel]?.outputPerMTok ?? '0'}
                            onChange={(e) => {
                              const value = e.target.value;
                              setAddModelForms((old) => ({
                                ...old,
                                [model.upstreamModel]: {
                                  inputPerMTok: old[model.upstreamModel]?.inputPerMTok ?? '0',
                                  outputPerMTok: value,
                                },
                              }));
                            }}
                            dir="ltr"
                          />
                        </div>
                      ) : null}
                      {addingModel === model.upstreamModel ? (
                        <span className="ps-7 text-xs text-muted">
                          {t('providers.addingModel')}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                {t('providers.cancel')}
              </Button>
              <Button
                disabled={addModels.isPending || Object.keys(addModelForms).length === 0}
                onClick={() => {
                  addModels.mutate();
                }}
              >
                {t('providers.addSelected')}
              </Button>
            </div>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
