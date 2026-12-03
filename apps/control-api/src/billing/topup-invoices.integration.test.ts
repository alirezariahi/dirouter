/**
 * Legal details and the official invoice of a top-up (card 36.7), against the fake Zibal, real
 * Postgres and Valkey.
 */
import { checkLedger } from '@dirouter/db';
import { registerPayments } from '@dirouter/mock-provider/payments';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TokenService } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { faDigits, faInteger } from './pdf/format.js';
import { readPdf, rtlReading, visualText } from './pdf/pdf-reader.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const CUSTOMER = 'org_ti_customer';
const OTHER = 'org_ti_other';
const BUYER = 'شرکت دادهٔ پارس';
const PROFILE = {
  partyType: 'legal',
  legalName: BUYER,
  nationalId: '۱۰۳۸۰۲۸۴۷۹۰',
  economicCode: '411111111111',
  address: 'تهران، خیابان ولیعصر، پلاک ۱۲',
  postalCode: '1234567890',
};
const noSpace = (text: string) => text.replace(/\s/g, '');

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('official invoices of top-ups', () => {
  let app: NestFastifyApplication;
  const mock = Fastify({ forceCloseConnections: true });
  let apiUrl = '';
  let mockUrl = '';
  let operator = '';
  let platform = '';
  let customer = '';
  let other = '';
  const year = String(new Date().getUTCFullYear());

  const call = (method: 'GET' | 'POST' | 'PUT', url: string, t?: string, body?: unknown) =>
    fetch(`${apiUrl}/api/v1/${url}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(t ? { authorization: `Bearer ${t}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const db = () => app.get(PrismaService).client;
  /** Starts a Zibal top-up of 5 USD; `pay` decides whether the payer completes it. */
  const topUp = async (pay: 'OK' | 'NOK' | 'leave', token = customer, org = CUSTOMER) => {
    const res = await call('POST', `orgs/${org}/wallet/payments`, token, {
      provider: 'zibal',
      amountUsd: '5',
    });
    const { paymentId, redirectUrl } = (await res.json()) as {
      paymentId: string;
      redirectUrl: string;
    };
    if (pay !== 'leave') {
      const page = await fetch(`${redirectUrl}?result=${pay}`, { redirect: 'manual' });
      await fetch(page.headers.get('location') ?? '', { redirect: 'manual' });
    }
    return paymentId;
  };
  const request = (paymentId: string, token = customer, org = CUSTOMER) =>
    call('POST', `orgs/${org}/wallet/payments/${paymentId}/official-invoice`, token);
  type Issued = {
    id: string;
    number: string;
    paymentId: string;
    amountUsd: string;
    amountMinor: string;
    amountRials: string;
    exchangeRate: string;
    vatPercent: string;
    buyer: Record<string, string>;
    seller: Record<string, string>;
  };
  let paid = '';

  beforeAll(async () => {
    registerPayments(mock, {});
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockUrl = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const env = envSchema.parse({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL,
      VALKEY_URL,
      MASTER_KEY: generateKey(),
      KEY_PEPPER: 'q'.repeat(32),
      JWT_SECRET: 'j'.repeat(32),
      INTERNAL_TOKEN: 'i'.repeat(32),
      PUBLIC_DASHBOARD_URL: 'https://app.example.test',
      ZIBAL_MERCHANT_ID: 'zibal',
      ZIBAL_BASE_URL: `${mockUrl}/zibal`,
    });
    app = await createApp(env);
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, payments, billing_settings, fx_rates, invoices, topup_invoices, billing_profiles, wallet_entries, wallet_transactions, wallets, organizations CASCADE',
    );
    await app.init();
    await app.listen(0, '127.0.0.1');
    const aa = app.getHttpServer().address();
    apiUrl = `http://127.0.0.1:${String(typeof aa === 'object' && aa ? aa.port : 0)}`;
    (env as { PUBLIC_API_URL: string }).PUBLIC_API_URL = apiUrl;

    operator = (
      (await (
        await call('POST', 'auth/setup', undefined, {
          organizationName: 'Operator',
          name: 'O',
          email: 'ti-op@example.com',
          password: 'a-long-enough-password',
        })
      ).json()) as { accessToken: string }
    ).accessToken;
    platform =
      (
        (await (await call('GET', 'auth/me', operator)).json()) as {
          organizations: { id: string }[];
        }
      ).organizations[0]?.id ?? '';
    const tokens = new TokenService('j'.repeat(32));
    for (const [org, slug] of [
      [CUSTOMER, 'ti-customer'],
      [OTHER, 'ti-other'],
    ] as const) {
      const user = await db().user.create({
        data: { id: `usr_${slug}`, email: `${slug}@example.com`, name: 'P', passwordHash: 'x' },
      });
      await db().organization.create({
        data: {
          id: org,
          name: slug,
          slug,
          memberships: { create: { id: `mem_${slug}`, userId: user.id, role: 'OWNER' } },
        },
      });
      const token = await tokens.signAccess({ sub: user.id, email: user.email });
      if (org === CUSTOMER) customer = token;
      else other = token;
    }
    expect(
      (
        await call('PUT', `orgs/${platform}/billing/settings`, operator, {
          exchangeRates: { IRR: '1050000' },
          topup: { minUsd: '1', maxUsd: '100' },
          providers: ['zibal'],
          tax: { vatPercent: '10' },
        })
      ).status,
    ).toBe(200);
    // The seller's details are the platform organization's billing profile.
    expect(
      (
        await call('PUT', `orgs/${platform}/billing-profile`, operator, {
          partyType: 'legal',
          legalName: 'دی‌روتر',
          nationalId: '14005550005',
          economicCode: '411111111112',
          address: 'تهران',
          postalCode: '1111111111',
        })
      ).status,
    ).toBe(200);
    paid = await topUp('OK');
  });

  afterAll(async () => {
    // The payer's browser is gone: drop its keep-alive connections so the server can close at once.
    app.getHttpServer().closeAllConnections();
    await app.close();
    if (mock.server.listening) await mock.close();
  });

  it('an invalid national ID is rejected when the legal details are saved', async () => {
    for (const [nationalId, partyType] of [
      ['10380284791', 'legal'], // wrong check digit
      ['۱۰۳۸۰۲۸۴۷۹۱', 'legal'], // the same in Persian digits
      ['10380284970', 'legal'], // two digits swapped
      ['1234567890', 'natural'], // a person's code with a wrong check digit
      ['1111111111', 'natural'],
    ]) {
      const res = await call('PUT', `orgs/${CUSTOMER}/billing-profile`, customer, {
        ...PROFILE,
        partyType,
        nationalId,
      });
      expect(res.status, nationalId).toBe(422);
      expect(JSON.stringify(await res.json())).toContain('check digit');
    }
    expect(await db().billingProfile.count({ where: { organizationId: CUSTOMER } })).toBe(0);
  });

  it('no official invoice without the legal details: the answer names what is missing', async () => {
    const none = await request(paid);
    expect(none.status).toBe(422);
    expect(JSON.stringify(await none.json())).toContain(
      'legalName, nationalId, address, postalCode',
    );
    // A profile that is saved but incomplete is still not enough for an official invoice.
    expect(
      (
        await call('PUT', `orgs/${CUSTOMER}/billing-profile`, customer, {
          partyType: 'legal',
          legalName: BUYER,
          nationalId: '10380284790',
        })
      ).status,
    ).toBe(200);
    const partial = await request(paid);
    expect(partial.status).toBe(422);
    expect(JSON.stringify(await partial.json())).toContain('economicCode, address, postalCode');
    expect(await db().topupInvoice.count()).toBe(0);
  });

  it('the issued invoice carries the customer’s legal details, the amount paid and the recorded rate', async () => {
    expect((await call('PUT', `orgs/${CUSTOMER}/billing-profile`, customer, PROFILE)).status).toBe(
      200,
    );
    const ledgerBefore = await db().walletTransaction.count();
    const res = await request(paid);
    expect(res.status).toBe(200);
    const invoice = (await res.json()) as Issued;
    expect(invoice).toMatchObject({
      number: `TOP-${year}-000001`,
      paymentId: paid,
      amountUsd: '5.00000000',
      amountMinor: '5250000',
      amountRials: '5250000',
      exchangeRate: '1050000.00000000',
      vatPercent: '10.00',
      buyer: {
        partyType: 'legal',
        legalName: BUYER,
        nationalId: '10380284790',
        economicCode: '411111111111',
        address: PROFILE.address,
        postalCode: '1234567890',
      },
      seller: { legalName: 'دی‌روتر', nationalId: '14005550005' },
    });

    // Asking again gives the same invoice, not a second number.
    const again = (await (await request(paid)).json()) as Issued;
    expect(again).toMatchObject({ id: invoice.id, number: invoice.number });
    expect(await db().topupInvoice.count()).toBe(1);
    // A document only: nothing was posted to the ledger for it.
    expect(await db().walletTransaction.count()).toBe(ledgerBefore);

    // The PDF shows the same legal details.
    const pdf = await call('GET', `orgs/${CUSTOMER}/official-invoices/${invoice.id}/pdf`, customer);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.headers.get('content-disposition')).toContain(`${invoice.number}.pdf`);
    const { lines } = readPdf(Buffer.from(await pdf.arrayBuffer()));
    const reading = lines.map(rtlReading);
    const visual = lines.map(visualText);
    expect(reading.some((l) => l.includes(noSpace(BUYER)))).toBe(true);
    for (const value of ['10380284790', '411111111111', '1234567890'])
      expect(
        visual.some((l) => l.includes(faDigits(value))),
        value,
      ).toBe(true);
    expect(visual.some((l) => l.includes(invoice.number))).toBe(true);
    expect(reading.some((l) => l.includes(noSpace('مشخصات خریدار')))).toBe(true);
    // 5,250,000 rials paid, and the rate of the payment.
    expect(visual.some((l) => l.includes(faInteger(5_250_000)))).toBe(true);
    expect(visual.some((l) => l.includes(faInteger(1_050_000)))).toBe(true);
  });

  it('an issued invoice keeps the details it was issued with', async () => {
    expect(
      (
        await call('PUT', `orgs/${CUSTOMER}/billing-profile`, customer, {
          ...PROFILE,
          legalName: 'نام تازهٔ شرکت',
          address: 'شیراز',
        })
      ).status,
    ).toBe(200);
    const [listed] = (await (
      await call('GET', `orgs/${CUSTOMER}/official-invoices`, customer)
    ).json()) as Issued[];
    expect(listed?.buyer).toMatchObject({ legalName: BUYER, address: PROFILE.address });
    // The next one is issued with the new details.
    const next = (await (await request(await topUp('OK'))).json()) as Issued;
    expect(next.buyer).toMatchObject({ legalName: 'نام تازهٔ شرکت', address: 'شیراز' });
    expect(next.number).toBe(`TOP-${year}-000002`);
  });

  it('numbers stay unique and gap-free when several are requested at once', async () => {
    const payments = [await topUp('OK'), await topUp('OK'), await topUp('OK')];
    // Each one twice, all at the same moment.
    const answers = await Promise.all([...payments, ...payments].map((id) => request(id)));
    expect(answers.every((r) => r.status === 200)).toBe(true);
    const numbers = (await db().topupInvoice.findMany({ orderBy: { number: 'asc' } })).map(
      (i) => i.number,
    );
    expect(numbers).toEqual([1, 2, 3, 4, 5].map((n) => `TOP-${year}-00000${String(n)}`));
  });

  it('only a successful payment of the same organization can be invoiced', async () => {
    const failed = await request(await topUp('NOK'));
    expect(failed.status).toBe(422);
    const pending = await request(await topUp('leave'));
    expect(pending.status).toBe(422);
    // Another organization cannot invoice, list or download this one's payment.
    expect((await request(paid, other, OTHER)).status).toBe(404);
    expect((await request(paid, other, CUSTOMER)).status).toBeGreaterThanOrEqual(403);
    const mine = (await (
      await call('GET', `orgs/${CUSTOMER}/official-invoices`, customer)
    ).json()) as Issued[];
    expect(
      (await call('GET', `orgs/${OTHER}/official-invoices/${mine[0]?.id ?? ''}/pdf`, other)).status,
    ).toBe(404);
    expect(await (await call('GET', `orgs/${OTHER}/official-invoices`, other)).json()).toEqual([]);
  });

  it('the operator sees every official invoice and the ledger is untouched and zero-sum', async () => {
    const all = (await (
      await call('GET', `orgs/${platform}/billing/official-invoices`, operator)
    ).json()) as Issued[];
    expect(all).toHaveLength(5);
    const pdf = await call(
      'GET',
      `orgs/${platform}/billing/official-invoices/${all[0]?.id ?? ''}/pdf`,
      operator,
    );
    expect(pdf.status).toBe(200);
    expect(
      (await call('GET', `orgs/${CUSTOMER}/billing/official-invoices`, customer)).status,
    ).toBeGreaterThanOrEqual(403);
    expect(await checkLedger(db())).toMatchObject({
      totalUsd: '0.00000000',
      unbalancedTransactions: 0,
      driftedWallets: 0,
    });
  });

  it('refunds: none for a payment refunded in full, the net for a partial one, and the credit notes of an issued one', async () => {
    type Refunded = Issued & {
      paidUsd: string;
      paidMinor: string;
      refundedUsd: string;
      refundedMinor: string;
      creditNotes: { number: string; amountUsd: string; deducted: boolean }[];
    };
    /** Zibal cannot refund: the operator pays out and records the reference. */
    const refund = async (paymentId: string, amountUsd?: string) => {
      const res = await call('POST', `orgs/${platform}/billing/refunds`, operator, {
        paymentId,
        ...(amountUsd ? { amountUsd } : {}),
        payoutReference: `payout-${paymentId}`,
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ status: 'succeeded' });
    };
    const issuedBefore = await db().topupInvoice.count();

    // Refunded in full: nothing is left to invoice, and no number is used.
    const full = await topUp('OK');
    await refund(full);
    const refused = await request(full);
    expect(refused.status).toBe(422);
    expect(JSON.stringify(await refused.json())).toContain('refunded in full');

    // Two of the five dollars refunded: invoiced for three, and the document says so.
    const partial = await topUp('OK');
    await refund(partial, '2');
    const res = await request(partial);
    expect(res.status).toBe(200);
    const net = (await res.json()) as Refunded;
    expect(net).toMatchObject({
      amountUsd: '3.00000000',
      amountMinor: '3150000',
      amountRials: '3150000',
      paidUsd: '5.00000000',
      paidMinor: '5250000',
      refundedUsd: '2.00000000',
      refundedMinor: '2100000',
      creditNotes: [{ amountUsd: '2.00000000', deducted: true }],
    });
    const pdf = await call('GET', `orgs/${CUSTOMER}/official-invoices/${net.id}/pdf`, customer);
    const { lines } = readPdf(Buffer.from(await pdf.arrayBuffer()));
    expect(lines.map(rtlReading).some((l) => l.includes(noSpace('پس از کسر بازپرداخت')))).toBe(
      true,
    );
    expect(lines.map(visualText).some((l) => l.includes(faInteger(3_150_000)))).toBe(true);
    expect(lines.map(visualText).some((l) => l.includes(faInteger(5_250_000)))).toBe(false);

    // While a refund is still being decided the amount is not known: no invoice yet.
    const asking = await topUp('OK');
    const asked = await call('POST', `orgs/${CUSTOMER}/wallet/refunds`, customer, {
      paymentId: asking,
    });
    const { id: refundId, status } = (await asked.json()) as { id: string; status: string };
    expect(status).toBe('pending');
    expect((await request(asking)).status).toBe(409);
    expect(
      (
        await call('POST', `orgs/${platform}/billing/refunds/${refundId}/reject`, operator, {
          reason: 'not eligible',
        })
      ).status,
    ).toBe(200);
    expect(await request(asking).then((r) => r.json())).toMatchObject({
      amountUsd: '5.00000000',
      refundedUsd: '0.00000000',
      creditNotes: [],
    });

    // An invoice issued before a refund stays as it was and lists the credit note correcting it.
    await refund(paid, '1');
    const listed = (await (
      await call('GET', `orgs/${CUSTOMER}/official-invoices`, customer)
    ).json()) as Refunded[];
    const first = listed.find((i) => i.paymentId === paid);
    expect(first).toMatchObject({ amountUsd: '5.00000000', refundedUsd: '0.00000000' });
    expect(first?.creditNotes).toMatchObject([{ amountUsd: '1.00000000', deducted: false }]);
    expect(first?.creditNotes[0]?.number).toMatch(/^CN-/);

    expect(await db().topupInvoice.count()).toBe(issuedBefore + 2);
    expect(await checkLedger(db())).toMatchObject({
      totalUsd: '0.00000000',
      unbalancedTransactions: 0,
      driftedWallets: 0,
    });
  });
});
