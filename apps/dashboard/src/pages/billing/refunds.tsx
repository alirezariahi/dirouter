/**
 * Refunds (card 35.7): customers' requests to approve or reject, refunding a payment directly,
 * the refund windows, and the credit notes issued for completed refunds.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  cellClass,
  DataTable,
  inputClass,
  Money,
  Notice,
  numClass,
  rowClass,
  Status,
} from '../../components/billing/common';
import { Section, Segmented } from '../../components/s2/common';
import { Button } from '../../components/ui/button';
import { Field, FormError } from '../../components/ui/field';
import { ErrorState, Loading } from '../../components/ui/states';
import { api } from '../../lib/api';
import { trimUsd, useBillingAccess } from '../../lib/billing';
import { formatDate } from '../../lib/date';
import { errorMessage, fieldError } from '../../lib/errors';
import type { SubmitEvent } from '../../lib/form';
import { useFormat } from '../../lib/s2-format';

const STATUSES = ['all', 'pending', 'processing', 'succeeded', 'failed', 'rejected'] as const;
type Filter = (typeof STATUSES)[number];
type RefundStatus = Exclude<Filter, 'all'>;

interface Refund {
  id: string;
  paymentId: string;
  organizationName: string;
  status: RefundStatus;
  amountUsd: string;
  currency: string;
  amountMinor: string;
  method: 'gateway' | 'manual';
  automatic: boolean;
  reason: string | null;
  failureReason: string | null;
  creditNoteNumber: string | null;
  createdAt: string;
}
interface Quote {
  paidUsd: string;
  refundableUsd: string;
  method: 'gateway' | 'manual';
  blocked?: string;
}
interface CreditNote {
  id: string;
  number: string;
  refundId: string;
  invoiceNumber: string | null;
  amountUsd: string;
  buyer: { legalName?: string } | null;
  issuedAt: string;
}
interface Settings {
  refunds: { requestWindowDays: number; autoWindowDays: number };
}

const TONE = {
  pending: 'warn',
  processing: 'warn',
  succeeded: 'good',
  failed: 'danger',
  rejected: 'muted',
} as const;
const EMPTY = { paymentId: '', amountUsd: '', reason: '', payoutReference: '' };

export default function RefundsPage() {
  const { t } = useTranslation();
  const { settings: format } = useFormat();
  const qc = useQueryClient();
  const { orgId, write } = useBillingAccess();
  const base = `/orgs/${orgId}/billing`;
  const refresh = () => qc.invalidateQueries({ queryKey: ['billing', orgId] });
  const date = (value: string) =>
    formatDate(value, { calendar: format.calendar, lang: format.lang, time: true });

  const [filter, setFilter] = useState<Filter>('all');
  const refunds = useQuery({
    queryKey: ['billing', orgId, 'refunds', filter],
    queryFn: () =>
      api<Refund[]>(`${base}/refunds`, {
        query: { limit: 500, status: filter === 'all' ? undefined : filter },
      }),
    enabled: Boolean(orgId),
  });
  const notes = useQuery({
    queryKey: ['billing', orgId, 'credit-notes'],
    queryFn: () => api<CreditNote[]>(`${base}/credit-notes`),
    enabled: Boolean(orgId),
  });
  const stored = useQuery({
    queryKey: ['billing', orgId, 'settings'],
    queryFn: () => api<Settings>(`${base}/settings`),
    enabled: Boolean(orgId),
  });

  const [payouts, setPayouts] = useState<Record<string, string>>({});
  const decide = useMutation({
    mutationFn: (input: { id: string; action: 'approve' | 'reject'; body: object }) =>
      api<Refund>(`${base}/refunds/${input.id}/${input.action}`, {
        method: 'POST',
        body: input.body,
      }),
    onSuccess: refresh,
  });

  const [draft, setDraft] = useState(EMPTY);
  const [message, setMessage] = useState<string>();
  const check = useMutation({
    mutationFn: () => api<Quote>(`${base}/payments/${draft.paymentId.trim()}/refund-quote`),
  });
  const create = useMutation({
    mutationFn: () =>
      api<Refund>(`${base}/refunds`, {
        method: 'POST',
        body: {
          paymentId: draft.paymentId.trim(),
          ...(draft.amountUsd.trim() ? { amountUsd: draft.amountUsd.trim() } : {}),
          ...(draft.reason.trim() ? { reason: draft.reason.trim() } : {}),
          ...(draft.payoutReference.trim()
            ? { payoutReference: draft.payoutReference.trim() }
            : {}),
        },
      }),
    onSuccess: async (refund) => {
      setMessage(
        t('billing.refunds.done', {
          id: refund.id,
          status: t(`billing.refunds.status.${refund.status}`),
        }),
      );
      setDraft(EMPTY);
      check.reset();
      await refresh();
    },
  });

  const [windows, setWindows] = useState<{ request: string; auto: string }>();
  const shown = windows ?? {
    request: String(stored.data?.refunds.requestWindowDays ?? ''),
    auto: String(stored.data?.refunds.autoWindowDays ?? ''),
  };
  const save = useMutation({
    mutationFn: () =>
      // Only this section is sent; the API keeps every other setting as it is.
      api<Settings>(`${base}/settings`, {
        method: 'PUT',
        body: {
          refunds: {
            requestWindowDays: Number(shown.request),
            autoWindowDays: Number(shown.auto),
          },
        },
      }),
    onSuccess: refresh,
  });

  const list = refunds.data ?? [];
  const noteList = notes.data ?? [];
  return (
    <div className="flex flex-col gap-6">
      <Section title={t('billing.refunds.title')} help={t('billing.refunds.help')}>
        <Segmented
          ariaLabel={t('billing.refunds.filter')}
          value={filter}
          onChange={setFilter}
          options={STATUSES.map((s) => ({
            value: s,
            label: s === 'all' ? t('billing.refunds.all') : t(`billing.refunds.status.${s}`),
          }))}
        />
        <FormError message={decide.error ? errorMessage(decide.error, t) : undefined} />
        {refunds.isError ? (
          <ErrorState error={refunds.error} onRetry={() => void refunds.refetch()} />
        ) : refunds.isPending ? (
          <Loading />
        ) : list.length === 0 ? (
          <p className="text-sm text-muted">{t('billing.refunds.none')}</p>
        ) : (
          <DataTable
            testId="refund-table"
            minWidth={980}
            caption={t('billing.refunds.title')}
            columns={[
              { key: 'when', label: t('billing.refunds.col.when') },
              { key: 'customer', label: t('billing.refunds.col.customer') },
              { key: 'amount', label: t('billing.refunds.col.amount'), numeric: true },
              { key: 'returned', label: t('billing.refunds.col.returned'), numeric: true },
              { key: 'method', label: t('billing.refunds.col.method') },
              { key: 'state', label: t('billing.refunds.col.state') },
              { key: 'note', label: t('billing.refunds.col.note') },
              { key: 'actions', label: t('billing.common.actions'), numeric: true },
            ]}
          >
            {list.map((r) => {
              const open = r.status === 'pending' || r.status === 'processing';
              return (
                <tr key={r.id} className={rowClass} data-testid="refund-row">
                  <td className={`${cellClass} whitespace-nowrap`}>{date(r.createdAt)}</td>
                  <td className={cellClass}>
                    {r.organizationName}
                    {r.reason ? <p className="text-xs text-muted">{r.reason}</p> : null}
                  </td>
                  <td className={numClass}>
                    <Money value={r.amountUsd} />
                  </td>
                  <td className={numClass}>
                    <bdi dir="ltr">
                      {r.amountMinor} {r.currency}
                    </bdi>
                  </td>
                  <td className={cellClass}>
                    {t(`billing.refunds.method.${r.method}`)}
                    {r.automatic ? ` · ${t('billing.refunds.automatic')}` : ''}
                  </td>
                  <td className={cellClass}>
                    <Status tone={TONE[r.status]} label={t(`billing.refunds.status.${r.status}`)} />
                    {r.failureReason ? (
                      <p className="text-xs text-muted">{r.failureReason}</p>
                    ) : null}
                  </td>
                  <td className={cellClass}>
                    <bdi dir="ltr">{r.creditNoteNumber ?? '—'}</bdi>
                  </td>
                  <td className="px-4 py-2 text-end">
                    {open ? (
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {r.method === 'manual' ? (
                          <input
                            className={`${inputClass} h-9 w-40`}
                            dir="ltr"
                            placeholder={t('billing.refunds.payout')}
                            aria-label={t('billing.refunds.payoutOf', { id: r.id })}
                            disabled={!write}
                            value={payouts[r.id] ?? ''}
                            onChange={(e) => {
                              setPayouts({ ...payouts, [r.id]: e.target.value });
                            }}
                          />
                        ) : null}
                        <Button
                          variant="outline"
                          disabled={
                            !write ||
                            decide.isPending ||
                            (r.method === 'manual' && !payouts[r.id]?.trim())
                          }
                          onClick={() => {
                            const payoutReference = payouts[r.id]?.trim();
                            decide.mutate({
                              id: r.id,
                              action: 'approve',
                              body: payoutReference ? { payoutReference } : {},
                            });
                          }}
                        >
                          {t(
                            r.status === 'processing'
                              ? 'billing.refunds.retry'
                              : 'billing.refunds.approve',
                          )}
                        </Button>
                        {r.status === 'pending' ? (
                          <Button
                            variant="ghost"
                            disabled={!write || decide.isPending}
                            onClick={() => {
                              const reason = window.prompt(t('billing.refunds.rejectPrompt'));
                              if (reason && reason.trim().length >= 3)
                                decide.mutate({
                                  id: r.id,
                                  action: 'reject',
                                  body: { reason: reason.trim() },
                                });
                            }}
                          >
                            {t('billing.refunds.reject')}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </DataTable>
        )}

        <form
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            setMessage(undefined);
            create.mutate();
          }}
          aria-label={t('billing.refunds.create')}
          className="flex flex-col gap-2 border-t border-border pt-4"
        >
          <h3 className="text-sm font-medium">{t('billing.refunds.create')}</h3>
          <p className="text-[13px] text-muted">{t('billing.refunds.createHelp')}</p>
          <fieldset
            disabled={!write || create.isPending}
            className="flex flex-wrap items-end gap-3"
          >
            <Field
              label={t('billing.refunds.paymentId')}
              name="refundPayment"
              required
              dir="ltr"
              value={draft.paymentId}
              onChange={(e) => {
                setDraft({ ...draft, paymentId: e.target.value });
              }}
              error={fieldError(create.error, 'paymentId')}
            />
            <Field
              label={t('billing.refunds.amount')}
              name="refundAmount"
              dir="ltr"
              inputMode="decimal"
              className="w-32"
              value={draft.amountUsd}
              onChange={(e) => {
                setDraft({ ...draft, amountUsd: e.target.value });
              }}
              error={fieldError(create.error, 'amountUsd')}
            />
            <Field
              label={t('billing.refunds.reason')}
              name="refundReason"
              maxLength={500}
              value={draft.reason}
              onChange={(e) => {
                setDraft({ ...draft, reason: e.target.value });
              }}
              error={fieldError(create.error, 'reason')}
            />
            <Field
              label={t('billing.refunds.payoutOptional')}
              name="refundPayout"
              dir="ltr"
              value={draft.payoutReference}
              onChange={(e) => {
                setDraft({ ...draft, payoutReference: e.target.value });
              }}
            />
            <Button
              variant="outline"
              disabled={draft.paymentId.trim() === '' || check.isPending}
              onClick={() => {
                check.mutate();
              }}
            >
              {t('billing.refunds.check')}
            </Button>
            <Button type="submit">{t('billing.refunds.submit')}</Button>
          </fieldset>
          {check.data ? (
            <Notice tone={check.data.blocked ? 'warn' : 'muted'}>
              {t('billing.refunds.quote', {
                usd: trimUsd(check.data.refundableUsd),
                paid: trimUsd(check.data.paidUsd),
                method: t(`billing.refunds.method.${check.data.method}`),
              })}
              {check.data.blocked ? ` · ${check.data.blocked}` : ''}
            </Notice>
          ) : null}
          <FormError
            message={
              create.error
                ? errorMessage(create.error, t)
                : check.error
                  ? errorMessage(check.error, t)
                  : undefined
            }
          />
          {message ? <Notice tone="good">{message}</Notice> : null}
        </form>
      </Section>

      <Section title={t('billing.refunds.settings')} help={t('billing.refunds.settingsHelp')}>
        <form
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            save.mutate();
          }}
          aria-label={t('billing.refunds.settings')}
          className="flex flex-col gap-2"
        >
          <fieldset
            disabled={!write || save.isPending || stored.isPending}
            className="flex flex-wrap items-end gap-3"
          >
            <Field
              label={t('billing.refunds.requestDays')}
              name="refundRequestDays"
              type="number"
              min={0}
              required
              dir="ltr"
              className="w-32"
              value={shown.request}
              onChange={(e) => {
                setWindows({ ...shown, request: e.target.value });
              }}
            />
            <Field
              label={t('billing.refunds.autoDays')}
              name="refundAutoDays"
              type="number"
              min={0}
              required
              dir="ltr"
              className="w-32"
              value={shown.auto}
              onChange={(e) => {
                setWindows({ ...shown, auto: e.target.value });
              }}
            />
            <Button type="submit">{t('billing.refunds.save')}</Button>
          </fieldset>
          <FormError message={save.error ? errorMessage(save.error, t) : undefined} />
          {save.isSuccess ? <Notice tone="good">{t('billing.refunds.saved')}</Notice> : null}
        </form>
      </Section>

      <Section title={t('billing.refunds.notes')} help={t('billing.refunds.notesHelp')}>
        {notes.isError ? (
          <ErrorState error={notes.error} onRetry={() => void notes.refetch()} />
        ) : notes.isPending ? (
          <Loading />
        ) : noteList.length === 0 ? (
          <p className="text-sm text-muted">{t('billing.refunds.noNotes')}</p>
        ) : (
          <DataTable
            testId="credit-note-table"
            caption={t('billing.refunds.notes')}
            columns={[
              { key: 'number', label: t('billing.refunds.col.number') },
              { key: 'when', label: t('billing.refunds.col.when') },
              { key: 'customer', label: t('billing.refunds.col.customer') },
              { key: 'amount', label: t('billing.refunds.col.amount'), numeric: true },
              { key: 'invoice', label: t('billing.refunds.col.invoice') },
              { key: 'refund', label: t('billing.refunds.col.refund') },
            ]}
          >
            {noteList.map((note) => (
              <tr key={note.id} className={rowClass} data-testid="credit-note-row">
                <td className={cellClass}>
                  <bdi dir="ltr">{note.number}</bdi>
                </td>
                <td className={`${cellClass} whitespace-nowrap`}>{date(note.issuedAt)}</td>
                <td className={cellClass}>{note.buyer?.legalName ?? '—'}</td>
                <td className={numClass}>
                  <Money value={note.amountUsd} />
                </td>
                <td className={cellClass}>
                  <bdi dir="ltr">{note.invoiceNumber ?? '—'}</bdi>
                </td>
                <td className={cellClass}>
                  <bdi dir="ltr">{note.refundId}</bdi>
                </td>
              </tr>
            ))}
          </DataTable>
        )}
      </Section>
    </div>
  );
}
