/**
 * Zibal, NextPay and Vandar against their simulators, real Postgres and Valkey (card 35.4): each
 * gateway's checkout, verify, duplicate callbacks and reconciliation, the customer's choice and the
 * fallback when a gateway is down.
 */
import { checkLedger } from '@dirouter/db';
import { registerPayments } from '@dirouter/mock-provider/payments';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TokenService } from '../../auth/crypto.js';
import { createApp } from '../../bootstrap.js';
import { envSchema } from '../../env.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { PaymentsService } from './payments.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const CUSTOMER = 'org_gw_customer';
const MINUTE = 60_000;

type Gateway = 'zibal' | 'nextpay' | 'vandar';
/** What each gateway's browser callback looks like for a given payment reference. */
const CALLBACK: Record<Gateway, (ref: string) => string> = {
  zibal: (ref) => `success=1&status=2&trackId=${ref}`,
  nextpay: (ref) => `trans_id=${ref}`,
  vandar: (ref) => `token=${ref}&payment_status=OK`,
};
/** 5 USD at 1,000,000.5 rials: rounded up to a rial, and to a whole toman for NextPay. */
const FIVE_USD: Record<Gateway, bigint> = {
  zibal: 5_000_003n,
  nextpay: 5_000_010n,
  vandar: 5_000_003n,
};

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('Iranian payment gateways', () => {
  let app: NestFastifyApplication;
  const mock = Fastify({ forceCloseConnections: true });
  let apiUrl = '';
  let mockUrl = '';
  let operator = '';
  let platform = '';
  let customer = '';
  let expected = 0;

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
  const balance = async () =>
    Number(
      (await db().wallet.findUniqueOrThrow({ where: { organizationId: CUSTOMER } })).balanceUsd,
    );
  const pay = async (provider: string, amountUsd: string, extra: Record<string, unknown> = {}) => {
    const res = await call('POST', `orgs/${CUSTOMER}/wallet/payments`, customer, {
      provider,
      amountUsd,
      ...extra,
    });
    return {
      status: res.status,
      ...((await res.json()) as {
        paymentId: string;
        redirectUrl: string;
        provider: string;
        fallbackFrom?: string;
      }),
    };
  };
  /** The payer's browser: open the gateway page and follow it back to us. */
  const browse = async (url: string) => {
    const page = await fetch(url, { redirect: 'manual' });
    const landing = await fetch(page.headers.get('location') ?? '', { redirect: 'manual' });
    return new URL(landing.headers.get('location') ?? '');
  };
  const payment = (id: string) => db().payment.findUniqueOrThrow({ where: { id } });
  const outage = (provider: string, down: boolean) =>
    fetch(`${mockUrl}/__payments/outage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, down }),
    });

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
      ZARINPAL_MERCHANT_ID: '00000000-0000-0000-0000-000000000000',
      ZARINPAL_BASE_URL: `${mockUrl}/zarinpal`,
      ZIBAL_MERCHANT_ID: 'zibal',
      ZIBAL_BASE_URL: `${mockUrl}/zibal`,
      NEXTPAY_API_KEY: '00000000-0000-0000-0000-000000000001',
      NEXTPAY_BASE_URL: `${mockUrl}/nextpay`,
      VANDAR_API_KEY: 'vandar-test-key',
      VANDAR_BASE_URL: `${mockUrl}/vandar`,
      STRIPE_SECRET_KEY: 'sk_test_integration',
      STRIPE_WEBHOOK_SECRET: 'whsec_integration',
      STRIPE_BASE_URL: `${mockUrl}/stripe`,
    });
    app = await createApp(env);
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, payments, billing_settings, wallet_entries, wallet_transactions, wallets, organizations CASCADE',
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
          email: 'gw-op@example.com',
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
    const user = await db().user.create({
      data: { id: 'usr_gw_customer', email: 'gw-payer@example.com', name: 'P', passwordHash: 'x' },
    });
    await db().organization.create({
      data: {
        id: CUSTOMER,
        name: 'Payer',
        slug: 'gw-payer',
        memberships: { create: { id: 'mem_gw_customer', userId: user.id, role: 'OWNER' } },
      },
    });
    customer = await new TokenService('j'.repeat(32)).signAccess({
      sub: user.id,
      email: user.email,
    });
  });

  afterAll(async () => {
    // The payer's browser is gone: drop its keep-alive connections so the server can close at once.
    app.getHttpServer().closeAllConnections();
    await app.close();
    if (mock.server.listening) await mock.close();
  });

  it('the customer is offered every gateway the operator switched on, in the operator’s order', async () => {
    const put = await call('PUT', `orgs/${platform}/billing/settings`, operator, {
      exchangeRates: { IRR: '1000000.5' },
      topup: { minUsd: '1', maxUsd: '100' },
      providers: ['zibal', 'nextpay', 'vandar', 'zarinpal', 'stripe'],
    });
    expect(put.status).toBe(200);
    const options = (await (
      await call('GET', `orgs/${CUSTOMER}/wallet/payment-options`, customer)
    ).json()) as { providers: string[] };
    expect(options.providers).toEqual(['zibal', 'nextpay', 'vandar', 'zarinpal', 'stripe']);
  });

  describe.each(['zibal', 'nextpay', 'vandar'] as const)('%s', (gateway) => {
    it('a paid top-up is verified with the gateway and credited once, however many callbacks arrive', async () => {
      const started = await pay(gateway, '5');
      expect(started).toMatchObject({ status: 201, provider: gateway });
      expect(started.redirectUrl.startsWith(`${mockUrl}/${gateway}/`)).toBe(true);
      expect((await payment(started.paymentId)).amountMinor).toBe(FIVE_USD[gateway]);

      const landing = await browse(started.redirectUrl);
      expect(landing.origin).toBe('https://app.example.test');
      expect(landing.searchParams.get('payment')).toBe(started.paymentId);
      expect(landing.searchParams.get('status')).toBe('succeeded');
      expected += 5;
      expect(await balance()).toBe(expected);

      // The payer reloads the callback page, several times and at once.
      const { providerRef } = await payment(started.paymentId);
      const replays = await Promise.all(
        Array.from({ length: 5 }, () =>
          call('GET', `payments/${gateway}/callback?${CALLBACK[gateway](String(providerRef))}`),
        ),
      );
      expect(replays.every((r) => r.status === 302)).toBe(true);
      expect(await balance()).toBe(expected);
      const p = await payment(started.paymentId);
      expect(p.status).toBe('SUCCEEDED');
      expect(p.providerTxId).toMatch(/^\d+$/);
      expect(
        await db().walletTransaction.count({
          where: { idempotencyKey: `payment:${started.paymentId}` },
        }),
      ).toBe(1);
    });

    it('a cancelled payment credits nothing, also when an "OK" callback is forged for it', async () => {
      const started = await pay(gateway, '7');
      const landing = await browse(`${started.redirectUrl}?result=NOK`);
      expect(landing.searchParams.get('status')).toBe('failed');
      expect(await payment(started.paymentId)).toMatchObject({
        status: 'FAILED',
        transactionId: null,
      });
      const { providerRef } = await payment(started.paymentId);
      const forged = await call(
        'GET',
        `payments/${gateway}/callback?${CALLBACK[gateway](String(providerRef))}`,
      );
      expect(forged.status).toBe(302);
      expect(await payment(started.paymentId)).toMatchObject({ status: 'FAILED' });
      expect(await balance()).toBe(expected);
    });

    it('reconciliation credits a payment whose callback was lost and expires one that was never paid', async () => {
      const lost = await pay(gateway, '2');
      // Paid at the gateway, but the browser never came back to us.
      await fetch(lost.redirectUrl, { redirect: 'manual' });
      const abandoned = await pay(gateway, '3');
      expect((await payment(lost.paymentId)).status).toBe('PENDING');

      const service = app.get(PaymentsService);
      // Five minutes later the unpaid one can still be paid, so it stays pending.
      const first = await service.reconcileOnce({ force: true, now: Date.now() + 5 * MINUTE });
      expect(first).toMatchObject({ checked: 2, succeeded: 1, pending: 1 });
      expected += 2;
      expect(await balance()).toBe(expected);
      expect(await payment(lost.paymentId)).toMatchObject({ status: 'SUCCEEDED' });

      // A second run changes nothing for the credited one and gives up on the dead session.
      const second = await service.reconcileOnce({ force: true, now: Date.now() + 45 * MINUTE });
      expect(second).toMatchObject({ checked: 1, expired: 1 });
      expect(await payment(abandoned.paymentId)).toMatchObject({
        status: 'EXPIRED',
        transactionId: null,
      });
      expect(await balance()).toBe(expected);
    });
  });

  it('when the chosen gateway is down the checkout falls back to the next rial gateway', async () => {
    await outage('zibal', true);
    const started = await pay('zibal', '4');
    expect(started).toMatchObject({ status: 201, provider: 'nextpay', fallbackFrom: 'zibal' });
    expect(started.redirectUrl.startsWith(`${mockUrl}/nextpay/`)).toBe(true);
    // The attempt at the gateway that was down is on record as failed, with the reason.
    const failed = await db().payment.findFirstOrThrow({
      where: { organizationId: CUSTOMER, provider: 'zibal', status: 'FAILED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(failed.failureReason).toMatch(/unreachable \(HTTP 503\)/);
    const landing = await browse(started.redirectUrl);
    expect(landing.searchParams.get('status')).toBe('succeeded');
    expected += 4;
    expect(await balance()).toBe(expected);

    // Two gateways down: the third takes it.
    await outage('nextpay', true);
    expect(await pay('zibal', '4')).toMatchObject({ provider: 'vandar', fallbackFrom: 'zibal' });
    await outage('nextpay', false);
    await outage('zibal', false);
  });

  it('fallback can be refused, never crosses to a gateway of another currency, and fails cleanly when all are down', async () => {
    await outage('zibal', true);
    expect((await pay('zibal', '4', { fallback: false })).status).toBe(503);
    for (const gateway of ['nextpay', 'vandar', 'zarinpal']) await outage(gateway, true);
    // Stripe is up, but it charges dollars to a foreign card: it is not a substitute.
    expect((await pay('zibal', '4')).status).toBe(503);
    expect(
      await db().payment.count({
        where: { organizationId: CUSTOMER, provider: 'stripe' },
      }),
    ).toBe(0);
    for (const gateway of ['zibal', 'nextpay', 'vandar', 'zarinpal']) await outage(gateway, false);
    expect(await balance()).toBe(expected);
  });

  it('an outage during verify leaves the payment pending, and reconciliation credits it once the gateway is back', async () => {
    const started = await pay('vandar', '6');
    await fetch(started.redirectUrl, { redirect: 'manual' });
    const { providerRef } = await payment(started.paymentId);
    await outage('vandar', true);
    const landing = await call(
      'GET',
      `payments/vandar/callback?${CALLBACK.vandar(String(providerRef))}`,
    );
    expect(new URL(landing.headers.get('location') ?? '').searchParams.get('status')).toBe(
      'pending',
    );
    expect(await balance()).toBe(expected);
    await outage('vandar', false);
    const result = await app
      .get(PaymentsService)
      .reconcileOnce({ force: true, now: Date.now() + 5 * MINUTE });
    expect(result).toMatchObject({ succeeded: 1 });
    expected += 6;
    expect(await balance()).toBe(expected);
  });

  it('an unknown gateway or reference in a callback is ignored', async () => {
    for (const path of ['payments/paypal/callback?token=x', 'payments/zibal/callback?trackId=1']) {
      const res = await call('GET', path);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://app.example.test/billing?payment=unknown');
    }
  });

  it('the ledger is still zero-sum', async () => {
    expect(await checkLedger(db())).toMatchObject({
      totalUsd: '0.00000000',
      unbalancedTransactions: 0,
      driftedWallets: 0,
    });
  });
});
