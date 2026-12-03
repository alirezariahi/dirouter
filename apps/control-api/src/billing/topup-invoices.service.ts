/**
 * Official invoices of top-ups (card 36.7). A customer asks for one per successful payment; it is
 * issued once, numbered without gaps (`TOP-<year>-<n>`) and keeps the seller's and the buyer's
 * legal details as they were at that moment, the amount paid and the exchange rate recorded on
 * the payment. Nothing is posted to the ledger: the credit was booked when the payment settled,
 * and VAT is booked by the monthly invoice when the credit is used (card 26.1).
 *
 * Refunds: a payment refunded in full gets no official invoice, one partly refunded is invoiced
 * for what was kept (paid less refunded, said on the document), and none is issued while a
 * refund of the payment is still undecided. A refund made after the invoice is corrected by its
 * credit note, which the invoice's view lists.
 */
import {
  effectiveIrrRate,
  fromUnits,
  invoiceParty,
  type InvoiceParty,
  invoiceTerms,
  splitVat,
  toUnits,
  usdToRials,
} from '@dirouter/db';
import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { isValidPartyId } from './national-id.js';
import { renderTopupInvoicePdf } from './pdf/topup-invoice-pdf.js';

/** Its own advisory lock: top-up invoices are numbered apart from the monthly ones. */
const NUMBERING_LOCK = 734_116;

type Row = Awaited<ReturnType<PrismaService['client']['topupInvoice']['findUniqueOrThrow']>>;
type NoteRow = Awaited<ReturnType<PrismaService['client']['creditNote']['findUniqueOrThrow']>>;

/** Refunds that took money back (decided) and those still open; failed and rejected ones did not. */
const REFUNDED = ['SUCCEEDED'] as const;
const UNDECIDED = ['PENDING', 'PROCESSING'] as const;

export function topupInvoiceView(i: Row, notes: NoteRow[] = []) {
  return {
    id: i.id,
    number: i.number,
    organizationId: i.organizationId,
    paymentId: i.paymentId,
    /** What the invoice is for: the payment less `refundedUsd`. */
    amountUsd: i.amountUsd.toFixed(8),
    currency: i.currency,
    amountMinor: i.amountMinor.toString(),
    /** What was paid, and the refunds already made when the invoice was issued. */
    paidUsd: fromUnits(toUnits(i.amountUsd.toFixed(8)) + toUnits(i.refundedUsd.toFixed(8))),
    paidMinor: (i.amountMinor + i.refundedMinor).toString(),
    refundedUsd: i.refundedUsd.toFixed(8),
    refundedMinor: i.refundedMinor.toString(),
    /**
     * The credit notes of the payment's refunds. `deducted` marks one already taken off this
     * invoice's amount; any other corrects the invoice (a refund made after it was issued).
     */
    creditNotes: notes.map((n) => ({
      id: n.id,
      number: n.number,
      refundId: n.refundId,
      amountUsd: n.amountUsd.toFixed(8),
      currency: n.currency,
      amountMinor: n.amountMinor.toString(),
      issuedAt: n.createdAt.toISOString(),
      deducted: n.createdAt <= i.createdAt,
    })),
    exchangeRate: i.exchangeRate.toFixed(8),
    amountRials: i.amountRials?.toString() ?? null,
    vatPercent: i.vatPercent.toFixed(2),
    paidAt: i.paidAt.toISOString(),
    provider: i.provider,
    providerTxId: i.providerTxId,
    seller: (i.seller as InvoiceParty | null) ?? null,
    buyer: i.buyer as InvoiceParty,
    createdAt: i.createdAt.toISOString(),
  };
}

/** What an official invoice needs from the buyer, as the names of the missing profile fields. */
export function missingLegalDetails(party: InvoiceParty | null): string[] {
  if (!party) return ['legalName', 'nationalId', 'address', 'postalCode'];
  const missing: string[] = [];
  if (!party.legalName.trim()) missing.push('legalName');
  if (!party.nationalId || !isValidPartyId(party.partyType, party.nationalId))
    missing.push('nationalId');
  // A company is identified for tax by its economic code as well.
  if (party.partyType === 'legal' && !party.economicCode) missing.push('economicCode');
  if (!party.address) missing.push('address');
  if (!party.postalCode) missing.push('postalCode');
  return missing;
}

