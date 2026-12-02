/** The official invoice of a top-up (card 36.7), read back from the PDF as a viewer shows it. */
import { splitVat } from '@dirouter/db';
import { describe, expect, it } from 'vitest';

import { faDecimal, faDigits, faInteger } from './format.js';
import { readPdf, rtlReading, visualText } from './pdf-reader.js';
import {
  renderTopupInvoicePdf,
  rialSplit,
  type TopupInvoicePdfInput,
} from './topup-invoice-pdf.js';

const noSpace = (text: string) => text.replace(/\s/g, '');
const split = splitVat('5', '10');
const input: TopupInvoicePdfInput = {
  number: 'TOP-2026-000007',
  organizationId: 'org_test',
  paymentId: 'pay_test',
  createdAt: new Date('2026-11-24T10:00:00Z'),
  paidAt: '2026-11-23T10:00:00Z',
  provider: 'zibal',
  providerTxId: '100123',
  amountUsd: '5.00000000',
  currency: 'IRR',
  amountMinor: '5250000',
  exchangeRate: '1050000.00000000',
  amountRials: '5250000',
  vatPercent: '10.00',
  ...split,
  seller: {
    partyType: 'legal',
    legalName: 'دی‌روتر',
    nationalId: '14005550005',
    economicCode: '411111111112',
    registrationNumber: null,
    address: 'تهران',
    postalCode: '1111111111',
    phone: null,
  },
  buyer: {
    partyType: 'legal',
    legalName: 'شرکت دادهٔ پارس',
    nationalId: '10380284790',
    economicCode: '411111111111',
    registrationNumber: null,
    address: 'تهران، خیابان ولیعصر، پلاک ۱۲',
    postalCode: '1234567890',
    phone: null,
  },
};

describe('official top-up invoice PDF', () => {
  it('splits the rials like the dollars, adding up to what was paid', () => {
    expect(rialSplit(5_250_000n, split.grossUsd, split.vatUsd)).toEqual({
      gross: 5_250_000n,
      vat: 477_273n,
      net: 4_772_727n,
    });
    for (const [rials, gross, percent] of [
      [1n, '0.00000095', '10'],
      [999_999_999n, '953.27', '9.5'],
      [5_250_000n, '5', '0'],
    ] as const) {
      const s = splitVat(gross, percent);
      const r = rialSplit(rials, s.grossUsd, s.vatUsd);
      expect(r.net + r.vat).toBe(rials);
    }
  });

  it('prints the buyer’s legal details, the amount paid, the VAT and the recorded rate', async () => {
    const { lines } = readPdf(await renderTopupInvoicePdf(input));
    const reading = lines.map(rtlReading);
    const visual = lines.map(visualText);
    const buyerBox = reading.findIndex((l) => l.includes(noSpace('مشخصات خریدار')));
    expect(buyerBox).toBeGreaterThan(
      reading.findIndex((l) => l.includes(noSpace('مشخصات فروشنده'))),
    );
    // The buyer's details are in the buyer's box, below its heading.
    const after = (text: string, from: string[]) =>
      from.slice(buyerBox).some((l) => l.includes(text));
    expect(after(noSpace('شرکت دادهٔ پارس'), reading)).toBe(true);
    expect(after(faDigits('10380284790'), visual)).toBe(true);
    expect(after(faDigits('411111111111'), visual)).toBe(true);
    expect(after(faDigits('1234567890'), visual)).toBe(true);
    expect(after(noSpace('تهران، خیابان ولیعصر'), reading)).toBe(true);

    expect(visual.some((l) => l.includes('TOP-2026-000007'))).toBe(true);
    const total = lines.find((l) => rtlReading(l).includes(noSpace('جمع کل پرداخت'))) ?? [];
    expect(visualText(total)).toContain(faInteger(5_250_000));
    expect(visualText(total)).toContain(faDecimal('5.00'));
    const vat = lines.find((l) => rtlReading(l).includes(noSpace('مالیات بر ارزش افزوده'))) ?? [];
    expect(visualText(vat)).toContain(faInteger(477_273));
    expect(visual.some((l) => l.includes(faInteger(1_050_000)))).toBe(true);
    expect(visual.some((l) => l.includes(faInteger(525_000)))).toBe(true);
    expect(visual.some((l) => l.includes('zibal'))).toBe(true);
  });

  it('a dollar payment without a rial rate has no rial column and no rate line', async () => {
    const { lines } = readPdf(
      await renderTopupInvoicePdf({
        ...input,
        currency: 'USD',
        amountMinor: '500',
        exchangeRate: '1.00000000',
        amountRials: null,
        provider: 'stripe',
      }),
    );
    const reading = lines.map(rtlReading);
    expect(reading.some((l) => l.includes('ریال'))).toBe(false);
    expect(reading.some((l) => l.includes(noSpace('جمع کل پرداخت')))).toBe(true);
  });
});
