/**
 * Refunds and plan changes on the billing page (card 35.7): asking for the unspent part of a
 * payment back, the state of earlier requests with their credit notes, and what switching to
 * another plan costs or gives back right now.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../lib/api';
import { date, usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, Field, Mono, Notice } from '../lib/ui';

interface Payment {
  id: string;
  provider: string;
  status: string;
  amountUsd: string;
  createdAt: string;
}
interface Quote {
  paidUsd: string;
  refundableUsd: string;
  requestable: boolean;
  automatic: boolean;
  fullOnly: boolean;
  blocked?: string;
}
interface Refund {
  id: string;
  status: string;
  amountUsd: string;
  failureReason: string | null;
  creditNoteNumber: string | null;
  createdAt: string;
}

const TEXT = {
  fa: {
    title: 'بازپرداخت',
    hint: 'اعتبار مصرف‌نشدهٔ هر پرداخت را می‌توانید پس بگیرید.',
    ask: 'درخواست بازپرداخت',
    refundable: 'قابل بازپرداخت',
    amount: 'مبلغ (دلار)',
    send: 'ثبت درخواست',
    closed: 'مهلت درخواست بازپرداخت این پرداخت تمام شده است.',
    nothing: 'اعتبار مصرف‌نشده‌ای برای بازپرداخت این پرداخت نمانده است.',
    instant: 'این درخواست بلافاصله انجام می‌شود.',
    review: 'این درخواست پس از تأیید پشتیبانی انجام می‌شود.',
    fullOnly: 'بسته فقط به‌طور کامل بازپرداخت می‌شود.',
    requests: 'درخواست‌های شما',
    note: 'سند اصلاحی',
    status: {
      pending: 'در انتظار تأیید',
      processing: 'در حال انجام',
      succeeded: 'انجام شد',
      failed: 'ناموفق',
      rejected: 'رد شد',
    } as Record<string, string>,
    switchPay: 'تغییر به این پلن همین حالا',
    pay: 'از کیف پول کسر می‌شود',
    back: 'به کیف پول برمی‌گردد',
  },
  en: {
    title: 'Refunds',
    hint: 'You can get the unspent credit of a payment back.',
    ask: 'Ask for a refund',
    refundable: 'Refundable',
    amount: 'Amount (USD)',
    send: 'Send request',
    closed: 'The refund period of this payment has ended.',
    nothing: 'No unspent credit of this payment is left to refund.',
    instant: 'This request is carried out at once.',
    review: 'This request is carried out after our team approves it.',
    fullOnly: 'A package is refunded in full only.',
    requests: 'Your requests',
    note: 'Credit note',
    status: {
      pending: 'waiting for approval',
      processing: 'processing',
      succeeded: 'refunded',
      failed: 'failed',
      rejected: 'rejected',
    } as Record<string, string>,
    switchPay: 'Switching to this plan now',
    pay: 'is taken from your wallet',
    back: 'goes back to your wallet',
  },
};

export function RefundsCard({ payments }: { payments: readonly Payment[] }) {
  const { lang } = useI18n();
  const text = TEXT[lang];
  const org = orgId();
  const client = useQueryClient();
  const [paymentId, setPaymentId] = useState<string>();
  const [amount, setAmount] = useState('');
  const refunds = useQuery({
    queryKey: ['refunds', org],
    queryFn: () => api<Refund[]>(`/orgs/${org}/wallet/refunds`),
  });
  const quote = useQuery({
    queryKey: ['refund-quote', org, paymentId],
    queryFn: () => api<Quote>(`/orgs/${org}/wallet/payments/${paymentId ?? ''}/refund-quote`),
    enabled: paymentId !== undefined,
  });
  const ask = useMutation({
    mutationFn: () =>
      api<Refund>(`/orgs/${org}/wallet/refunds`, {
        method: 'POST',
        body: { paymentId, ...(amount.trim() ? { amountUsd: amount.trim() } : {}) },
      }),
    onSuccess: () => {
      setPaymentId(undefined);
      setAmount('');
      void client.invalidateQueries();
    },
  });

  const paid = payments.filter((p) => p.status === 'succeeded');
  const asked = refunds.data ?? [];
  if (paid.length === 0 && asked.length === 0) return null;
  const q = quote.data;
  const possible = q !== undefined && q.requestable && Number(q.refundableUsd) > 0;
  return (
    <Card title={text.title}>
      <p className="mb-3 text-sm text-stone-600">{text.hint}</p>
      <ul className="divide-y divide-stone-100 text-sm" data-testid="refundable-payments">
        {paid.map((p) => (
          <li key={p.id} className="py-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                {p.provider} · {date(p.createdAt, lang)} · <Mono>{usd(p.amountUsd)}</Mono>
              </span>
              <Button
                variant="quiet"
                onClick={() => {
                  ask.reset();
                  setAmount('');
                  setPaymentId(paymentId === p.id ? undefined : p.id);
                }}
              >
                {text.ask}
              </Button>
            </div>
            {paymentId === p.id && q !== undefined && (
              <div className="mt-2 space-y-2 rounded-md bg-stone-50 p-3">
                {!q.requestable ? (
                  <Notice>{text.closed}</Notice>
                ) : !possible ? (
                  <Notice>{q.blocked ?? text.nothing}</Notice>
                ) : (
                  <>
                    <p>
                      {text.refundable}: <Mono>{usd(q.refundableUsd)}</Mono> ·{' '}
                      {q.automatic ? text.instant : text.review}
                      {q.fullOnly ? ` ${text.fullOnly}` : ''}
                    </p>
                    {!q.fullOnly && (
                      <Field
                        label={text.amount}
                        type="number"
                        step="0.01"
                        min="0"
                        max={q.refundableUsd}
                        placeholder={q.refundableUsd}
                        value={amount}
                        onChange={(e) => {
                          setAmount(e.target.value);
                        }}
                        dir="ltr"
                      />
                    )}
                    <Button
                      disabled={ask.isPending}
                      onClick={() => {
                        ask.mutate();
                      }}
                    >
                      {text.send}
                    </Button>
                  </>
                )}
                {ask.error && <Notice tone="error">{ask.error.message}</Notice>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {asked.length > 0 && (
        <>
          <h3 className="mt-4 mb-1 text-sm font-medium text-stone-900">{text.requests}</h3>
          <ul className="divide-y divide-stone-100 text-sm" data-testid="refunds">
            {asked.map((r) => (
              <li key={r.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
                <span>
                  {date(r.createdAt, lang)} · <Mono>{usd(r.amountUsd)}</Mono>
                </span>
                <span>
                  {text.status[r.status] ?? r.status}
                  {r.failureReason ? ` (${r.failureReason})` : ''}
                  {r.creditNoteNumber && (
                    <>
                      {' '}
                      · {text.note} <Mono>{r.creditNoteNumber}</Mono>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

/** Under a plan the customer is not on: the prorated price of switching to it now. */
export function PlanChangeQuote({ planId }: { planId: string }) {
  const { lang } = useI18n();
  const text = TEXT[lang];
  const org = orgId();
  const subscription = useQuery({
    queryKey: ['subscription', org],
    queryFn: () =>
      api<{ plan: { id?: string }; status: string } | null>(`/orgs/${org}/wallet/subscription`),
  });
  const current = subscription.data;
  const switching =
    current?.status === 'active' && current.plan.id !== undefined && current.plan.id !== planId;
  const quote = useQuery({
    queryKey: ['plan-change-quote', org, planId],
    queryFn: () =>
      api<{ netUsd: string }>(
        `/orgs/${org}/wallet/subscription/change-quote?planId=${encodeURIComponent(planId)}`,
      ),
    enabled: switching,
    retry: false,
  });
  if (!switching || !quote.data) return null;
  const net = quote.data.netUsd;
  const credit = net.startsWith('-');
  return (
    <p className="mt-2 text-xs text-stone-600" data-testid="plan-change-quote">
      {text.switchPay}: <Mono>{usd(credit ? net.slice(1) : net)}</Mono>{' '}
      {credit ? text.back : text.pay}
    </p>
  );
}
