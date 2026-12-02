/**
 * Toman pricing with an automatic exchange rate (card 35.3) against the fake rate source and the
 * fake Zibal, real Postgres and Valkey: the rate of the moment on every top-up, in the ledger and on
 * the invoice, and the last valid rate with a warning when the source is down.
 */
import { checkLedger, previousPeriod, verifyInvoice } from '@dirouter/db';
import { registerPayments } from '@dirouter/mock-provider/payments';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TokenService } from '../../auth/crypto.js';
import { createApp } from '../../bootstrap.js';
import { envSchema } from '../../env.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { ValkeyService } from '../../infra/valkey.service.js';
import { faDecimal } from '../pdf/format.js';
import { readPdf, visualText } from '../pdf/pdf-reader.js';
import { FxService, pickPath, toIrrRate } from './fx.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const CUSTOMER = 'org_fx_customer';

describe('reading a rate source', () => {
  it('finds the number by its path and turns tomans into rials', () => {
    const body = { usd: { sell: '105,000', buy: 104_000 }, list: [{ price: 1_050_000.5 }] };
    expect(toIrrRate(pickPath(body, 'usd.sell'), 'IRT')).toBe('1050000.00000000');
    expect(toIrrRate(pickPath(body, 'usd.buy'), 'IRR')).toBe('104000.00000000');
    expect(toIrrRate(pickPath(body, 'list.0.price'), 'IRR')).toBe('1050000.50000000');
  });

  it('refuses anything that is not a positive number', () => {
    for (const value of [undefined, null, 'n/a', '', -5, 0, '0', {}, '1e6'])
      expect(() => toIrrRate(value, 'IRR')).toThrow();
    expect(pickPath({ a: 1 }, 'a.b.c')).toBeUndefined();
  });
});

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('toman pricing and the automatic rate', () => {
  let app: NestFastifyApplication;
  const mock = Fastify({ forceCloseConnections: true });
  let apiUrl = '';
  let mockUrl = '';
  let mockHost = '';
  let operator = '';
  let platform = '';
  let customer = '';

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
  const json = async <T>(res: Promise<Response>) => (await (await res).json()) as T;
  const db = () => app.get(PrismaService).client;
  const fx = () => app.get(FxService);
  const balance = async () =>
    (
      await db().wallet.findUniqueOrThrow({ where: { organizationId: CUSTOMER } })
    ).balanceUsd.toFixed(8);
  const source = (state: { rate?: number; down?: boolean; garbage?: boolean }) =>
    fetch(`${mockUrl}/__fx`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(state),
    });
  const settings = (body: Record<string, unknown>) =>
    call('PUT', `orgs/${platform}/billing/settings`, operator, {
      exchangeRates: { IRR: '1000000' },
      topup: { minUsd: '1', maxUsd: '100' },
      providers: ['zibal', 'stripe'],
      ...body,
    });
  const topUp = async (body: Record<string, unknown>) => {
    const res = await call('POST', `orgs/${CUSTOMER}/wallet/payments`, customer, {
      provider: 'zibal',
      ...body,
    });
    expect(res.status).toBe(201);
    const { paymentId, redirectUrl } = (await res.json()) as {
      paymentId: string;
      redirectUrl: string;
    };
    const page = await fetch(redirectUrl, { redirect: 'manual' });
    await fetch(page.headers.get('location') ?? '', { redirect: 'manual' });
    return db().payment.findUniqueOrThrow({ where: { id: paymentId } });
  };
  type Options = { exchangeRates: Record<string, string> };
  type Currency = {
    displayCurrency: string;
    rate: { irrPerUsd: string; tomanPerUsd: string; stale: boolean } | null;
  };
  type Status = {
    rate: { irrPerUsd: string; baseRate: string; source: string; stale: boolean } | null;
    warning: string | null;
    lastError: { error: string } | null;
    history: { rate: string }[];
  };

  beforeAll(async () => {
    registerPayments(mock, {});
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockHost = `127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    mockUrl = `http://${mockHost}`;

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
      STRIPE_SECRET_KEY: 'sk_test_integration',
      STRIPE_WEBHOOK_SECRET: 'whsec_integration',
      STRIPE_BASE_URL: `${mockUrl}/stripe`,
      FX_RATE_URL: `${mockUrl}/fx/latest`,
      FX_RATE_JSON_PATH: 'usd.sell',
      FX_RATE_UNIT: 'IRR',
    });
    app = await createApp(env);
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, payments, billing_settings, fx_rates, invoices, billing_profiles, wallet_entries, wallet_transactions, wallets, organizations CASCADE',
    );
    await app
      .get(ValkeyService)
      .client.del('dirouter:billing:fx:refresh', 'dirouter:billing:fx:last-error');
    await app.init();
    await app.listen(0, '127.0.0.1');
    const aa = app.getHttpServer().address();
    apiUrl = `http://127.0.0.1:${String(typeof aa === 'object' && aa ? aa.port : 0)}`;
    (env as { PUBLIC_API_URL: string }).PUBLIC_API_URL = apiUrl;

    operator = (
      await json<{ accessToken: string }>(
        call('POST', 'auth/setup', undefined, {
          organizationName: 'Operator',
          name: 'O',
          email: 'fx-op@example.com',
          password: 'a-long-enough-password',
        }),
      )
    ).accessToken;
    platform =
      (await json<{ organizations: { id: string }[] }>(call('GET', 'auth/me', operator)))
        .organizations[0]?.id ?? '';
    const user = await db().user.create({
      data: { id: 'usr_fx_customer', email: 'fx-payer@example.com', name: 'P', passwordHash: 'x' },
    });
    await db().organization.create({
      data: {
        id: CUSTOMER,
        name: 'Toman payer',
        slug: 'fx-payer',
        memberships: { create: { id: 'mem_fx_customer', userId: user.id, role: 'OWNER' } },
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

  it('by default the operator’s manual rate is in force and the source is not read', async () => {
    expect((await settings({})).status).toBe(200);
    expect(await fx().tick()).toEqual({ skipped: 'manual' });
    const options = await json<Options>(
      call('GET', `orgs/${CUSTOMER}/wallet/payment-options`, customer),
    );
    expect(options.exchangeRates.IRR).toBe('1000000.00000000');
    const status = await json<Status>(call('GET', `orgs/${platform}/billing/fx-rate`, operator));
    expect(status).toMatchObject({ rate: { source: 'manual', stale: false }, warning: null });
    expect(await db().fxRate.count()).toBe(0);
  });

  it('with the automatic source the newest rate plus the margin is in force', async () => {
    expect((await settings({ fx: { source: 'auto', marginPercent: '2' } })).status).toBe(200);
    // Until the source has answered once, the manual rate carries on, with a warning.
    const before = await json<Status>(call('GET', `orgs/${platform}/billing/fx-rate`, operator));
    expect(before.rate?.source).toBe('manual');
    expect(before.warning).toMatch(/has not given a rate yet; the manual rate is in use/);

    expect(await fx().tick()).toMatchObject({ ok: true, rate: '1050000.00000000' });
    // Another replica in the same interval does not read the source again.
    expect(await fx().tick()).toEqual({ skipped: 'locked' });
    const status = await json<Status>(call('GET', `orgs/${platform}/billing/fx-rate`, operator));
    expect(status).toMatchObject({
      rate: {
        irrPerUsd: '1071000.00000000',
        baseRate: '1050000.00000000',
        source: mockHost,
        stale: false,
      },
      warning: null,
      lastError: null,
    });
    // Customers and visitors see the rate in force, not how it is made up.
    const visitor = await json<{ rate: Record<string, unknown> }>(call('GET', 'portal/fx-rate'));
    expect(visitor.rate).toMatchObject({
      irrPerUsd: '1071000.00000000',
      tomanPerUsd: '107100.00000000',
    });
    expect(visitor.rate).not.toHaveProperty('marginPercent');
  });

  it('an organization chooses its display currency: dollar, toman or rial', async () => {
    const initial = await json<Currency>(call('GET', `orgs/${CUSTOMER}/wallet/currency`, customer));
    expect(initial.displayCurrency).toBe('USD');
    for (const displayCurrency of ['IRR', 'IRT']) {
      const res = await call('PUT', `orgs/${CUSTOMER}/wallet/currency`, customer, {
        displayCurrency,
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Currency).displayCurrency).toBe(displayCurrency);
    }
    expect(
      (await call('PUT', `orgs/${CUSTOMER}/wallet/currency`, customer, { displayCurrency: 'EUR' }))
        .status,
    ).toBe(422);
    const saved = await json<Currency>(call('GET', `orgs/${CUSTOMER}/wallet/currency`, customer));
    expect(saved).toMatchObject({
      displayCurrency: 'IRT',
      rate: { tomanPerUsd: '107100.00000000', stale: false },
    });
  });

  it('a toman top-up is charged as typed and credited at the rate of that moment, which the ledger records', async () => {
    // 535,500 tomans = 5,355,000 rials; at 1,071,000 rials per dollar that is exactly 5 USD.
    const first = await topUp({ amount: '535500', currency: 'IRT' });
    expect(first).toMatchObject({ status: 'SUCCEEDED', currency: 'IRR', amountMinor: 5_355_000n });
    expect(first.amountUsd.toFixed(8)).toBe('5.00000000');
    expect(first.exchangeRate.toFixed(8)).toBe('1071000.00000000');
    expect(first).toMatchObject({ rateSource: mockHost, rateStale: false });
    expect(first.rateFetchedAt).toBeInstanceOf(Date);
    expect(await balance()).toBe('5.00000000');
    const tx = await db().walletTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `payment:${first.id}` },
    });
    expect(tx.metadata).toMatchObject({
      currency: 'IRR',
      amountMinor: '5355000',
      exchangeRate: '1071000.00000000',
      rateSource: mockHost,
    });

    // The market moves; the next top-up uses the new rate and the first keeps its own.
    await source({ rate: 1_100_000 });
    expect(await fx().refresh()).toMatchObject({ ok: true, rate: '1100000.00000000' });
    const second = await topUp({ amount: '5610000', currency: 'IRR' });
    expect(second.exchangeRate.toFixed(8)).toBe('1122000.00000000');
    expect(second.amountUsd.toFixed(8)).toBe('5.00000000');
    expect(await balance()).toBe('10.00000000');
    const again = await db().payment.findUniqueOrThrow({ where: { id: first.id } });
    expect(again.exchangeRate.toFixed(8)).toBe('1071000.00000000');

    // An amount that does not divide evenly is credited rounded down: never more than was paid.
    const odd = await topUp({ amount: '200001', currency: 'IRT' });
    expect(odd.amountMinor).toBe(2_000_010n);
    expect(odd.amountUsd.toFixed(8)).toBe('1.78254010');
    // A dollar amount still works and is charged in rials at the same rate, rounded up.
    const usd = await topUp({ amountUsd: '2' });
    expect(usd.amountMinor).toBe(2_244_000n);
    expect(await balance()).toBe('13.78254010');
  });

  it('refuses a toman amount outside the limits or without its currency', async () => {
    for (const body of [
      { amount: '1000', currency: 'IRT' },
      { amount: '99999999999', currency: 'IRT' },
      { amount: '535500' },
      { amount: '535500', currency: 'IRT', amountUsd: '5' },
      { amount: '5355.5', currency: 'IRT' },
      {},
    ])
      expect(
        (
          await call('POST', `orgs/${CUSTOMER}/wallet/payments`, customer, {
            provider: 'zibal',
            ...body,
          })
        ).status,
      ).toBe(422);
  });

  it('when the source is down the last valid rate stays in force, with a warning', async () => {
    await source({ down: true });
    expect(await fx().refresh()).toEqual({ ok: false, error: 'HTTP 503' });
    await source({ down: false, garbage: true });
    expect(await fx().refresh()).toEqual({ ok: false, error: 'the source gave no usable number' });
    // A jump that can only be a mistake (tomans for rials) is refused too.
    await source({ garbage: false, rate: 110_000 });
    const refused = await fx().refresh();
    expect(refused.ok).toBe(false);
    expect(refused.ok ? '' : refused.error).toMatch(/implausible/);
    await source({ down: true });

    // Nothing was stored: the last valid rate is still the one in force, and the operator is told why.
    const fresh = await json<Status>(call('GET', `orgs/${platform}/billing/fx-rate`, operator));
    expect(fresh.history).toHaveLength(2);
    expect(fresh).toMatchObject({ rate: { irrPerUsd: '1122000.00000000', stale: false } });
    expect(fresh.lastError?.error).toMatch(/implausible/);

    // Two hours without an answer (the rate rows are aged; stale after one): it is still used, marked.
    expect(
      (await settings({ fx: { source: 'auto', marginPercent: '2', staleAfterMinutes: 60 } }))
        .status,
    ).toBe(200);
    await db().$executeRaw`UPDATE fx_rates SET fetched_at = fetched_at - interval '2 hours'`;
    expect(await fx().refresh()).toEqual({ ok: false, error: 'HTTP 503' });
    const stale = await json<Status>(call('GET', `orgs/${platform}/billing/fx-rate`, operator));
    expect(stale).toMatchObject({
      rate: { irrPerUsd: '1122000.00000000', stale: true },
      lastError: { error: 'HTTP 503' },
    });
    expect(stale.warning).toMatch(/has not answered since .*; the last valid rate is still in use/);
    const shown = await json<Currency>(call('GET', `orgs/${CUSTOMER}/wallet/currency`, customer));
    expect(shown.rate).toMatchObject({ irrPerUsd: '1122000.00000000', stale: true });

    // Top-ups keep working at that rate and say so on the payment and in the ledger.
    const paid = await topUp({ amount: '561000', currency: 'IRT' });
    expect(paid).toMatchObject({ status: 'SUCCEEDED', rateStale: true });
    expect(paid.exchangeRate.toFixed(8)).toBe('1122000.00000000');
    expect(paid.amountUsd.toFixed(8)).toBe('5.00000000');
    const tx = await db().walletTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `payment:${paid.id}` },
    });
    expect(tx.metadata).toMatchObject({ exchangeRate: '1122000.00000000', rateStale: true });

    // The source comes back: the warning goes away. The operator confirms a real large move.
    await source({ down: false, rate: 1_200_000 });
    expect(await fx().refresh()).toMatchObject({ ok: true });
    const back = await json<Status>(call('GET', `orgs/${platform}/billing/fx-rate`, operator));
    expect(back).toMatchObject({ rate: { stale: false }, warning: null, lastError: null });
    await source({ rate: 5_000_000 });
    expect(await fx().refresh()).toMatchObject({ ok: false });
    const forced = await call(
      'POST',
      `orgs/${platform}/billing/fx-rate/refresh?acceptAnyChange=true`,
      operator,
    );
    expect(((await forced.json()) as { result: { ok: boolean } }).result.ok).toBe(true);
  });

  it('switching to the manual rate overrides the source', async () => {
    expect(
      (await settings({ exchangeRates: { IRR: '900000' }, fx: { source: 'manual' } })).status,
    ).toBe(200);
    const options = await json<Options>(
      call('GET', `orgs/${CUSTOMER}/wallet/payment-options`, customer),
    );
    expect(options.exchangeRates.IRR).toBe('900000.00000000');
    const manual = await topUp({ amount: '90000', currency: 'IRT' });
    expect(manual).toMatchObject({ rateSource: 'manual', rateStale: false, rateFetchedAt: null });
    expect(manual.amountUsd.toFixed(8)).toBe('1.00000000');
  });

  it('the invoice lists every top-up with what was paid and the rate recorded when it was made', async () => {
    const period = previousPeriod();
    const lastMonth = new Date(`${period}-15T12:00:00Z`);
    // The ledger is append-only, so its triggers are suspended for this test-only rewrite of
    // timestamps (the same move as in the invoices suite).
    await db().$transaction([
      db().$executeRawUnsafe(
        'ALTER TABLE wallet_entries DISABLE TRIGGER wallet_entries_no_update_delete',
      ),
      db().$executeRawUnsafe('ALTER TABLE wallet_entries DISABLE TRIGGER wallet_entries_balanced'),
      db().$executeRaw`UPDATE wallet_entries SET created_at = ${lastMonth}`,
      db().$executeRawUnsafe('ALTER TABLE wallet_entries ENABLE TRIGGER wallet_entries_balanced'),
      db().$executeRawUnsafe(
        'ALTER TABLE wallet_entries ENABLE TRIGGER wallet_entries_no_update_delete',
      ),
    ]);
    const generated = await call(
      'POST',
      `orgs/${platform}/billing/invoices/generate?period=${period}`,
      operator,
    );
    expect(generated.status).toBe(200);
    const [invoice] = await json<
      {
        id: string;
        totals: Record<string, string>;
        topups: {
          amountUsd: string;
          currency: string;
          amountMinor: string;
          exchangeRate: string;
        }[];
      }[]
    >(call('GET', `orgs/${CUSTOMER}/invoices`, customer));
    expect(invoice?.topups.map((t) => [t.amountMinor, t.exchangeRate, t.amountUsd])).toEqual(
      expect.arrayContaining([
        ['5355000', '1071000.00000000', '5.00000000'],
        ['5610000', '1122000.00000000', '5.00000000'],
        ['2000010', '1122000.00000000', '1.78254010'],
        ['900000', '900000.00000000', '1.00000000'],
      ]),
    );
    expect(invoice?.topups).toHaveLength(6);
    expect(invoice?.topups.every((t) => t.currency === 'IRR')).toBe(true);
    // The listed top-ups are the ledger's top-up total, to the last unit.
    expect(invoice?.totals.topup).toBe('19.78254010');
    expect(await verifyInvoice(db(), invoice?.id ?? '')).toEqual({ ok: true, problems: [] });

    const pdf = await call('GET', `orgs/${CUSTOMER}/invoices/${invoice?.id ?? ''}/pdf`, customer);
    expect(pdf.status).toBe(200);
    const lines = readPdf(Buffer.from(await pdf.arrayBuffer())).lines.map(visualText);
    const rows = lines.filter((l) => l.includes('zibal'));
    expect(rows).toHaveLength(6);
    // 535,500 tomans at 1,071,000 rials per dollar.
    expect(
      rows.some((l) => l.includes(faDecimal('535500', 0)) && l.includes(faDecimal('1071000', 0))),
    ).toBe(true);
  });

  it('the ledger is still zero-sum', async () => {
    expect(await checkLedger(db())).toMatchObject({
      totalUsd: '0.00000000',
      unbalancedTransactions: 0,
      driftedWallets: 0,
    });
  });
});
