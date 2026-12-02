/** @vitest-environment jsdom */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../../i18n';
import { resetSessionForTests } from '../../lib/session';
import RefundsPage from './refunds';
import { type Call, mockApi, renderPage, stubMatchMedia } from './test-kit';

stubMatchMedia();

const refund = (over: Record<string, unknown>) => ({
  id: 'rfd_1',
  paymentId: 'pay_1',
  organizationName: 'Acme',
  status: 'pending',
  amountUsd: '3.00000000',
  currency: 'USD',
  amountMinor: '300',
  method: 'gateway',
  automatic: false,
  reason: 'not needed',
  failureReason: null,
  creditNoteNumber: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});
const REFUNDS = [
  refund({}),
  refund({ id: 'rfd_2', method: 'manual', currency: 'IRR', amountMinor: '3000000' }),
  refund({ id: 'rfd_3', status: 'succeeded', automatic: true, creditNoteNumber: 'CN-2026-000001' }),
];
const NOTE = {
  id: 'cn_1',
  number: 'CN-2026-000001',
  refundId: 'rfd_3',
  invoiceNumber: 'INV-2026-000004',
  amountUsd: '3.00000000',
  buyer: { legalName: 'Acme' },
  issuedAt: '2026-12-01T10:05:00.000Z',
};

const route = (call: Call) => {
  const path = call.path.replace('/orgs/org_p/billing', '');
  if (path === '/refunds' && call.method === 'GET') return { status: 200, body: REFUNDS };
  if (path === '/refunds' && call.method === 'POST')
    return { status: 201, body: refund({ id: 'rfd_9', status: 'succeeded' }) };
  if (/^\/refunds\/rfd_\d\/(approve|reject)$/.test(path))
    return { status: 200, body: refund({ status: 'succeeded' }) };
  if (path === '/credit-notes') return { status: 200, body: [NOTE] };
  if (path === '/payments/pay_7/refund-quote')
    return {
      status: 200,
      body: { paidUsd: '20.00000000', refundableUsd: '5.00000000', method: 'gateway' },
    };
  if (path === '/settings')
    return { status: 200, body: { refunds: { requestWindowDays: 30, autoWindowDays: 0 } } };
  return undefined;
};

describe('billing refunds (card 35.7)', () => {
  beforeEach(async () => {
    resetSessionForTests();
    setupI18n('en');
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('approves a request, needs a payout reference for a manual one, and rejects with a reason', async () => {
    const calls = mockApi(route);
    await renderPage(RefundsPage);
    const rows = await screen.findAllByTestId('refund-row');
    expect(rows).toHaveLength(3);
    const [gateway, manual, done] = rows.map((row) => within(row));
    expect(done?.getByText('CN-2026-000001')).toBeTruthy();
    expect(done?.getByText('Gateway · Automatic')).toBeTruthy();
    expect(done?.queryByRole('button', { name: 'Approve' })).toBeNull();

    fireEvent.click(gateway!.getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(calls.find((c) => c.path.endsWith('/refunds/rfd_1/approve'))?.body).toEqual({});
    });

    const approveManual = manual!.getByRole<HTMLButtonElement>('button', { name: 'Approve' });
    expect(approveManual.disabled).toBe(true);
    fireEvent.change(manual!.getByLabelText('Payout reference for rfd_2'), {
      target: { value: 'bank-77' },
    });
    await waitFor(() => {
      expect(approveManual.disabled).toBe(false);
    });
    fireEvent.click(approveManual);
    await waitFor(() => {
      expect(calls.find((c) => c.path.endsWith('/refunds/rfd_2/approve'))?.body).toEqual({
        payoutReference: 'bank-77',
      });
    });

    vi.spyOn(window, 'prompt').mockReturnValue('outside our policy');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Reject' }));
    await waitFor(() => {
      expect(calls.find((c) => c.path.endsWith('/refunds/rfd_1/reject'))?.body).toEqual({
        reason: 'outside our policy',
      });
    });
  });

  it('checks what can be refunded for a payment and refunds it', async () => {
    const calls = mockApi(route);
    await renderPage(RefundsPage);
    const form = await screen.findByRole('form', { name: 'Refund a payment' });
    fireEvent.change(within(form).getByLabelText('Payment id'), { target: { value: 'pay_7' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Check' }));
    expect(
      await within(form).findByText('Refundable: USD 5 of USD 20 paid (Gateway)'),
    ).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Amount (USD, optional)'), {
      target: { value: '4' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Refund' }));
    await waitFor(() => {
      expect(
        calls.find((c) => c.method === 'POST' && c.path.endsWith('/billing/refunds'))?.body,
      ).toEqual({ paymentId: 'pay_7', amountUsd: '4' });
    });
    expect(await screen.findByText('Refund rfd_9: Refunded')).toBeTruthy();
  });

  it('saves only the refund windows and lists credit notes', async () => {
    const calls = mockApi(route);
    await renderPage(RefundsPage);
    const form = await screen.findByRole('form', { name: 'Refund windows' });
    await waitFor(() => {
      expect(within(form).getByLabelText<HTMLInputElement>('Request window (days)').value).toBe(
        '30',
      );
    });
    fireEvent.change(within(form).getByLabelText('Automatic refund window (days)'), {
      target: { value: '7' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save windows' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        refunds: { requestWindowDays: 30, autoWindowDays: 7 },
      });
    });
    const note = within(await screen.findByTestId('credit-note-row'));
    expect(note.getByText('CN-2026-000001')).toBeTruthy();
    expect(note.getByText('INV-2026-000004')).toBeTruthy();
    expect(note.getByText('Acme')).toBeTruthy();
  });
});
