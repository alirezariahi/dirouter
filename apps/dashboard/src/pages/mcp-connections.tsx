/**
 * Per-user MCP connections on the MCP page (card 38.1).
 *
 * - My connections: the servers set to per-user OAuth and the signed-in user's connection to each;
 *   Connect runs the consent at the server's authorization server and comes back to /mcp with
 *   `code`, `state` and `iss`, which the control API checks before it stores the tokens.
 * - For administrators (`mcp:write`): turn per-user OAuth on for a server (the organization's
 *   client registration), and see or revoke the users' connections of each such server.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Section, selectClass } from '../components/s2/common';
import { Button } from '../components/ui/button';
import { Field, FormError } from '../components/ui/field';
import { api } from '../lib/api';
import { formatDate } from '../lib/date';
import { errorMessage } from '../lib/errors';
import type { SubmitEvent } from '../lib/form';
import { listOf, useFormat } from '../lib/s2-format';

export interface MyConnection {
  serverId: string;
  name: string;
  slug: string;
  status: 'connected' | 'expired' | 'not_connected';
  connectedAt: string | null;
}
interface UserConnection {
  userId: string;
  email: string;
  name: string;
  status: string;
  connectedAt: string;
}
interface ServerOption {
  id: string;
  name: string;
  slug: string;
  transport: string;
  oauth?: { perUser?: boolean } | null;
}

/** The server a consent is under way for, across the trip to the authorization server. */
export const PENDING_KEY = 'dirouter.dashboard.mcp-connect';

