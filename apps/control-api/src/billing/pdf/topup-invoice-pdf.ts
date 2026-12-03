/**
 * The official invoice of one top-up (card 36.7), in the same Persian layout as the monthly invoice
 * (card 26.1): seller and buyer legal details, the credit bought as the single item, VAT on its own
 * row, the amount paid and the exchange rate recorded on the payment.
 */
import { fromUnits, type InvoiceParty, toUnits } from '@dirouter/db';

import { faDecimal, faDigits, faInteger, jalaliDate } from './format.js';
import { drawParties, MARGIN, MUTED, Page, RIGHT, RULE } from './invoice-pdf.js';
import { ltr } from './rtl.js';

export interface TopupInvoicePdfInput {
  number: string;
  organizationId: string;
  paymentId: string;
  createdAt: Date;
  paidAt: string;
  provider: string;
  providerTxId: string | null;
  /** The amount invoiced: what was paid less `refundedUsd`. */
  amountUsd: string;
  /** What was paid and the refunds deducted from it when the invoice was issued. */
  paidUsd?: string | undefined;
  refundedUsd?: string | undefined;
  currency: string;
  amountMinor: string;
  exchangeRate: string;
  amountRials: string | null;
  vatPercent: string;
  /** VAT-inclusive split of `amountUsd`. */
  grossUsd: string;
  netUsd: string;
  vatUsd: string;
  seller: InvoiceParty | null;
  buyer: InvoiceParty;
}

const usd = (amount: string) => faDecimal(fromUnits(toUnits(amount)));

/** Rials split like the dollars, so net + VAT is exactly the amount paid. */
export function rialSplit(amountRials: bigint, grossUsd: string, vatUsd: string) {
  const gross = toUnits(grossUsd);
  const vat = gross > 0n ? (amountRials * toUnits(vatUsd) * 2n + gross) / (2n * gross) : 0n;
  return { gross: amountRials, vat, net: amountRials - vat };
}

export async function renderTopupInvoicePdf(input: TopupInvoicePdfInput): Promise<Buffer> {
  const title = `صورتحساب ${input.number}`;
  const page = new Page(title);
  const rials =
    input.amountRials === null
      ? null
      : rialSplit(BigInt(input.amountRials), input.grossUsd, input.vatUsd);

  // ── Header ──
  page.line('صورتحساب فروش کالا و خدمات', MARGIN, RIGHT, 'right', { size: 16, bold: true });
  page.line('DiRouter', MARGIN, RIGHT, 'left', { size: 16, bold: true, base: 'ltr' });
  page.y += 30;
  page.line(`شمارهٔ صورتحساب: ${ltr(input.number)}`, MARGIN, RIGHT, 'right', {
    size: 10,
    bold: true,
  });
  page.line(`تاریخ صدور: ${jalaliDate(input.createdAt)}`, MARGIN, RIGHT, 'left', { size: 10 });
  page.y += 17;
  page.line(`تاریخ پرداخت: ${jalaliDate(new Date(input.paidAt))}`, MARGIN, RIGHT, 'right', {
    size: 9,
  });
  page.line('صورتحساب رسمی شارژ کیف پول', MARGIN, RIGHT, 'left', { size: 9, color: MUTED });
  page.y += 22;

  drawParties(page, input.seller, input.buyer);

  // ── The item ──
  const xIrr = MARGIN + (rials ? 130 : 0);
  const xUsd = xIrr + 120;
  const head = { size: 8.5, bold: true };
  page.band(page.y, 20);
  page.line('شرح کالا یا خدمات', xUsd + 4, RIGHT - 8, 'right', head, page.y + 5);
  page.line('مبلغ (دلار)', xIrr, xUsd, 'center', head, page.y + 5);
  if (rials) page.line('مبلغ (ریال)', MARGIN, xIrr, 'center', head, page.y + 5);
  page.y += 24;
  const row = (label: string, amountUsd: string, amountRials: bigint | null, bold = false) => {
    const o = { bold, size: bold ? 10 : 9 };
    page.line(label, xUsd + 4, RIGHT - 8, 'right', o);
    page.line(usd(amountUsd), xIrr, xUsd - 6, 'left', { ...o, base: 'ltr' });
    if (amountRials !== null)
      page.line(faInteger(amountRials), MARGIN + 4, xIrr - 6, 'left', { ...o, base: 'ltr' });
    page.y += bold ? 19 : 16;
  };
  row('اعتبار پیش‌پرداخت خدمات هوش مصنوعی (شارژ کیف پول)', input.netUsd, rials?.net ?? null);
  page.rule(page.y - 3, MARGIN, RIGHT, RULE, 0.8);
  row('جمع مبلغ بدون مالیات', input.netUsd, rials?.net ?? null);
  row(
    `مالیات بر ارزش افزوده (${faDecimal(input.vatPercent, 0)}٪)`,
    input.vatUsd,
    rials?.vat ?? null,
  );
  page.rule(page.y - 3, MARGIN, RIGHT, RULE, 0.8);
  const refunded = toUnits(input.refundedUsd ?? '0') > 0n;
  row(
    refunded ? 'جمع کل پس از کسر بازپرداخت' : 'جمع کل پرداخت‌شده',
    input.grossUsd,
    rials?.gross ?? null,
    true,
  );
  page.y += 6;

  // ── Payment ──
  const fact = (text: string, bold = false) => {
    page.line(text, MARGIN, RIGHT, 'right', { size: 9, bold });
    page.y += 15;
  };
  if (rials) {
    const toman = faDecimal(
      `${(rials.gross / 10n).toString()}.${(rials.gross % 10n).toString()}`,
      0,
    );
    fact(`جمع کل به تومان: ${toman} تومان`, true);
  }
  if (input.currency === 'IRR')
    fact(
      `نرخ تبدیل ثبت‌شده در لحظهٔ پرداخت: هر دلار آمریکا ${faDecimal(input.exchangeRate, 0)} ریال`,
    );
  else if (rials) fact('مبلغ ریالی با نرخ تبدیل روز صدور این صورتحساب محاسبه شده است.');
  // A partly refunded payment is invoiced for what was kept, and the document says so.
  if (refunded) {
    page.y += page.paragraph(
      `مبلغ پرداخت‌شده ${usd(input.paidUsd ?? input.amountUsd)} دلار بود که ${usd(input.refundedUsd ?? '0')} دلار آن پیش از صدور این صورتحساب بازپرداخت شده است؛ این صورتحساب برای مبلغ خالص ${usd(input.amountUsd)} دلار صادر شده است.`,
      MARGIN,
      RIGHT,
      { size: 9, bold: true },
    );
  }
  fact(`درگاه پرداخت: ${ltr(input.provider)}`);
  if (input.providerTxId) fact(`شمارهٔ پیگیری: ${ltr(faDigits(input.providerTxId))}`);
  fact(`شناسهٔ پرداخت: ${ltr(input.paymentId)}`);

  // ── Notes ──
  page.y += 6;
  for (const note of [
    'این صورتحساب برای شارژ کیف پول صادر شده است؛ مبلغ پرداخت‌شده شامل مالیات بر ارزش افزوده است و مالیات به‌صورت قلم جدا نشان داده شده است.',
    'مشخصات خریدار همان اطلاعات حقوقی ثبت‌شده در زمان صدور است.',
  ])
    page.y += page.paragraph(note, MARGIN, RIGHT, { size: 8, color: MUTED });
  page.line(`شناسهٔ سازمان: ${ltr(input.organizationId)}`, MARGIN, RIGHT, 'right', {
    size: 7.5,
    color: MUTED,
  });
  return page.toBuffer();
}