@Injectable()
export class TopupInvoicesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  get db() {
    return this.prisma.client;
  }

  async list(organizationId?: string) {
    const rows = await this.db.topupInvoice.findMany({
      where: organizationId ? { organizationId } : {},
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const notes = await this.#notes(rows.map((r) => r.paymentId));
    return rows.map((r) => topupInvoiceView(r, notes.get(r.paymentId)));
  }

  /** The credit notes of these payments' refunds, oldest first, by payment. */
  async #notes(paymentIds: string[]): Promise<Map<string, NoteRow[]>> {
    const byPayment = new Map<string, NoteRow[]>();
    if (paymentIds.length === 0) return byPayment;
    const notes = await this.db.creditNote.findMany({
      where: { paymentId: { in: paymentIds } },
      orderBy: { createdAt: 'asc' },
    });
    for (const n of notes) byPayment.set(n.paymentId, [...(byPayment.get(n.paymentId) ?? []), n]);
    return byPayment;
  }

  async #view(row: Row) {
    return topupInvoiceView(row, (await this.#notes([row.paymentId])).get(row.paymentId));
  }

  /** Issues the official invoice of a successful top-up; asking again returns the same one. */
  async request(ctx: OrgContext, paymentId: string) {
    const payment = await this.db.payment.findFirst({
      where: { id: paymentId, organizationId: ctx.organizationId },
    });
    if (!payment) throw new DiRouterError('not_found', { message: 'Payment not found' });
    const existing = await this.db.topupInvoice.findUnique({ where: { paymentId } });
    if (existing) return { invoice: await this.#view(existing), created: false };
    if (payment.status !== 'SUCCEEDED')
      throw new DiRouterError('validation_failed', {
        message: 'an official invoice can only be issued for a successful payment',
      });
    const profile = await this.db.billingProfile.findUnique({
      where: { organizationId: ctx.organizationId },
    });
    const buyer = profile ? await invoiceParty(this.db, ctx.organizationId) : null;
    const missing = missingLegalDetails(buyer);
    if (!buyer || missing.length > 0)
      throw new DiRouterError('validation_failed', {
        message: `complete the legal details first: ${missing.join(', ')}`,
        meta: { missing },
      });

    const row = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${NUMBERING_LOCK})`;
      const again = await tx.topupInvoice.findUnique({ where: { paymentId } });
      if (again) return { row: again, created: false };
      // An open refund may still take money back: the amount to invoice is not known yet.
      if ((await tx.refund.count({ where: { paymentId, status: { in: [...UNDECIDED] } } })) > 0)
        throw new DiRouterError('conflict', {
          message:
            'a refund of this payment is still being decided; ask for the official invoice once it is',
        });
      const refunds = await tx.refund.findMany({
        where: { paymentId, status: { in: [...REFUNDED] } },
        select: { amountUsd: true, amountMinor: true },
      });
      const refundedUsd = refunds.reduce((sum, r) => sum + toUnits(r.amountUsd.toFixed(8)), 0n);
      const refundedMinor = refunds.reduce((sum, r) => sum + r.amountMinor, 0n);
      const netUsd = toUnits(payment.amountUsd.toFixed(8)) - refundedUsd;
      const netMinor = payment.amountMinor - refundedMinor;
      if (netUsd <= 0n || netMinor <= 0n)
        throw new DiRouterError('validation_failed', {
          message:
            'this payment has been refunded in full, so no official invoice is issued for it',
        });
      const terms = await invoiceTerms(tx);
      const platform = await tx.organization.findFirst({
        where: { isPlatform: true, deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      const seller = platform ? await invoiceParty(tx, platform.id) : null;
      // A rial payment is invoiced for the rials that were charged; a dollar payment is shown in
      // rials at the rate in force today, when one is known.
      const irr = payment.currency === 'IRR' ? null : await effectiveIrrRate(tx);
      const amountRials =
        payment.currency === 'IRR'
          ? netMinor
          : irr
            ? usdToRials(fromUnits(netUsd), irr.rate)
            : null;
      const year = String((payment.completedAt ?? payment.createdAt).getUTCFullYear());
      const count = await tx.topupInvoice.count({
        where: { number: { startsWith: `TOP-${year}-` } },
      });
      const created = await tx.topupInvoice.create({
        data: {
          id: prefixedId('tin'),
          number: `TOP-${year}-${String(count + 1).padStart(6, '0')}`,
          organizationId: payment.organizationId,
          paymentId: payment.id,
          amountUsd: fromUnits(netUsd),
          currency: payment.currency,
          amountMinor: netMinor,
          refundedUsd: fromUnits(refundedUsd),
          refundedMinor,
          exchangeRate: payment.exchangeRate,
          amountRials,
          vatPercent: terms.vatPercent,
          paidAt: payment.completedAt ?? payment.createdAt,
          provider: payment.provider,
          providerTxId: payment.providerTxId,
          ...(seller ? { seller } : {}),
          buyer,
          requestedById: ctx.userId,
        },
      });
      await tx.auditLog.create({
        data: {
          id: prefixedId('aud'),
          organizationId: ctx.organizationId,
          actorUserId: ctx.userId,
          ...(ctx.ip ? { ip: ctx.ip } : {}),
          action: 'billing.topup_invoice_issued',
          targetType: 'topup_invoice',
          targetId: created.id,
          diff: {
            number: created.number,
            paymentId: payment.id,
            amountUsd: fromUnits(netUsd),
            ...(refundedUsd > 0n ? { refundedUsd: fromUnits(refundedUsd) } : {}),
          },
        },
      });
      return { row: created, created: true };
    });
    return { invoice: await this.#view(row.row), created: row.created };
  }

  async pdf(id: string, organizationId?: string): Promise<{ filename: string; body: Buffer }> {
    const row = await this.db.topupInvoice.findFirst({
      where: { id, ...(organizationId ? { organizationId } : {}) },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'Invoice not found' });
    const invoice = topupInvoiceView(row);
    const split = splitVat(invoice.amountUsd, invoice.vatPercent);
    return {
      filename: `${invoice.number}.pdf`,
      body: await renderTopupInvoicePdf({ ...invoice, ...split, createdAt: row.createdAt }),
    };
  }
}
