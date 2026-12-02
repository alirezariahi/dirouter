/**
 * Official invoices of top-ups (card 36.7): each successful payment can be invoiced once, with the
 * legal details saved below; the PDF is downloaded with the session token.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api, download } from '../lib/api';
import { date, usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, Mono, Notice } from '../lib/ui';

interface Payment {
  id: string;
  provider: string;
  status: string;
  amountUsd: string;
  createdAt: string;
}
export interface OfficialInvoice {
  id: string;
  number: string;
  paymentId: string;
}

export function OfficialInvoicesCard() {
  const { t, lang } = useI18n();
  const org = orgId();
  const client = useQueryClient();
  const payments = useQuery({
    queryKey: ['payments', org, 'succeeded'],
    queryFn: () => api<Payment[]>(`/orgs/${org}/wallet/payments?limit=100`),
  });
  const issued = useQuery({
    queryKey: ['official-invoices', org],
    queryFn: () => api<OfficialInvoice[]>(`/orgs/${org}/official-invoices`),
  });
  const request = useMutation({
    mutationFn: (paymentId: string) =>
      api<OfficialInvoice>(`/orgs/${org}/wallet/payments/${paymentId}/official-invoice`, {
        method: 'POST',
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['official-invoices', org] }),
  });
  const pdf = useMutation({
    mutationFn: (i: OfficialInvoice) =>
      download(`/orgs/${org}/official-invoices/${i.id}/pdf`, `${i.number}.pdf`),
  });
  const paid = (payments.data ?? []).filter((p) => p.status === 'succeeded');
  const byPayment = new Map((issued.data ?? []).map((i) => [i.paymentId, i]));
  return (
    <Card title={t.officialInvoices}>
      <p className="mb-3 text-sm text-stone-600">{t.officialInvoicesHint}</p>
      {payments.isSuccess && paid.length === 0 && <Notice>{t.noPayments}</Notice>}
      {paid.length > 0 && (
        <ul className="divide-y divide-stone-100 text-sm">
          {paid.map((p) => {
            const invoice = byPayment.get(p.id);
            return (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <span>
                  {date(p.createdAt, lang)} · {t.gateways[p.provider] ?? p.provider} ·{' '}
                  <Mono>{usd(p.amountUsd)}</Mono>
                </span>
                {invoice ? (
                  <span className="flex items-center gap-3">
                    <Mono>{invoice.number}</Mono>
                    <Button
                      variant="quiet"
                      disabled={pdf.isPending}
                      onClick={() => {
                        pdf.mutate(invoice);
                      }}
                    >
                      {t.downloadPdf}
                    </Button>
                  </span>
                ) : (
                  <Button
                    variant="quiet"
                    disabled={request.isPending}
                    onClick={() => {
                      request.mutate(p.id);
                    }}
                  >
                    {t.requestOfficialInvoice}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {(request.error ?? pdf.error) && (
        <div className="mt-3">
          <Notice tone="error">{(request.error ?? pdf.error)?.message}</Notice>
        </div>
      )}
    </Card>
  );
}
