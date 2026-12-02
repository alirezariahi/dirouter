/**
 * Management keys of the provisioning API (card 36.3): the customer's own backend uses one to
 * create API keys for its users, with limits and a budget, and to read the balance and usage.
 * A management key is shown once, can be revoked here, and cannot send model requests.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type SyntheticEvent, useState } from 'react';

import { API_URL } from '../config';
import { api } from '../lib/api';
import { date } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { useSigninText } from '../lib/i18n-signin';
import { orgId } from '../lib/session';
import { Button, Card, CopyBlock, Field, Mono, Notice } from '../lib/ui';

interface ManagementKey {
  id: string;
  name: string;
  prefix: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** What the customer's backend sends to give one of its users a key with a monthly budget. */
const sample = (key: string) =>
  [
    `curl -X POST ${API_URL}/provisioning/keys \\`,
    `  -H "Authorization: Bearer ${key}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '{"name":"user-1001","rpm":60,"budgets":[{"period":"monthly","limitUsd":"25"}]}'`,
  ].join('\n');

export function ManagementKeysCard({ verified = true }: { verified?: boolean }) {
  const { t, lang } = useI18n();
  const s = useSigninText();
  const client = useQueryClient();
  const org = orgId();
  const keys = useQuery({
    queryKey: ['management-keys', org],
    queryFn: () => api<ManagementKey[]>(`/orgs/${org}/management-keys`),
  });
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState<string>();

  const create = useMutation({
    mutationFn: () =>
      api<{ key: string }>(`/orgs/${org}/management-keys`, {
        method: 'POST',
        body: { name: name || 'backend' },
      }),
    onSuccess: (created) => {
      setFresh(created.key);
      setName('');
      void client.invalidateQueries({ queryKey: ['management-keys', org] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/orgs/${org}/management-keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['management-keys', org] }),
  });

  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    create.mutate();
  };
  return (
    <Card title={s.managementKeys}>
      <p className="mb-4 text-sm text-stone-600">{s.managementKeysHint}</p>
      <form className="flex items-end gap-3" onSubmit={submit}>
        <div className="flex-1">
          <Field
            label={s.managementKeyName}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
            maxLength={100}
          />
        </div>
        <Button type="submit" disabled={create.isPending || !verified}>
          {s.createManagementKey}
        </Button>
      </form>
      {create.error && <Notice tone="error">{create.error.message}</Notice>}
      {fresh && (
        <div className="mt-4 space-y-2">
          <Notice tone="success">{s.managementKeyOnce}</Notice>
          <CopyBlock text={fresh} />
          <p className="text-sm text-stone-600">{s.apiDocs}</p>
          <CopyBlock text={sample(fresh)} />
        </div>
      )}
      {keys.isSuccess && keys.data.length === 0 && (
        <div className="mt-4">
          <Notice>{s.noManagementKeys}</Notice>
        </div>
      )}
      <ul className="mt-2 divide-y divide-stone-100">
        {(keys.data ?? []).map((k) => (
          <li key={k.id} className="flex items-center justify-between gap-4 py-3">
            <div>
              <p className="font-medium text-stone-900">{k.name}</p>
              <p className="text-xs text-stone-500">
                <Mono>{k.prefix}…</Mono> · {date(k.createdAt, lang)} · {s.expires}:{' '}
                {k.expiresAt ? date(k.expiresAt, lang) : s.never}
                {k.lastUsedAt ? ` · ${s.lastUsed}: ${date(k.lastUsedAt, lang)}` : ''}
              </p>
            </div>
            <Button
              variant="danger"
              onClick={() => {
                revoke.mutate(k.id);
              }}
              disabled={revoke.isPending}
            >
              {t.revoke}
            </Button>
          </li>
        ))}
      </ul>
      {revoke.error && <Notice tone="error">{revoke.error.message}</Notice>}
    </Card>
  );
}
