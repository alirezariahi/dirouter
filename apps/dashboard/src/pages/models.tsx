/**
 * Model, alias and combo management. The editors live in ./models/ (one file each); validation and
 * the routing preview are pure functions in ./models/logic.ts.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '../components/ui/card';
import { Empty, ErrorState, Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { can, currentOrg, useSession } from '../lib/session';
import { CatalogSync } from '../components/catalog-sync';
import { AliasEditor } from './models/alias-editor';
import { CatalogTable } from './models/catalog-table';
import { ComboEditor } from './models/combo-editor';
import { Actions } from './models/fields';
import {
  type Alias,
  type Catalog,
  type Combo,
  type Model,
  type Provider,
  type Resources,
} from './models/logic';
import { ModelEditor } from './models/model-editor';

export default function ModelsPage() {
  const { t } = useTranslation();
  useSession();
  const org = currentOrg();
  const query = useQuery({
    queryKey: ['model-management', org?.id],
    enabled: Boolean(org),
    queryFn: async (): Promise<Resources> => {
      const base = `/orgs/${org?.id ?? ''}`;
      const [models, aliases, combos, providers, catalog] = await Promise.all([
        api<Model[]>(`${base}/models`),
        api<Alias[]>(`${base}/aliases`),
        api<Combo[]>(`${base}/combos`),
        api<Provider[]>(`${base}/providers`),
        api<Catalog>(`${base}/catalog`),
      ]);
      return { models, aliases, combos, providers, catalog };
    },
  });
  const [editor, setEditor] = useState<'model' | 'alias' | 'combo'>();
  const [selectedModel, setSelectedModel] = useState<Model>();
  const [selectedAlias, setSelectedAlias] = useState<Alias>();
  const [selectedCombo, setSelectedCombo] = useState<Combo>();
  const [actionError, setActionError] = useState<string>();
  const data = query.data;
  const names = data
    ? [...data.models, ...data.aliases, ...data.combos].map((item) => item.slug)
    : [];
  const saved = async () => {
    setEditor(undefined);
    setSelectedModel(undefined);
    setSelectedAlias(undefined);
    setSelectedCombo(undefined);
    await query.refetch();
  };
  const cancel = () => {
    setEditor(undefined);
    setSelectedModel(undefined);
    setSelectedAlias(undefined);
    setSelectedCombo(undefined);
  };
  const remove = async (kind: 'models' | 'aliases' | 'combos', id: string) => {
    if (!window.confirm(t('models.confirmDelete'))) return;
    try {
      await api(`/orgs/${org?.id ?? ''}/${kind}/${id}`, { method: 'DELETE' });
      setActionError(undefined);
      await query.refetch();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : t('state.error'));
    }
  };
  const openModel = (model?: Model) => {
    setSelectedModel(model);
    setEditor('model');
  };
  const openAlias = (alias?: Alias) => {
    setSelectedAlias(alias);
    setEditor('alias');
  };
  const openCombo = (combo?: Combo) => {
    setSelectedCombo(combo);
    setEditor('combo');
  };
  const comboName = (id: string) => data?.combos.find((combo) => combo.id === id)?.slug ?? id;
  const modelName = (id: string) => data?.models.find((model) => model.id === id)?.slug ?? id;

  return (
    <section className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl leading-8 font-semibold">{t('models.title')}</h1>
          <p className="text-sm text-muted">{t('models.subtitle')}</p>
        </div>
        {data && (
          <span className="text-xs text-muted">
            {t('models.catalogVersion', {
              version: data.catalog.version,
              currency: data.catalog.currency,
            })}
          </span>
        )}
      </div>
      {actionError && (
        <p
          role="alert"
          className="rounded border border-danger/40 bg-danger/10 p-2 text-sm text-danger"
        >
          {actionError}
        </p>
      )}
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !data ? (
        <Loading />
      ) : (
        <>
          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-medium">{t('models.models')}</h2>
              <button
                type="button"
                onClick={() => {
                  openModel();
                }}
                className="h-9 rounded bg-brand px-3 text-sm text-brand-fg"
              >
                {t('models.newModel')}
              </button>
            </div>
            <CatalogTable
              models={data.models}
              onEdit={(model) => {
                openModel(model);
              }}
              onDelete={(model) => void remove('models', model.id)}
            />
          </section>
          <div className="grid items-start gap-4 xl:grid-cols-2">
            <section className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-medium">{t('models.aliases')}</h2>
                <button
                  type="button"
                  onClick={() => {
                    openAlias();
                  }}
                  className="rounded border border-border px-3 py-1.5 text-sm"
                >
                  {t('models.newAlias')}
                </button>
              </div>
              <Card className="p-0">
                {data.aliases.length === 0 ? (
                  <Empty title={t('models.noAliases')} />
                ) : (
                  <ul>
                    {data.aliases.map((alias) => (
                      <li
                        key={alias.id}
                        className="flex items-center gap-2 border-b border-border/60 p-3 last:border-0"
                      >
                        <div className="min-w-0 flex-1">
                          <code dir="ltr">{alias.slug}</code>
                          <p className="text-xs text-muted">
                            →{' '}
                            {alias.target.kind === 'model'
                              ? modelName(alias.target.modelId)
                              : comboName(alias.target.comboId)}
                          </p>
                        </div>
                        <Actions
                          onEdit={() => {
                            openAlias(alias);
                          }}
                          onDelete={() => void remove('aliases', alias.id)}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </section>
            <section className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-medium">{t('models.combos')}</h2>
                <button
                  type="button"
                  onClick={() => {
                    openCombo();
                  }}
                  className="rounded border border-border px-3 py-1.5 text-sm"
                >
                  {t('models.newCombo')}
                </button>
              </div>
              <Card className="p-0">
                {data.combos.length === 0 ? (
                  <Empty title={t('models.noCombos')} />
                ) : (
                  <ul>
                    {data.combos.map((combo) => (
                      <li
                        key={combo.id}
                        className="flex items-center gap-2 border-b border-border/60 p-3 last:border-0"
                      >
                        <div className="min-w-0 flex-1">
                          <code dir="ltr">{combo.slug}</code>
                          <p className="text-xs text-muted">
                            {t(`models.strategyType.${combo.strategy}`)} ·{' '}
                            {t('models.targetCount', {
                              count: combo.targets.length,
                            })}
                          </p>
                        </div>
                        <Actions
                          onEdit={() => {
                            openCombo(combo);
                          }}
                          onDelete={() => void remove('combos', combo.id)}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </section>
          </div>
          {editor === 'combo' && (
            <ComboEditor
              key={selectedCombo?.id ?? 'new'}
              initial={selectedCombo}
              models={data.models}
              names={selectedCombo ? names.filter((name) => name !== selectedCombo.slug) : names}
              onCancel={cancel}
              onSaved={saved}
            />
          )}
          {editor === 'model' && (
            <ModelEditor
              key={selectedModel?.id ?? 'new'}
              initial={selectedModel}
              resources={data}
              names={selectedModel ? names.filter((name) => name !== selectedModel.slug) : names}
              onCancel={cancel}
              onSaved={saved}
            />
          )}
          {editor === 'alias' && (
            <AliasEditor
              key={selectedAlias?.id ?? 'new'}
              initial={selectedAlias}
              resources={data}
              names={selectedAlias ? names.filter((name) => name !== selectedAlias.slug) : names}
              onCancel={cancel}
              onSaved={saved}
            />
          )}
          {org && <CatalogSync base={`/orgs/${org.id}`} canManage={can(org, 'models:write')} />}
        </>
      )}
    </section>
  );
}

/** Exported for focused client/server-equivalence tests. */
