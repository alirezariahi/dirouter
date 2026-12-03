/**
 * My connections (card 38.1): the organization's MCP servers that work with each user's own
 * account, and the signed-in user's connection to each. Connecting runs the OAuth consent at the
 * server's authorization server and comes back here with `code`, `state` and `iss`; the control
 * API checks the issuer, redeems the code and keeps the tokens in its vault. Disconnecting removes
 * them from the vault. A gateway error for a missing connection links here with `?connect=<id>`.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { api } from '../lib/api';
import { useConnectionsText } from '../lib/i18n-connections';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, Mono, Notice } from '../lib/ui';

export interface McpConnection {
  serverId: string;
  name: string;
  slug: string;
  url: string;
  enabled: boolean;
  status: 'connected' | 'expired' | 'not_connected';
  scope: string | null;
  expiresAt: string | null;
  connectedAt: string | null;
  lastRefreshedAt: string | null;
  lastUsedAt: string | null;
}

/** The server a consent is under way for, across the trip to the authorization server. */
export const PENDING_KEY = 'dirouter.portal.mcp-connect';

const callbackUrl = () => `${window.location.origin}/app/connections`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

export function ConnectionsPage() {
  const { t } = useI18n();
  const c = useConnectionsText();
  const client = useQueryClient();
  const org = orgId();
  const params = new URLSearchParams(window.location.search);
  const requested = params.get('connect');
  const [notice, setNotice] = useState<{ tone: 'error' | 'info'; text: string }>();

  const list = useQuery({
    queryKey: ['mcp-connections', org],
    queryFn: () => api<McpConnection[]>(`/orgs/${org}/mcp/connections`),
  });
  const refresh = () => client.invalidateQueries({ queryKey: ['mcp-connections', org] });

  // Back from the authorization server: finish the consent once.
  const finished = useRef(false);
  useEffect(() => {
    const code = params.get('code');
    const state = params.get('state');
    const serverId = sessionStorage.getItem(PENDING_KEY);
    if (finished.current || !code || !state || !serverId) return;
    finished.current = true;
    sessionStorage.removeItem(PENDING_KEY);
    window.history.replaceState(null, '', '/app/connections');
    setNotice({ tone: 'info', text: c.finishing });
    const iss = params.get('iss');
    api(`/orgs/${org}/mcp/connections/${serverId}/callback`, {
      method: 'POST',
      body: { code, state, ...(iss ? { iss } : {}) },
    })
      .then(() => {
        setNotice({ tone: 'info', text: c.finished });
        return refresh();
      })
      .catch((error: unknown) => {
        setNotice({
          tone: 'error',
          text: c.failed.replace('{message}', error instanceof Error ? error.message : ''),
        });
      });
    // Runs once on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = useMutation({
    mutationFn: (serverId: string) =>
      api<{ authorizationUrl: string }>(`/orgs/${org}/mcp/connections/${serverId}/authorize`, {
        method: 'POST',
        body: { redirectUri: callbackUrl() },
      }),
    onSuccess: (result, serverId) => {
      sessionStorage.setItem(PENDING_KEY, serverId);
      window.location.assign(result.authorizationUrl);
    },
  });
  const revoke = useMutation({
    mutationFn: (serverId: string) =>
      api(`/orgs/${org}/mcp/connections/${serverId}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  if (list.isLoading) return <p className="text-sm text-stone-500">{t.loading}</p>;
  if (list.error) return <Notice tone="error">{list.error.message}</Notice>;
  const servers = list.data ?? [];
  const failure = connect.error ?? revoke.error;

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-bold text-stone-900">{c.title}</h1>
      <Notice>{c.intro}</Notice>
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {failure && <Notice tone="error">{failure.message}</Notice>}
      <Card title={c.title}>
        {servers.length === 0 && <Notice>{c.none}</Notice>}
        <ul className="divide-y divide-stone-100">
          {servers.map((s) => (
            <li
              key={s.serverId}
              className={`flex flex-wrap items-center justify-between gap-4 py-3 ${
                requested === s.serverId ? 'rounded-md bg-amber-50 px-2' : ''
              }`}
            >
              <div>
                <p className="font-medium text-stone-900">
                  {s.name} <Mono>{s.slug}</Mono>
                </p>
                <p className="text-xs text-stone-500" dir="ltr">
                  {s.url}
                </p>
                <p className="text-xs text-stone-600">
                  {c.status[s.status] ?? s.status}
                  {s.status === 'connected' && (
                    <>
                      {' · '}
                      {c.connectedAt} {when(s.connectedAt)}
                      {s.lastRefreshedAt ? ` · ${c.refreshedAt} ${when(s.lastRefreshedAt)}` : ''}
                      {s.lastUsedAt ? ` · ${c.lastUsed} ${when(s.lastUsedAt)}` : ''}
                    </>
                  )}
                </p>
                {requested === s.serverId && s.status !== 'connected' && (
                  <p className="text-xs text-amber-800">{c.requested}</p>
                )}
              </div>
              <div className="flex gap-3">
                <Button
                  variant={s.status === 'connected' ? 'quiet' : 'primary'}
                  disabled={connect.isPending}
                  onClick={() => {
                    connect.mutate(s.serverId);
                  }}
                >
                  {s.status === 'not_connected' ? c.connect : c.reconnect}
                </Button>
                {s.status !== 'not_connected' && (
                  <Button
                    variant="danger"
                    disabled={revoke.isPending}
                    onClick={() => {
                      if (window.confirm(c.revokeConfirm.replace('{name}', s.name)))
                        revoke.mutate(s.serverId);
                    }}
                  >
                    {c.revoke}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
