/**
 * Your own provider keys (BYOK, card 35.8): register a key for a provider the platform offers and
 * requests for that provider's models run on it, for a fee instead of the model price. The key is
 * sent once and stored encrypted; afterwards only its last four characters are shown. Fallback to
 * the platform's capacity (at the normal price) is off unless switched on per key.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type SyntheticEvent, useState } from 'react';

import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, Field, Mono, Notice } from '../lib/ui';

export interface ByokOverview {
  enabled: boolean;
  feePercent: string;
  providers: { id: string; slug: string; name: string; type: string; models: string[] }[];
  keys: {
    id: string;
    providerId: string;
    provider: { slug: string; name: string } | null;
    name: string;
    secret: string;
    baseUrl: string | null;
    enabled: boolean;
    fallback: boolean;
  }[];
}

const trimPercent = (value: string) => value.replace(/\.?0+$/, '') || '0';

export function ByokPage() {
  const { t } = useI18n();
  const client = useQueryClient();
  const org = orgId();
  const overview = useQuery({
    queryKey: ['byok', org],
    queryFn: () => api<ByokOverview>(`/orgs/${org}/byok`),
  });
  const refresh = () => client.invalidateQueries({ queryKey: ['byok', org] });
  const [providerId, setProviderId] = useState('');
  const [secret, setSecret] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [fallback, setFallback] = useState(false);

  const data = overview.data;
  const free = (data?.providers ?? []).filter(
    (p) => !data?.keys.some((k) => k.providerId === p.id),
  );
  const chosen = free.find((p) => p.id === providerId) ?? free[0];

  const create = useMutation({
    mutationFn: () =>
      api(`/orgs/${org}/byok/keys`, {
        method: 'POST',
        body: {
          providerId: chosen?.id,
          secret: secret.trim(),
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          fallback,
        },
      }),
    onSuccess: () => {
      // The key is not kept in the page once it is stored.
      setSecret('');
      setBaseUrl('');
      setFallback(false);
      return refresh();
    },
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/orgs/${org}/byok/keys/${id}`, { method: 'PATCH', body }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/orgs/${org}/byok/keys/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    create.mutate();
  };
  const busy = patch.isPending || remove.isPending;
  const failure = patch.error ?? remove.error;

  if (overview.isLoading) return <p className="text-sm text-stone-500">{t.loading}</p>;
  if (overview.error) return <Notice tone="error">{overview.error.message}</Notice>;
  if (!data?.enabled) return <Notice>{t.byokOff}</Notice>;

  return (
    <div className="space-y-6">
      <Notice>{t.byokIntro.replace('{fee}', trimPercent(data.feePercent))}</Notice>

      <Card title={t.byokKeys}>
        {data.keys.length === 0 && <Notice>{t.byokNone}</Notice>}
        {failure && <Notice tone="error">{failure.message}</Notice>}
        <ul className="divide-y divide-stone-100">
          {data.keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-4 py-3">
              <div>
                <p className="font-medium text-stone-900">
                  {k.provider?.name ?? t.byokProviderGone}
                  {!k.enabled && (
                    <span className="ms-2 text-xs text-stone-500">{t.byokPaused}</span>
                  )}
                </p>
                <p className="text-xs text-stone-500">
                  <Mono>{k.secret}</Mono>
                  {k.baseUrl ? (
                    <>
                      {' · '}
                      <Mono>{k.baseUrl}</Mono>
                    </>
                  ) : null}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={k.fallback}
                    disabled={busy}
                    aria-label={`${t.byokFallback}: ${k.provider?.name ?? k.name}`}
                    onChange={(e) => {
                      patch.mutate({ id: k.id, body: { fallback: e.target.checked } });
                    }}
                  />
                  {t.byokFallback}
                </label>
                <Button
                  variant="quiet"
                  disabled={busy}
                  onClick={() => {
                    patch.mutate({ id: k.id, body: { enabled: !k.enabled } });
                  }}
                >
                  {k.enabled ? t.byokPause : t.byokResume}
                </Button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    remove.mutate(k.id);
                  }}
                >
                  {t.byokDelete}
                </Button>
              </div>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-stone-500">{t.byokFallbackHelp}</p>
      </Card>

      <Card title={t.byokAdd}>
        {free.length === 0 ? (
          <Notice>{t.byokAllCovered}</Notice>
        ) : (
          <form className="space-y-3" onSubmit={submit}>
            <label className="block text-sm">
              <span className="mb-1 block text-stone-600">{t.byokProvider}</span>
              <select
                className="w-full rounded-md border border-stone-300 bg-white px-3 py-2"
                value={chosen?.id ?? ''}
                onChange={(e) => {
                  setProviderId(e.target.value);
                }}
              >
                {free.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.models.join(', ')})
                  </option>
                ))}
              </select>
            </label>
            <Field
              label={t.byokSecret}
              type="password"
              autoComplete="off"
              required
              minLength={8}
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
              }}
            />
            <Field
              label={t.byokBaseUrl}
              type="url"
              dir="ltr"
              placeholder="https://"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
              }}
            />
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={fallback}
                onChange={(e) => {
                  setFallback(e.target.checked);
                }}
              />
              {t.byokFallback}
            </label>
            <Button type="submit" disabled={create.isPending || secret.trim().length < 8}>
              {t.byokSave}
            </Button>
            {create.error && <Notice tone="error">{create.error.message}</Notice>}
          </form>
        )}
      </Card>
    </div>
  );
}
