/**
 * Credit notes (card 35.7): the correcting document of a refund.
 *
 * A refund returns money for a wallet top-up. Top-ups are not sales (invoices bill usage and plan
 * fees), so a refund changes no invoice total; the credit note is the numbered record of what was
 * returned, and it names the invoice of the month the payment was made in when that month has
 * been invoiced, so the two can be filed together.
 *
 * Numbers are `CN-<year>-<6 digits>`, sequential per year, allocated under a transaction-level
 * advisory lock in the same transaction that completes the refund: a failed refund uses no
 * number.
 */
import { randomBytes } from 'node:crypto';

import type { CreditNote } from '../generated/client/index.js';
import { invoiceParty } from './invoices.js';
import type { Tx } from './ledger.js';

const NUMBERING_LOCK = 734_116;

export interface CreditNoteInput {
  refundId: string;
  paymentId: string;
  organizationId: string;
  amountUsd: string;
  currency: string;
  amountMinor: bigint;
  reason?: string | null;
  /** The refund's ledger transaction (`refund:<id>`). */
  ledgerTransactionId: string;
  /** When the refunded payment was completed: its UTC month selects the invoice to point at. */
  paidAt: Date;
  now?: Date;
}

/** Issues the refund's credit note; a refund has at most one, so a repeat returns the first. */
export async function issueCreditNote(tx: Tx, input: CreditNoteInput): Promise<CreditNote> {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${NUMBERING_LOCK})`;
  const existing = await tx.creditNote.findUnique({ where: { refundId: input.refundId } });
  if (existing) return existing;
  const now = input.now ?? new Date();
  const year = String(now.getUTCFullYear());
  const count = await tx.creditNote.count({ where: { number: { startsWith: `CN-${year}-` } } });
  const invoice = await tx.invoice.findUnique({
    where: {
      organizationId_period: {
        organizationId: input.organizationId,
        period: input.paidAt.toISOString().slice(0, 7),
      },
    },
    select: { id: true, number: true },
  });
  const platform = await tx.organization.findFirst({
    where: { isPlatform: true, deletedAt: null },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  const seller = platform ? await invoiceParty(tx, platform.id) : null;
  return tx.creditNote.create({
    data: {
      id: `cn_${Date.now().toString(36)}${randomBytes(8).toString('hex')}`,
      number: `CN-${year}-${String(count + 1).padStart(6, '0')}`,
      organizationId: input.organizationId,
      refundId: input.refundId,
      paymentId: input.paymentId,
      invoiceId: invoice?.id ?? null,
      invoiceNumber: invoice?.number ?? null,
      amountUsd: input.amountUsd,
      currency: input.currency,
      amountMinor: input.amountMinor,
      reason: input.reason ?? null,
      ...(seller ? { seller } : {}),
      buyer: await invoiceParty(tx, input.organizationId),
      ledgerTransactionId: input.ledgerTransactionId,
      createdAt: now,
    },
  });
}
