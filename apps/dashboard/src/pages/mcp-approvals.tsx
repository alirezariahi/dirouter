/**
 * Approvals inbox (card 38.5): sensitive MCP tool calls waiting for a human. The gateway holds each
 * call until it is approved here, rejected, or its deadline passes; the list refreshes on its own.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PageHeader, Section, Segmented } from '../components/s2/common';
import { Button } from '../components/ui/button';
import { FormError } from '../components/ui/field';
import { Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { formatDate } from '../lib/date';
import { errorMessage } from '../lib/errors';
import { listOf, useFormat } from '../lib/s2-format';
import { can, currentOrg, useSession } from '../lib/session';

type Status = 'pending' | 'approved' | 'rejected' | 'expired';
const STATUSES: readonly Status[] = ['pending', 'approved', 'rejected', 'expired'];

interface Approval {
  id: string;
  status: Status;
  toolName: string;
  apiKeyId: string;
  endUser: string | null;
  arguments: unknown;
  argumentsTruncated?: boolean;
  /** Secret values were masked in `arguments`: the approver does not see all that runs. */
  maskedContent?: boolean;
  maskedSpans?: number;
  maskedCharacters?: number;
  policyName: string;
  requestedAt: string;
  deadline: string;
  decidedAt: string | null;
  decidedBy: { id: string; email?: string; name?: string } | null;
  comment: string | null;
}

export default function McpApprovalsPage() {
  const { t } = useTranslation();
  const { settings } = useFormat();
  const qc = useQueryClient();
  const user = useSession();
  const org = currentOrg();
  const canDecide = can(
    user?.organizations.find((o) => o.id === org?.id),
    'mcp:write',
  );
  const base = `/orgs/${org?.id ?? ''}`;
  const [status, setStatus] = useState<Status>('pending');
  const [comments, setComments] = useState<Record<string, string>>({});
  const list = useQuery({
    queryKey: ['mcp-approvals', org?.id, status],
    queryFn: () => api<unknown>(`${base}/mcp/approvals?status=${status}`),
    enabled: Boolean(org),
    // Requests wait minutes at most: keep the inbox fresh.
    refetchInterval: 5_000,
  });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'reject' }) =>
      api(`${base}/mcp/approvals/${id}/${decision}`, {
        method: 'POST',
        body: comments[id] ? { comment: comments[id] } : {},
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mcp-approvals', org?.id] }),
  });
  const items = listOf<Approval>(list.data);
  const when = (iso: string) => formatDate(iso, { ...settings, time: true, seconds: true });

  return (
    <section className="enter flex flex-col gap-6" data-testid="mcp-approvals-page">
      <PageHeader
        title={t('mcpControls.approvals.title')}
        subtitle={t('mcpControls.approvals.subtitle')}
      >
        <Segmented
          ariaLabel={t('mcpControls.approvals.status')}
          value={status}
          onChange={setStatus}
          options={STATUSES.map((s) => ({
            value: s,
            label: t(`mcpControls.approvals.statuses.${s}`),
          }))}
        />
      </PageHeader>
      {canDecide ? null : (
        <p className="text-sm text-muted">{t('mcpControls.approvals.readOnly')}</p>
      )}
      <FormError
        message={
          (list.error ?? decide.error) ? errorMessage(list.error ?? decide.error, t) : undefined
        }
      />
      <Section title={t(`mcpControls.approvals.statuses.${status}`)}>
        {list.isPending ? (
          <Loading />
        ) : items.length === 0 ? (
          <p className="text-sm text-muted">{t('mcpControls.approvals.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-2" data-testid="approvals">
            {items.map((a) => (
              <li
                key={a.id}
                data-testid="approval"
                className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2 text-sm"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">
                      <code dir="ltr">{a.toolName}</code>{' '}
                      <span className="text-xs text-muted">
                        {t(`mcpControls.approvals.statuses.${a.status}`)}
                      </span>
                    </p>
                    <p className="text-xs text-muted">
                      {t('mcpControls.approvals.policy')}: {a.policyName} ·{' '}
                      {t('mcpControls.approvals.key')}: <bdi dir="ltr">{a.apiKeyId}</bdi>
                      {a.endUser ? (
                        <>
                          {' '}
                          · <bdi dir="ltr">{a.endUser}</bdi>
                        </>
                      ) : null}
                    </p>
                    <p className="text-xs text-muted">
                      {t('mcpControls.approvals.requested', { time: when(a.requestedAt) })} ·{' '}
                      {t('mcpControls.approvals.deadline', { time: when(a.deadline) })}
                    </p>
                    {a.decidedAt ? (
                      <p className="text-xs text-muted" data-testid="approval-decided">
                        {t('mcpControls.approvals.decided', {
                          who: a.decidedBy?.email ?? a.decidedBy?.id ?? '',
                          time: when(a.decidedAt),
                        })}
                        {a.comment ? ` — ${a.comment}` : ''}
                      </p>
                    ) : null}
                  </div>
                  {canDecide && a.status === 'pending' ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        aria-label={t('mcpControls.approvals.comment')}
                        placeholder={t('mcpControls.approvals.comment')}
                        className="h-7 rounded-lg border border-border bg-surface px-2 text-xs"
                        value={comments[a.id] ?? ''}
                        onChange={(e) => {
                          setComments((old) => ({ ...old, [a.id]: e.target.value }));
                        }}
                      />
                      <Button
                        className="h-7 px-2 text-xs"
                        disabled={decide.isPending}
                        onClick={() => {
                          decide.mutate({ id: a.id, decision: 'approve' });
                        }}
                      >
                        {t('mcpControls.approvals.approve')}
                      </Button>
                      <Button
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={decide.isPending}
                        onClick={() => {
                          decide.mutate({ id: a.id, decision: 'reject' });
                        }}
                      >
                        {t('mcpControls.approvals.reject')}
                      </Button>
                    </div>
                  ) : null}
                </div>
                {a.maskedContent ? (
                  <p
                    role="alert"
                    data-testid="approval-masked"
                    className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm font-medium text-danger"
                  >
                    {t('mcpControls.approvals.maskedWarning', {
                      spans: a.maskedSpans ?? 0,
                      characters: a.maskedCharacters ?? 0,
                    })}
                  </p>
                ) : null}
                {a.argumentsTruncated ? (
                  <p
                    role="alert"
                    data-testid="approval-truncated"
                    className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm font-medium text-danger"
                  >
                    {t('mcpControls.approvals.truncatedWarning')}
                  </p>
                ) : null}
                <pre className="overflow-x-auto rounded bg-surface-2 p-2 text-xs" dir="ltr">
                  {JSON.stringify(a.arguments, null, 2)}
                </pre>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </section>
  );
}
