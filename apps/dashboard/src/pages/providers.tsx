/**
 * Providers and credential pools (DiTask 7.4). Secrets only exist in the add/rotate
 * password inputs; API responses are rendered as supplied (masked), never unmasked.
 * Presets and request bodies are in ./providers/logic.ts; the form sections and the provider,
 * credential and discovery modals are in ./providers/.
 */
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ProviderSpendCard } from '../components/provider-spend';
import { CredentialBalance, RefreshBalanceButton } from '../components/upstream-balance';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { FormError } from '../components/ui/field';
import { Empty, ErrorState, Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { formatDate } from '../lib/date';
import { errorMessage } from '../lib/errors';
import { currentOrg, useSession } from '../lib/session';
import { useSettings } from '../settings';
import { CredentialModal } from './providers/credential-modal';
import { DiscoveryModal } from './providers/discovery-modal';
import { Badge, BreakerBadge, ProbeNotice } from './providers/fields';
import {
  type Credential,
  DISCOVER_MUTATION_KEY,
  type ProbeResult,
  type Provider,
  PROVIDER_PATH,
  type RuntimeHealth,
} from './providers/logic';
import { ProviderModal } from './providers/provider-modal';

export default function ProvidersPage() {
  const { t } = useTranslation();
  const settings = useSettings();
  useSession();
  const org = currentOrg()?.id ?? '';
  const canWrite = ['OWNER', 'ADMIN'].includes(currentOrg()?.role ?? '');
  const qc = useQueryClient();
  /** `'new'` while the add wizard is open, the provider while its edit form is. */
  const [providerTarget, setProviderTarget] = useState<'new' | Provider>();
  const [credentialTarget, setCredentialTarget] = useState<{
    provider: Provider;
    rotating?: Credential;
  }>();
  const [discoverProvider, setDiscoverProvider] = useState<Provider>();
  const [probe, setProbe] = useState<Record<string, ProbeResult>>({});
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState<unknown>();
  const discovering = useIsMutating({ mutationKey: DISCOVER_MUTATION_KEY(org) }) > 0;

  const providers = useQuery({
    queryKey: ['providers', org],
    queryFn: () => api<Provider[]>(PROVIDER_PATH(org)),
    enabled: Boolean(org),
  });
  const health = useQuery({
    queryKey: ['health', org],
    queryFn: () => api<RuntimeHealth>(`/orgs/${org}/health/runtime`),
    enabled: Boolean(org),
    refetchInterval: 30_000,
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['providers', org] });
    void qc.invalidateQueries({ queryKey: ['health', org] });
  };
  const statusMutation = useMutation({
    mutationFn: ({ provider, credential }: { provider: Provider; credential: Credential }) =>
      api<Provider>(`${PROVIDER_PATH(org, provider.id)}/credentials/${credential.id}`, {
        method: 'PATCH',
        body: { status: credential.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE' },
      }),
    onSuccess: invalidate,
    onError: setActionError,
  });
  const enabledMutation = useMutation({
    mutationFn: (provider: Provider) =>
      api<Provider>(PROVIDER_PATH(org, provider.id), {
        method: 'PATCH',
        body: { enabled: !provider.enabled },
      }),
    onSuccess: invalidate,
    onError: setActionError,
  });
  const remove = useMutation({
    mutationFn: ({ providerId, credentialId }: { providerId: string; credentialId?: string }) =>
      api<undefined>(
        `${PROVIDER_PATH(org, providerId)}${credentialId ? `/credentials/${credentialId}` : ''}`,
        { method: 'DELETE' },
      ),
    onSuccess: invalidate,
    onError: setActionError,
  });
  const test = useMutation({
    mutationFn: ({ providerId, credentialId }: { providerId: string; credentialId?: string }) =>
      api<ProbeResult>(`${PROVIDER_PATH(org, providerId)}/test`, {
        method: 'POST',
        body: credentialId ? { credentialId } : {},
      }),
    onSuccess: (result, variables) => {
      setProbe((old) => ({
        ...old,
        [`${variables.providerId}:${variables.credentialId ?? ''}`]: result,
      }));
    },
    onError: setActionError,
  });
  function startDiscovery(provider: Provider) {
    setActionError(undefined);
    setNotice('');
    setDiscoverProvider(provider);
  }

  if (providers.isPending) return <Loading />;
  if (providers.isError)
    return <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />;

  const rows = providers.data;

  return (
    <section className="enter flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h1 className="text-2xl leading-8 font-semibold">{t('providers.title')}</h1>
          <p className="text-sm text-muted">{t('providers.subtitle')}</p>
        </div>
        {canWrite ? (
          <Button
            className="ms-auto"
            onClick={() => {
              setProviderTarget('new');
            }}
          >
            {t('providers.add')}
          </Button>
        ) : null}
      </div>
      <p className="rounded-lg bg-brand/10 px-3 py-2 text-xs text-muted">
        {t('providers.secretPolicy')}
      </p>
      {notice ? (
        <p role="status" className="rounded-lg bg-good/10 px-3 py-2 text-sm">
          {notice}
        </p>
      ) : null}
      {actionError ? <FormError message={errorMessage(actionError, t)} /> : null}
      {health.data && !health.data.gatewayReachable ? (
        <p className="text-sm text-warn">{t('providers.healthUnavailable')}</p>
      ) : null}

      {rows.length === 0 ? (
        <Card>
          <Empty title={t('providers.empty')}>
            {canWrite ? (
              <Button
                onClick={() => {
                  setProviderTarget('new');
                }}
              >
                {t('providers.add')}
              </Button>
            ) : null}
          </Empty>
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {rows.map((provider) => {
            const runtime = health.data?.providers.find((p) => p.id === provider.id);
            const providerProbe = probe[`${provider.id}:`];
            return (
              <Card
                key={provider.id}
                data-testid={`provider-${provider.slug}`}
                className="flex flex-col gap-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <div>
                    <h2 className="text-lg font-semibold">{provider.name}</h2>
                    <p className="text-xs text-muted" dir="ltr">
                      {provider.type} · {provider.baseUrl}
                    </p>
                  </div>
                  <Badge tone={provider.enabled ? 'good' : 'muted'}>
                    {provider.enabled ? t('providers.enabled') : t('providers.disabled')}
                  </Badge>
                  <BreakerBadge breaker={runtime?.breaker} />
                  {runtime?.breaker ? (
                    <span className="text-xs text-muted">
                      {t('providers.errors', {
                        errors: runtime.breaker.errors,
                        total: runtime.breaker.total,
                      })}
                    </span>
                  ) : null}
                  {canWrite ? (
                    <div className="ms-auto flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        onClick={() => {
                          test.mutate({ providerId: provider.id });
                        }}
                        disabled={test.isPending}
                      >
                        {t('providers.test')}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => {
                          startDiscovery(provider);
                        }}
                        disabled={discovering}
                      >
                        {t('providers.discover')}
                      </Button>
                      {provider.balanceKind ? (
                        <RefreshBalanceButton
                          org={org}
                          providerId={provider.id}
                          onError={setActionError}
                        />
                      ) : null}
                      <Button
                        variant="outline"
                        onClick={() => {
                          setProviderTarget(provider);
                        }}
                      >
                        {t('providers.edit')}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => {
                          enabledMutation.mutate(provider);
                        }}
                      >
                        {provider.enabled ? t('providers.disable') : t('providers.enable')}
                      </Button>
                      <Button
                        variant="ghost"
                        className="text-danger"
                        onClick={() => {
                          if (
                            window.confirm(
                              t('providers.deleteProviderConfirm', {
                                name: provider.name,
                              }),
                            )
                          )
                            remove.mutate({ providerId: provider.id });
                        }}
                      >
                        {t('providers.delete')}
                      </Button>
                    </div>
                  ) : null}
                </div>
                {providerProbe ? <ProbeNotice result={providerProbe} /> : null}
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  <span>
                    {t('providers.proxy')}:{' '}
                    <span dir="ltr">{provider.proxyUrl ?? t('providers.none')}</span>
                  </span>
                  <span>
                    {t('providers.timeoutSummary')}:{' '}
                    {provider.timeouts
                      ? Object.values(provider.timeouts).join(' / ')
                      : t('providers.default')}
                  </span>
                  <span>
                    {t('providers.maxConcurrency')}:{' '}
                    {provider.maxConcurrency ?? t('providers.unlimited')}
                  </span>
                </div>
                {canWrite ? <ProviderSpendCard orgId={org} providerId={provider.id} /> : null}

                <div className="flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="font-medium">{t('providers.credentials')}</h3>
                    <span className="text-xs text-muted">{provider.credentials.length}</span>
                    {canWrite ? (
                      <Button
                        variant="outline"
                        className="ms-auto h-8 text-xs"
                        onClick={() => {
                          setCredentialTarget({ provider });
                        }}
                      >
                        {t('providers.addCredential')}
                      </Button>
                    ) : null}
                  </div>
                  {provider.credentials.length === 0 ? (
                    <p className="text-sm text-muted">{t('providers.noCredentials')}</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[720px] text-sm">
                        <thead className="text-start text-xs text-muted">
                          <tr>
                            <th className="py-2 text-start font-normal">
                              {t('providers.credentialName')}
                            </th>
                            <th className="py-2 text-start font-normal">
                              {t('providers.maskedSecret')}
                            </th>
                            <th className="py-2 text-start font-normal">{t('providers.weight')}</th>
                            <th className="py-2 text-start font-normal">{t('providers.status')}</th>
                            <th className="py-2 text-start font-normal">
                              {t('providers.runtime')}
                            </th>
                            <th className="py-2 text-start font-normal">
                              {t('providers.connection')}
                            </th>
                            {canWrite ? (
                              <th className="py-2 text-start font-normal">
                                {t('providers.actions')}
                              </th>
                            ) : null}
                          </tr>
                        </thead>
                        <tbody>
                          {provider.credentials.map((credential) => {
                            const runtimeCredential = runtime?.credentials.find(
                              (c) => c.id === credential.id,
                            );
                            const cooldown =
                              runtimeCredential?.cooldownUntil ?? credential.cooldownUntil;
                            const credentialProbe = probe[`${provider.id}:${credential.id}`];
                            return (
                              <tr
                                key={credential.id}
                                className="border-t border-border align-top"
                                data-testid={`credential-${credential.id}`}
                              >
                                <td className="py-3 pe-3">
                                  <span className="font-medium">{credential.name}</span>
                                  {credential.headers.length ? (
                                    <span className="block text-xs text-muted" dir="ltr">
                                      {credential.headers.join(', ')}
                                    </span>
                                  ) : null}
                                </td>
                                <td className="py-3 pe-3" dir="ltr">
                                  <code>{credential.secret}</code>
                                  <CredentialBalance balance={credential.balance} />
                                </td>
                                <td className="py-3 pe-3">{credential.weight}</td>
                                <td className="py-3 pe-3">
                                  <Badge tone={credential.status === 'ACTIVE' ? 'good' : 'muted'}>
                                    {t(`providers.credentialStatus.${credential.status}`)}
                                  </Badge>
                                </td>
                                <td className="py-3 pe-3 text-xs">
                                  {cooldown ? (
                                    <span className="text-warn">
                                      {t('providers.cooldownUntil', {
                                        date: formatDate(cooldown, {
                                          calendar: settings.calendar,
                                          lang: settings.lang,
                                          time: true,
                                        }),
                                      })}
                                    </span>
                                  ) : runtimeCredential?.disabledUntil ? (
                                    <span className="text-danger">
                                      {t('providers.runtimeDisabled', {
                                        reason: runtimeCredential.disabledReason ?? '',
                                      })}
                                    </span>
                                  ) : (
                                    t('providers.healthy')
                                  )}
                                  {runtimeCredential?.lockouts.map((lockout) => (
                                    <span
                                      key={lockout.modelId}
                                      className="block text-warn"
                                      dir="ltr"
                                    >
                                      {lockout.modelId}
                                    </span>
                                  ))}
                                </td>
                                <td className="py-3 pe-3 text-xs" dir="ltr">
                                  {credential.proxyUrl ?? t('providers.inherited')}
                                </td>
                                {canWrite ? (
                                  <td className="py-3">
                                    <div className="flex flex-wrap gap-1">
                                      <Button
                                        className="h-7 px-2 text-xs"
                                        variant="outline"
                                        onClick={() => {
                                          test.mutate({
                                            providerId: provider.id,
                                            credentialId: credential.id,
                                          });
                                        }}
                                      >
                                        {t('providers.test')}
                                      </Button>
                                      <Button
                                        className="h-7 px-2 text-xs"
                                        variant="outline"
                                        onClick={() => {
                                          statusMutation.mutate({ provider, credential });
                                        }}
                                      >
                                        {credential.status === 'ACTIVE'
                                          ? t('providers.disable')
                                          : t('providers.enable')}
                                      </Button>
                                      <Button
                                        className="h-7 px-2 text-xs"
                                        variant="outline"
                                        onClick={() => {
                                          setCredentialTarget({
                                            provider,
                                            rotating: credential,
                                          });
                                        }}
                                      >
                                        {t('providers.rotate')}
                                      </Button>
                                      <Button
                                        className="h-7 px-2 text-xs text-danger"
                                        variant="ghost"
                                        onClick={() => {
                                          if (
                                            window.confirm(
                                              t('providers.deleteCredentialConfirm', {
                                                name: credential.name,
                                              }),
                                            )
                                          )
                                            remove.mutate({
                                              providerId: provider.id,
                                              credentialId: credential.id,
                                            });
                                        }}
                                      >
                                        {t('providers.delete')}
                                      </Button>
                                    </div>
                                    {credentialProbe ? (
                                      <div className="mt-2 max-w-xs">
                                        <ProbeNotice result={credentialProbe} />
                                      </div>
                                    ) : null}
                                  </td>
                                ) : null}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <ProviderModal
        org={org}
        target={providerTarget}
        onClose={() => {
          setProviderTarget(undefined);
        }}
        onSaved={() => {
          invalidate();
          setProviderTarget(undefined);
        }}
      />

      {credentialTarget ? (
        <CredentialModal
          org={org}
          provider={credentialTarget.provider}
          rotating={credentialTarget.rotating}
          onClose={() => {
            setCredentialTarget(undefined);
          }}
          onSaved={() => {
            invalidate();
            setCredentialTarget(undefined);
          }}
        />
      ) : null}

      {discoverProvider ? (
        <DiscoveryModal
          key={discoverProvider.id}
          org={org}
          provider={discoverProvider}
          onClose={() => {
            setDiscoverProvider(undefined);
          }}
          onAdded={(added) => {
            setNotice(added);
            setDiscoverProvider(undefined);
            invalidate();
          }}
          onError={setActionError}
        />
      ) : null}
    </section>
  );
}