export function McpConnectionsSection({ base, canWrite }: { base: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const params = new URLSearchParams(window.location.search);
  const requested = params.get('connect');
  const [notice, setNotice] = useState<string>();

  const mine = useQuery({
    queryKey: ['mcp-connections', base],
    queryFn: () => api<unknown>(`${base}/mcp/connections`),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['mcp-connections', base] });

  // Back from the authorization server: finish the consent once.
  const finished = useRef(false);
  useEffect(() => {
    const code = params.get('code');
    const state = params.get('state');
    const serverId = sessionStorage.getItem(PENDING_KEY);
    if (finished.current || !code || !state || !serverId) return;
    finished.current = true;
    sessionStorage.removeItem(PENDING_KEY);
    window.history.replaceState(null, '', window.location.pathname);
    setNotice(t('mcpConnections.finishing'));
    const iss = params.get('iss');
    api(`${base}/mcp/connections/${serverId}/callback`, {
      method: 'POST',
      body: { code, state, ...(iss ? { iss } : {}) },
    })
      .then(() => {
        setNotice(t('mcpConnections.finished'));
        return refresh();
      })
      .catch((error: unknown) => {
        setNotice(errorMessage(error, t));
      });
    // Runs once on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = useMutation({
    mutationFn: (serverId: string) =>
      api<{ authorizationUrl: string }>(`${base}/mcp/connections/${serverId}/authorize`, {
        method: 'POST',
        body: { redirectUri: `${window.location.origin}${window.location.pathname}` },
      }),
    onSuccess: (result, serverId) => {
      sessionStorage.setItem(PENDING_KEY, serverId);
      window.location.assign(result.authorizationUrl);
    },
  });
  const disconnect = useMutation({
    mutationFn: (serverId: string) =>
      api(`${base}/mcp/connections/${serverId}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  const connections = listOf<MyConnection>(mine.data);
  const failure = connect.error ?? disconnect.error;
  return (
    <>
      <Section title={t('mcpConnections.mine')} help={t('mcpConnections.mineHelp')}>
        {notice ? <p className="text-sm text-fg-2">{notice}</p> : null}
        <FormError message={failure ? errorMessage(failure, t) : undefined} />
        {connections.length === 0 ? (
          <p className="text-sm text-muted">{t('mcpConnections.none')}</p>
        ) : (
          <ul data-testid="mcp-my-connections" className="flex flex-col gap-2">
            {connections.map((c) => (
              <li
                key={c.serverId}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 ${
                  requested === c.serverId ? 'bg-surface-2' : ''
                }`}
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {c.name} <span className="font-mono text-xs text-muted">{c.slug}</span>
                  </p>
                  <p className="text-xs text-muted">
                    {t(`mcpConnections.status.${c.status}`)}
                    {requested === c.serverId && c.status !== 'connected'
                      ? ` · ${t('mcpConnections.requested')}`
                      : ''}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    variant={c.status === 'connected' ? 'outline' : 'primary'}
                    disabled={connect.isPending}
                    onClick={() => {
                      connect.mutate(c.serverId);
                    }}
                  >
                    {c.status === 'not_connected'
                      ? t('mcpConnections.connect')
                      : t('mcpConnections.reconnect')}
                  </Button>
                  {c.status !== 'not_connected' ? (
                    <Button
                      variant="ghost"
                      disabled={disconnect.isPending}
                      onClick={() => {
                        disconnect.mutate(c.serverId);
                      }}
                    >
                      {t('mcpConnections.disconnect')}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {canWrite ? <PerUserAdmin base={base} onChanged={refresh} /> : null}
    </>
  );
}

/** Per-user OAuth on a server, and the users' connections of each such server. */
function PerUserAdmin({ base, onChanged }: { base: string; onChanged: () => unknown }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const servers = useQuery({
    queryKey: ['mcp-servers-oauth', base],
    queryFn: () => api<unknown>(`${base}/mcp/servers`),
  });
  const list = listOf<ServerOption>(servers.data).filter((s) => s.transport !== 'a2a');
  const perUser = list.filter((s) => s.oauth?.perUser);
  const [serverId, setServerId] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [scope, setScope] = useState('');
  const chosen = serverId || list[0]?.id || '';

  const enable = useMutation({
    mutationFn: () =>
      api(`${base}/mcp/servers/${chosen}`, {
        method: 'PATCH',
        body: {
          oauth: {
            grantType: 'authorization_code',
            clientId: clientId.trim(),
            ...(clientSecret ? { clientSecret } : {}),
            ...(scope.trim() ? { scope: scope.trim() } : {}),
            perUser: true,
          },
        },
      }),
    onSuccess: () => {
      setClientSecret('');
      void qc.invalidateQueries({ queryKey: ['mcp-servers-oauth', base] });
      void qc.invalidateQueries({ queryKey: ['mcp-servers'] });
      void onChanged();
    },
  });
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    enable.mutate();
  };

  return (
    <Section title={t('mcpConnections.perUser')} help={t('mcpConnections.perUserHelp')}>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={submit}>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-medium text-fg-2">{t('mcpConnections.server')}</span>
          <select
            className={selectClass}
            value={chosen}
            onChange={(e) => {
              setServerId(e.target.value);
            }}
          >
            {list.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.slug})
              </option>
            ))}
          </select>
        </label>
        <Field
          label={t('mcpConnections.clientId')}
          name="mcp-oauth-client-id"
          required
          value={clientId}
          onChange={(e) => {
            setClientId(e.target.value);
          }}
        />
        <Field
          label={t('mcpConnections.clientSecret')}
          name="mcp-oauth-client-secret"
          type="password"
          autoComplete="off"
          value={clientSecret}
          onChange={(e) => {
            setClientSecret(e.target.value);
          }}
        />
        <Field
          label={t('mcpConnections.scope')}
          name="mcp-oauth-scope"
          value={scope}
          onChange={(e) => {
            setScope(e.target.value);
          }}
        />
        <div className="sm:col-span-2">
          <Button type="submit" disabled={!chosen || !clientId.trim() || enable.isPending}>
            {t('mcpConnections.enable')}
          </Button>
          <FormError message={enable.error ? errorMessage(enable.error, t) : undefined} />
        </div>
      </form>
      {perUser.map((s) => (
        <ServerConnections key={s.id} base={base} server={s} />
      ))}
    </Section>
  );
}

function ServerConnections({ base, server }: { base: string; server: ServerOption }) {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const qc = useQueryClient();
  const key = ['mcp-server-connections', base, server.id];
  const users = useQuery({
    queryKey: key,
    queryFn: () => api<unknown>(`${base}/mcp/servers/${server.id}/connections`),
  });
  const revoke = useMutation({
    mutationFn: (userId: string) =>
      api(`${base}/mcp/servers/${server.id}/connections/${userId}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const rows = listOf<UserConnection>(users.data);
  return (
    <div data-testid={`mcp-user-connections-${server.slug}`} className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">
        {t('mcpConnections.users')}: {server.name}
      </h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{t('mcpConnections.noUsers')}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map((u) => (
            <li key={u.userId} className="flex items-center justify-between gap-3 text-sm">
              <span>
                {u.name} <span className="text-muted">{u.email}</span> ·{' '}
                {t(`mcpConnections.status.${u.status}`, { defaultValue: u.status })} ·{' '}
                {t('mcpConnections.connectedAt', { date: formatDate(u.connectedAt, settings) })}
              </span>
              <Button
                variant="ghost"
                disabled={revoke.isPending}
                onClick={() => {
                  revoke.mutate(u.userId);
                }}
              >
                {t('mcpConnections.revokeUser')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
