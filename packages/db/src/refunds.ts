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

import type { CreditNote, PrismaClient } from '../generated/client/index.js';
import { invoiceParty } from './invoices.js';
import { fromUnits, toUnits, type Tx } from './ledger.js';

const NUMBERING_LOCK = 734_116;

export interface PaidCredit {
  /** Completed top-ups of plain credit (package purchases are refunded through their grant). */
  paidUsd: string;
  /** What refunds have returned or are returning for those top-ups. */
  refundedUsd: string;
  /** Usage and fees taken from the plain balance; what credit grants paid is left out. */
  spentUsd: string;
  /** `paid − refunded − spent`, never below zero: the most that may still leave as money. */
  leftUsd: string;
}

/**
 * How much of an organization's plain balance is still its own paid money (card 35.7).
 *
 * The plain balance mixes what the customer paid with credit that was given away without
 * conditions (a gift code without a validity, a manual credit). For refunds, spending uses up
 * the paid money first: paid credit left = everything paid − everything refunded − everything
 * spent from the plain balance. Given credit can therefore never leave the wallet as money.
 *
 * Spent is the usage paid by the plain balance (a usage posting minus what its grants paid),
 * the net of plan fees, and the net of manual adjustments when that is a debit (a manual credit
 * and its correction cancel out; a manual credit alone is given credit and counts for nothing).
 */
export async function paidCreditLeft(
  db: PrismaClient | Tx,
  organizationId: string,
): Promise<PaidCredit> {
  const [row] = await db.$queryRaw<
    { paid: string; refunded: string; usage: string; plan: string; adjustment: string }[]
  >`
    SELECT
      COALESCE((SELECT SUM("amount_usd") FROM "payments"
                 WHERE "organization_id" = ${organizationId} AND "status" = 'succeeded'
                   AND "package_id" IS NULL), 0)::text AS "paid",
      COALESCE((SELECT SUM(r."amount_usd") FROM "refunds" r
                  JOIN "payments" p ON p."id" = r."payment_id"
                 WHERE r."organization_id" = ${organizationId}
                   AND r."status" IN ('succeeded', 'processing')
                   AND p."package_id" IS NULL), 0)::text AS "refunded",
      COALESCE((SELECT SUM(-e."amount_usd" - COALESCE((
                         SELECT SUM((g->>'amountUsd')::numeric)
                           FROM jsonb_array_elements(
                                  CASE WHEN jsonb_typeof(t."metadata"->'grants') = 'array'
                                       THEN t."metadata"->'grants' ELSE '[]'::jsonb END) g), 0))
                  FROM "wallet_entries" e
                  JOIN "wallet_transactions" t ON t."id" = e."transaction_id"
                  JOIN "wallets" w ON w."id" = e."wallet_id"
                 WHERE w."organization_id" = ${organizationId} AND t."kind" = 'usage'), 0)::text
        AS "usage",
      COALESCE((SELECT SUM(-e."amount_usd")
                  FROM "wallet_entries" e
                  JOIN "wallet_transactions" t ON t."id" = e."transaction_id"
                  JOIN "wallets" w ON w."id" = e."wallet_id"
                 WHERE w."organization_id" = ${organizationId} AND t."kind" = 'plan'), 0)::text
        AS "plan",
      COALESCE((SELECT SUM(-e."amount_usd")
                  FROM "wallet_entries" e
                  JOIN "wallet_transactions" t ON t."id" = e."transaction_id"
                  JOIN "wallets" w ON w."id" = e."wallet_id"
                 WHERE w."organization_id" = ${organizationId} AND t."kind" = 'adjustment'), 0)::text
        AS "adjustment"`;
  const units = (value: string | undefined) => toUnits(fromUnits(toUnits(value ?? '0')));
  const positive = (value: bigint) => (value > 0n ? value : 0n);
  const paid = units(row?.paid);
  const refunded = units(row?.refunded);
  const spent =
    positive(units(row?.usage)) + positive(units(row?.plan)) + positive(units(row?.adjustment));
  return {
    paidUsd: fromUnits(paid),
    refundedUsd: fromUnits(refunded),
    spentUsd: fromUnits(spent),
    leftUsd: fromUnits(positive(paid - refunded - spent)),
  };
}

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
