/**
 * Official invoices of top-ups (card 36.7). A customer asks for one per successful payment; it is
 * issued once, numbered without gaps (`TOP-<year>-<n>`) and keeps the seller's and the buyer's
 * legal details as they were at that moment, the amount paid and the exchange rate recorded on
 * the payment. Nothing is posted to the ledger: the credit was booked when the payment settled,
 * and VAT is booked by the monthly invoice when the credit is used (card 26.1).
 */
import {
  effectiveIrrRate,
  invoiceParty,
  type InvoiceParty,
  invoiceTerms,
  splitVat,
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

export function topupInvoiceView(i: Row) {
  return {
    id: i.id,
    number: i.number,
    organizationId: i.organizationId,
    paymentId: i.paymentId,
    amountUsd: i.amountUsd.toFixed(8),
    currency: i.currency,
    amountMinor: i.amountMinor.toString(),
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
    return rows.map(topupInvoiceView);
  }

  /** Issues the official invoice of a successful top-up; asking again returns the same one. */
  async request(ctx: OrgContext, paymentId: string) {
    const payment = await this.db.payment.findFirst({
      where: { id: paymentId, organizationId: ctx.organizationId },
    });
    if (!payment) throw new DiRouterError('not_found', { message: 'Payment not found' });
    const existing = await this.db.topupInvoice.findUnique({ where: { paymentId } });
    if (existing) return { invoice: topupInvoiceView(existing), created: false };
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
          ? payment.amountMinor
          : irr
            ? usdToRials(payment.amountUsd.toFixed(8), irr.rate)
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
          amountUsd: payment.amountUsd,
          currency: payment.currency,
          amountMinor: payment.amountMinor,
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
          diff: { number: created.number, paymentId: payment.id },
        },
      });
      return { row: created, created: true };
    });
    return { invoice: topupInvoiceView(row.row), created: row.created };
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
