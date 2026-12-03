/**
 * Auto-recharge against the fake Stripe and Zarinpal, real Postgres, Valkey and SMTP (card 35.1).
 */
import { registerPayments } from '@dirouter/mock-provider/payments';
import { checkLedger, SYSTEM_WALLETS } from '@dirouter/db';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { TokenService } from '../../auth/crypto.js';
import { createApp } from '../../bootstrap.js';
import { envSchema } from '../../env.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { decodeBody, type SmtpSink, startSmtpSink } from '../../infra/smtp-sink.testing.js';
import { WalletsService } from '../wallets.service.js';
import {
  AutoRechargeService,
  backoffMs,
  MAX_CONSECUTIVE_FAILURES,
} from './auto-recharge.service.js';
import {
  PaymentsService,
  STORED_CHARGE_RETRY_MS,
  UNANSWERED_EXPIRE_MS,
} from './payments.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const WEBHOOK_SECRET = 'whsec_integration';
const CUSTOMER = 'org_ar_customer';
const OWNER_EMAIL = 'ar-owner@example.com';
const MINUTE = 60_000;

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('auto-recharge and the low-balance alert', () => {
  let app: NestFastifyApplication;
  let smtp: SmtpSink;
  const mock = Fastify();
  let apiUrl = '';
  let mockUrl = '';
  let operator = '';
  let platform = '';
  let customer = '';

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    t?: string,
    body?: unknown,
  ) =>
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
    (
      await db().wallet.findUniqueOrThrow({ where: { organizationId: CUSTOMER } })
    ).balanceUsd.toFixed(8);
  const run = (now = Date.now()) => app.get(AutoRechargeService).runOnce({ force: true, now });
  const state = async () =>
    (await (await call('GET', `orgs/${CUSTOMER}/wallet/auto-recharge`, customer)).json()) as {
      enabled: boolean;
      mode: string | null;
      storedMethods: { provider: string; label: string | null }[];
      attemptsToday: number;
      consecutiveFailures: number;
      lastFailureReason: string | null;
      pausedAt: string | null;
      pendingPayment: { paymentId: string; checkoutUrl: string } | null;
      lowBalanceAlertUsd: string | null;
    };
  const save = (body: Record<string, unknown>) =>
    call('PUT', `orgs/${CUSTOMER}/wallet/auto-recharge`, customer, {
      enabled: true,
      thresholdUsd: '5',
      amountUsd: '20',
      provider: 'stripe',
      maxPerDay: 3,
      ...body,
    });
  /** Spends from the wallet through the ledger, like usage does. */
  const spendTo = async (target: string) => {
    const wallet = await db().wallet.findUniqueOrThrow({ where: { organizationId: CUSTOMER } });
    const amount = (Number(wallet.balanceUsd) - Number(target)).toFixed(8);
    if (Number(amount) <= 0) return;
    await app.get(WalletsService).post({
      kind: 'usage',
      idempotencyKey: `ar-test:${String(Date.now())}:${String(Math.random())}`,
      legs: [
        { walletId: wallet.id, amountUsd: `-${amount}` },
        { walletId: SYSTEM_WALLETS.revenue, amountUsd: amount },
      ],
    });
  };
  const autoPayments = () =>
    db().payment.findMany({
      where: { organizationId: CUSTOMER, origin: { startsWith: 'auto_recharge' } },
      orderBy: { createdAt: 'asc' },
    });
  const mails = (subject: string) =>
    smtp.to(OWNER_EMAIL).filter((m) => m.raw.includes(`Subject: [DiRouter] ${subject}`));

  beforeAll(async () => {
    smtp = await startSmtpSink();
    const mockOptions: NonNullable<Parameters<typeof registerPayments>[1]> = {
      stripeWebhookSecret: WEBHOOK_SECRET,
    };
    registerPayments(mock, mockOptions);
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockUrl = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    mockOptions.publicUrl = mockUrl;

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
      PUBLIC_PORTAL_URL: 'https://portal.example.test',
      ZARINPAL_MERCHANT_ID: '00000000-0000-0000-0000-000000000000',
      ZARINPAL_BASE_URL: `${mockUrl}/zarinpal`,
      STRIPE_SECRET_KEY: 'sk_test_integration',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_BASE_URL: `${mockUrl}/stripe`,
      SMTP_URL: smtp.url,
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
    mockOptions.stripeWebhookUrl = `${apiUrl}/api/v1/payments/stripe/webhook`;

    operator = (
      (await (
        await call('POST', 'auth/setup', undefined, {
          organizationName: 'Operator',
          name: 'O',
          email: 'ar-op@example.com',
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
      data: { id: 'usr_ar_customer', email: OWNER_EMAIL, name: 'P', passwordHash: 'x' },
    });
    await db().organization.create({
      data: {
        id: CUSTOMER,
        name: 'Recharger',
        slug: 'recharger',
        prepaid: true,
        memberships: { create: { id: 'mem_ar_customer', userId: user.id, role: 'OWNER' } },
      },
    });
    customer = await new TokenService('j'.repeat(32)).signAccess({
      sub: user.id,
      email: user.email,
    });
    expect(
      (
        await call('PUT', `orgs/${platform}/billing/settings`, operator, {
          exchangeRates: { IRR: '1000000' },
          topup: { minUsd: '1', maxUsd: '100' },
          providers: ['zarinpal', 'stripe'],
        })
      ).status,
    ).toBe(200);
  });

  afterAll(async () => {
    // The payer's browser is gone: drop its keep-alive connections so the server can close at once.
    app.getHttpServer().closeAllConnections();
    await app.close();
    if (mock.server.listening) await mock.close();
    await smtp.close();
  });

  it('backs off 15 minutes after a failure, doubling', () => {
    expect([0, 1, 2, 3].map(backoffMs)).toEqual([0, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE]);
  });

  it('refuses settings outside the top-up limits or with an unavailable provider', async () => {
    expect((await save({ amountUsd: '500' })).status).toBe(422);
    expect((await save({ provider: 'paypal' })).status).toBe(422);
    expect((await save({ maxPerDay: 0 })).status).toBe(422);
  });

  it('a top-up that keeps the card stores only the provider references', async () => {
    const res = await call('POST', `orgs/${CUSTOMER}/wallet/payments`, customer, {
      provider: 'stripe',
      amountUsd: '10',
      saveMethod: true,
    });
    const { redirectUrl } = (await res.json()) as { redirectUrl: string };
    const page = await fetch(redirectUrl, { redirect: 'manual' });
    await fetch(page.headers.get('location') ?? '', { redirect: 'manual' });
    expect(await balance()).toBe('10.00000000');
    const stored = await db().storedPaymentMethod.findMany({ where: { organizationId: CUSTOMER } });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ provider: 'stripe', label: 'visa •••• 4242' });
    expect(stored[0]?.customerRef).toMatch(/^cus_/);
    expect(stored[0]?.methodRef).toMatch(/^pm_/);
  });

  it('when the balance reaches the threshold the stored card is charged at the mock gateway and the credit is in the ledger', async () => {
    expect((await save({})).status).toBe(200);
    expect(await state()).toMatchObject({ enabled: true, mode: 'stored_method' });

    // Above the threshold nothing happens.
    expect(await run()).toMatchObject({ checked: 1, idle: 1 });
    expect(await autoPayments()).toHaveLength(0);

    await spendTo('5');
    expect(await run()).toMatchObject({ checked: 1, charged: 1 });
    expect(await balance()).toBe('25.00000000');

    const [payment] = await autoPayments();
    expect(payment).toMatchObject({
      origin: 'auto_recharge',
      status: 'SUCCEEDED',
      provider: 'stripe',
      amountMinor: 2000n,
    });
    expect(payment?.providerRef).toMatch(/^pi_/);
    // The mock gateway really holds the charge.
    const intent = (await (
      await fetch(`${mockUrl}/stripe/v1/payment_intents/${String(payment?.providerRef)}`)
    ).json()) as { status: string; amount: number };
    expect(intent).toMatchObject({ status: 'succeeded', amount: 2000 });
    // One balanced top-up transaction, funded by the funding account.
    const tx = await db().walletTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `payment:${String(payment?.id)}` },
      include: { entries: true },
    });
    expect(tx.kind).toBe('topup');
    expect(tx.entries.map((e) => e.amountUsd.toFixed(2)).sort()).toEqual(['-20.00', '20.00']);
    expect(await checkLedger(db())).toMatchObject({
      totalUsd: '0.00000000',
      unbalancedTransactions: 0,
      driftedWallets: 0,
    });

    // The balance is above the threshold again: the next run does nothing.
    expect(await run()).toMatchObject({ idle: 1 });
    expect(await autoPayments()).toHaveLength(1);
  });

  it('a failed charge is told to the customer, retried with back-off and paused after three in a row', async () => {
    const stored = await db().storedPaymentMethod.findFirstOrThrow({
      where: { organizationId: CUSTOMER },
    });
    await fetch(`${mockUrl}/__payments/stripe/customers/${stored.customerRef}/decline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ declined: true }),
    });
    // A fresh day and a higher cap, so only the failure handling limits the attempts.
    await db().payment.deleteMany({ where: { organizationId: CUSTOMER, origin: 'auto_recharge' } });
    expect((await save({ maxPerDay: 10 })).status).toBe(200);
    await spendTo('3');
    const before = await balance();

    const t0 = Date.now();
    expect(await run(t0)).toMatchObject({ failed: 1 });
    expect(await state()).toMatchObject({
      consecutiveFailures: 1,
      lastFailureReason: 'Your card was declined.',
      pausedAt: null,
    });
    expect(mails('Auto-recharge failed')).toHaveLength(1);
    expect(decodeBody(mails('Auto-recharge failed')[0]?.raw ?? '')).toContain(
      'Your card was declined.',
    );

    // Run after run inside the back-off window: no new attempt, no new email.
    for (const later of [1, 5, 14])
      expect(await run(t0 + later * MINUTE)).toMatchObject({ waiting: 1 });
    expect(await autoPayments()).toHaveLength(1);
    expect(mails('Auto-recharge failed')).toHaveLength(1);

    expect(await run(t0 + 16 * MINUTE)).toMatchObject({ failed: 1 });
    expect(await run(t0 + 17 * MINUTE)).toMatchObject({ waiting: 1 });
    expect(await run(t0 + 50 * MINUTE)).toMatchObject({ paused: 1 });
    const paused = await state();
    expect(paused.consecutiveFailures).toBe(MAX_CONSECUTIVE_FAILURES);
    expect(paused.pausedAt).not.toBeNull();
    expect(decodeBody(mails('Auto-recharge failed')[2]?.raw ?? '')).toContain('is now paused');

    // Paused: however often and however much later it runs, nothing is attempted any more.
    for (const later of [51, 500, 5_000])
      expect(await run(t0 + later * MINUTE)).toMatchObject({ checked: 0 });
    const attempts = await autoPayments();
    expect(attempts).toHaveLength(3);
    expect(attempts.every((p) => p.status === 'FAILED' && p.transactionId === null)).toBe(true);
    expect(mails('Auto-recharge failed')).toHaveLength(3);
    expect(await balance()).toBe(before);

    // The card works again and the customer saves the settings: auto-recharge resumes.
    await fetch(`${mockUrl}/__payments/stripe/customers/${stored.customerRef}/decline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ declined: false }),
    });
    expect((await save({ maxPerDay: 10 })).status).toBe(200);
    expect(await run(t0 + 60 * MINUTE)).toMatchObject({ charged: 1 });
    expect(await balance()).toBe('23.00000000');
  });

  it('stops at the daily limit and says so once', async () => {
    await db().payment.deleteMany({ where: { organizationId: CUSTOMER, origin: 'auto_recharge' } });
    // The amount never lifts the balance above the threshold, so every run wants to recharge.
    expect((await save({ thresholdUsd: '90', amountUsd: '1', maxPerDay: 2 })).status).toBe(200);
    const before = Number(await balance());
    const t0 = Date.now();
    expect(await run(t0)).toMatchObject({ charged: 1 });
    expect(await run(t0 + MINUTE)).toMatchObject({ charged: 1 });
    for (const later of [2, 3, 60, 600])
      expect(await run(t0 + later * MINUTE)).toMatchObject({ capped: 1 });
    expect(await autoPayments()).toHaveLength(2);
    expect(Number(await balance())).toBe(before + 2);
    expect(mails('Auto-recharge reached its daily limit')).toHaveLength(1);
    expect((await state()).attemptsToday).toBe(2);
  });

  describe('a charge with no known outcome', () => {
    const CLEAN = { totalUsd: '0.00000000', unbalancedTransactions: 0, driftedWallets: 0 };
    const hook = (path: string, body: Record<string, unknown>) =>
      fetch(`${mockUrl}/__payments/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    /** What the mock gateway was asked to take from the card for one of our payments. */
    const charges = async (paymentId: string) => {
      const all = (await (await fetch(`${mockUrl}/__payments`)).json()) as {
        stripeIntents: Record<string, { amount: number; status: string; paymentId: string }>;
      };
      return Object.entries(all.stripeIntents)
        .filter(([, intent]) => intent.paymentId === paymentId)
        .map(([id, intent]) => ({ id, ...intent }));
    };
    /** Reconciliation as it runs three minutes later (it leaves younger payments alone). */
    const reconcile = (now: number) =>
      app.get(PaymentsService).reconcileOnce({ force: true, now: now + 3 * MINUTE });
    const fresh = async () => {
      await db().payment.deleteMany({
        where: { organizationId: CUSTOMER, origin: 'auto_recharge' },
      });
      // The balance stays under the threshold, so every run wants to recharge.
      expect((await save({ thresholdUsd: '90', amountUsd: '5', maxPerDay: 10 })).status).toBe(200);
      return Number(await balance());
    };
    const only = async () => {
      const rows = await autoPayments();
      expect(rows).toHaveLength(1);
      return rows[0] as (typeof rows)[number];
    };

    it('the card is charged but the answer is lost: the payment stays pending, is credited once by reconcile and never charged again', async () => {
      const before = await fresh();
      const failures = mails('Auto-recharge failed').length;
      await hook('stripe/intents/next', { lostAnswer: 1 });
      const t0 = Date.now();
      expect(await run(t0)).toMatchObject({ pending: 1 });
      const payment = await only();
      expect(payment).toMatchObject({ status: 'PENDING', providerRef: null, transactionId: null });
      // The money has left the card; nothing is credited yet, and nobody is told it failed.
      expect(await charges(payment.id)).toMatchObject([{ amount: 500, status: 'succeeded' }]);
      expect(Number(await balance())).toBe(before);
      expect((await state()).consecutiveFailures).toBe(0);
      expect(mails('Auto-recharge failed')).toHaveLength(failures);

      // While it is unresolved no second charge is attempted.
      for (const later of [1, 2])
        expect(await run(t0 + later * MINUTE)).toMatchObject({ pending: 1 });
      expect(await autoPayments()).toHaveLength(1);

      // Reconcile repeats the request with the same idempotency key and learns it was paid.
      await reconcile(t0);
      const settled = await only();
      expect(settled.status).toBe('SUCCEEDED');
      expect(settled.providerRef).toMatch(/^pi_/);
      expect(settled.transactionId).not.toBeNull();
      expect(Number(await balance())).toBe(before + 5);
      // Again and again: one charge at the gateway, one credit in the ledger.
      await reconcile(t0 + MINUTE);
      expect(await charges(payment.id)).toHaveLength(1);
      expect(Number(await balance())).toBe(before + 5);
      expect(
        await db().walletTransaction.count({ where: { idempotencyKey: `payment:${payment.id}` } }),
      ).toBe(1);
      expect(await checkLedger(db())).toMatchObject(CLEAN);
    });

    it('the gateway is unreachable: the charge is not called failed, and reconcile carries it out once when the gateway is back', async () => {
      const before = await fresh();
      await hook('outage', { provider: 'stripe', down: true });
      const t0 = Date.now();
      expect(await run(t0)).toMatchObject({ pending: 1 });
      const payment = await only();
      expect(payment).toMatchObject({ status: 'PENDING', providerRef: null });
      expect(payment.failureReason).toContain('unreachable');
      // Still down: reconcile cannot find out either, and nothing changes.
      await reconcile(t0);
      expect((await only()).status).toBe('PENDING');
      expect(await run(t0 + 4 * MINUTE)).toMatchObject({ pending: 1 });
      expect(await autoPayments()).toHaveLength(1);

      await hook('outage', { provider: 'stripe', down: false });
      await reconcile(t0 + 5 * MINUTE);
      expect(await only()).toMatchObject({ status: 'SUCCEEDED', failureReason: null });
      expect(await charges(payment.id)).toHaveLength(1);
      expect(Number(await balance())).toBe(before + 5);
      expect(await checkLedger(db())).toMatchObject(CLEAN);
    });

    it('an error of ours after the charge leaves the payment pending, unannounced, and credited once by reconcile', async () => {
      const before = await fresh();
      const failures = mails('Auto-recharge failed').length;
      // The card is charged, then our own bookkeeping fails before the answer is recorded.
      const settle = vi
        .spyOn(app.get(PaymentsService), 'settle')
        .mockRejectedValueOnce(new Error('database connection lost'));
      const t0 = Date.now();
      try {
        expect(await run(t0)).toMatchObject({ pending: 1 });
      } finally {
        settle.mockRestore();
      }
      const payment = await only();
      expect(payment.status).toBe('PENDING');
      expect(await charges(payment.id)).toMatchObject([{ amount: 500, status: 'succeeded' }]);
      expect((await state()).consecutiveFailures).toBe(0);
      expect(mails('Auto-recharge failed')).toHaveLength(failures);
      expect(await run(t0 + MINUTE)).toMatchObject({ pending: 1 });

      await reconcile(t0);
      expect((await only()).status).toBe('SUCCEEDED');
      expect(await charges(payment.id)).toHaveLength(1);
      expect(Number(await balance())).toBe(before + 5);
      expect(await checkLedger(db())).toMatchObject(CLEAN);
    });

    it('an intent the bank is still processing stays pending and is settled by its final state', async () => {
      const before = await fresh();
      await hook('stripe/intents/next', { processing: 1 });
      const t0 = Date.now();
      expect(await run(t0)).toMatchObject({ pending: 1 });
      const payment = await only();
      expect(payment.status).toBe('PENDING');
      expect(payment.providerRef).toMatch(/^pi_/);
      expect(Number(await balance())).toBe(before);
      // Not decided yet: reconcile leaves it pending and auto-recharge attempts nothing new.
      await reconcile(t0);
      expect((await only()).status).toBe('PENDING');
      expect(await run(t0 + 4 * MINUTE)).toMatchObject({ pending: 1 });

      // The bank takes the money: credited once.
      await hook(`stripe/intents/${String(payment.providerRef)}/settle`, { status: 'succeeded' });
      await reconcile(t0 + 5 * MINUTE);
      expect((await only()).status).toBe('SUCCEEDED');
      expect(Number(await balance())).toBe(before + 5);

      // And one the bank finally declines: failed, nothing credited.
      await db().payment.deleteMany({
        where: { organizationId: CUSTOMER, origin: 'auto_recharge' },
      });
      await hook('stripe/intents/next', { processing: 1 });
      const t1 = Date.now();
      expect(await run(t1)).toMatchObject({ pending: 1 });
      const second = await only();
      await hook(`stripe/intents/${String(second.providerRef)}/settle`, {
        status: 'requires_payment_method',
      });
      await reconcile(t1);
      expect(await only()).toMatchObject({ status: 'FAILED', transactionId: null });
      expect(Number(await balance())).toBe(before + 5);
      expect(await checkLedger(db())).toMatchObject(CLEAN);
    });

    it('a charge whose answer was lost is found by its payment id once the request can no longer be repeated', async () => {
      // The card was removed after the charge: the request cannot be sent again as it was.
      let before = await fresh();
      await hook('stripe/intents/next', { lostAnswer: 1 });
      let t0 = Date.now();
      expect(await run(t0)).toMatchObject({ pending: 1 });
      let payment = await only();
      const card = await db().storedPaymentMethod.findFirstOrThrow({
        where: { organizationId: CUSTOMER },
      });
      await db().storedPaymentMethod.delete({ where: { id: card.id } });
      try {
        await reconcile(t0);
      } finally {
        await db().storedPaymentMethod.create({ data: card });
      }
      let settled = await only();
      expect(settled.status).toBe('SUCCEEDED');
      expect(settled.providerRef).toBe((await charges(payment.id))[0]?.id);
      expect(await charges(payment.id)).toHaveLength(1);
      expect(Number(await balance())).toBe(before + 5);

      // The gateway stays down past the idempotency window: repeating the request now would be a
      // second charge, so the first one is looked up instead.
      before = await fresh();
      await hook('stripe/intents/next', { lostAnswer: 1 });
      t0 = Date.now();
      expect(await run(t0)).toMatchObject({ pending: 1 });
      payment = await only();
      await hook('outage', { provider: 'stripe', down: true });
      try {
        await reconcile(t0 + 60 * MINUTE);
        expect((await only()).status).toBe('PENDING');
      } finally {
        await hook('outage', { provider: 'stripe', down: false });
      }
      await reconcile(t0 + STORED_CHARGE_RETRY_MS);
      settled = await only();
      expect(settled.status).toBe('SUCCEEDED');
      expect(await charges(payment.id)).toHaveLength(1);
      expect(Number(await balance())).toBe(before + 5);
      await reconcile(t0 + STORED_CHARGE_RETRY_MS + MINUTE);
      expect(
        await db().walletTransaction.count({ where: { idempotencyKey: `payment:${payment.id}` } }),
      ).toBe(1);
      expect(await checkLedger(db())).toMatchObject(CLEAN);
    });

    describe('does not block auto-recharge for ever', () => {
      const HOUR = 60 * MINUTE;
      /** An attempt that never reached the gateway: pending, without a gateway reference. */
      const unanswered = async () => {
        const before = await fresh();
        await hook('outage', { provider: 'stripe', down: true });
        const t0 = Date.now();
        expect(await run(t0)).toMatchObject({ pending: 1 });
        return { before, t0, payment: await only() };
      };

      it('a charge the gateway never received expires once its lookup says so, and only then', async () => {
        const { before, t0, payment } = await unanswered();
        try {
          // Hour after hour the gateway stays down: still pending, still nothing new attempted.
          await reconcile(t0 + 22 * HOUR);
          expect((await only()).status).toBe('PENDING');
          expect(await run(t0 + 22 * HOUR)).toMatchObject({ pending: 1 });
          // Past the idempotency window, with no answer to the lookup either: the card may have
          // been charged, so the payment does not expire.
          await reconcile(t0 + STORED_CHARGE_RETRY_MS);
          expect((await only()).status).toBe('PENDING');
        } finally {
          await hook('outage', { provider: 'stripe', down: false });
        }

        // The gateway is back and has no charge for the payment: it expires, without being sent
        // again (that would be a new charge under a forgotten key).
        await reconcile(t0 + STORED_CHARGE_RETRY_MS + MINUTE);
        expect(await only()).toMatchObject({
          status: 'EXPIRED',
          transactionId: null,
          failureReason: 'the charge never reached the provider',
        });
        expect(await charges(payment.id)).toHaveLength(0);
        expect(Number(await balance())).toBe(before);

        // Auto-recharge is free again: the next run charges the card with a new payment.
        expect(await run(t0 + STORED_CHARGE_RETRY_MS + 5 * MINUTE)).toMatchObject({ charged: 1 });
        expect(Number(await balance())).toBe(before + 5);
        expect(await checkLedger(db())).toMatchObject(CLEAN);
      });

      it('a charge that cannot be repeated because the card was removed expires after an hour if the gateway never got it', async () => {
        const { before, t0, payment } = await unanswered();
        await hook('outage', { provider: 'stripe', down: false });
        const card = await db().storedPaymentMethod.findFirstOrThrow({
          where: { organizationId: CUSTOMER },
        });
        await db().storedPaymentMethod.delete({ where: { id: card.id } });
        try {
          // Too young for the gateway's search to be trusted.
          await reconcile(t0);
          expect((await only()).status).toBe('PENDING');
          await reconcile(t0 + UNANSWERED_EXPIRE_MS);
          expect(await only()).toMatchObject({
            status: 'EXPIRED',
            failureReason: 'the charge never reached the provider',
          });
          expect(await charges(payment.id)).toHaveLength(0);
          expect(Number(await balance())).toBe(before);
        } finally {
          await db().storedPaymentMethod.create({ data: card });
        }
        expect(await checkLedger(db())).toMatchObject(CLEAN);
      });

      it('a checkout that never started at the gateway expires after an hour', async () => {
        await fresh();
        // The process stopped between creating the row and the gateway's answer.
        const stuck = await db().payment.create({
          data: {
            id: `pay_stuck_${String(Date.now())}`,
            organizationId: CUSTOMER,
            provider: 'zarinpal',
            amountUsd: '5',
            currency: 'IRR',
            amountMinor: 5_000_000n,
            exchangeRate: '1000000',
            origin: 'auto_recharge_link',
          },
        });
        const t0 = Date.now();
        try {
          expect(await run(t0)).toMatchObject({ pending: 1 });
          await reconcile(t0 + 30 * MINUTE);
          expect(await run(t0 + 35 * MINUTE)).toMatchObject({ pending: 1 });

          await reconcile(t0 + UNANSWERED_EXPIRE_MS);
          expect(await db().payment.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({
            status: 'EXPIRED',
            failureReason: 'the checkout was never started at the provider',
          });
          expect(await run(t0 + UNANSWERED_EXPIRE_MS + 5 * MINUTE)).toMatchObject({ charged: 1 });
        } finally {
          await db().payment.delete({ where: { id: stuck.id } });
        }
        expect(await checkLedger(db())).toMatchObject(CLEAN);
      });
    });
  });

  it('a gateway without stored payment gets a prepared payment link by email, once', async () => {
    await db().payment.deleteMany({ where: { organizationId: CUSTOMER, origin: 'auto_recharge' } });
    expect((await save({ thresholdUsd: '90', amountUsd: '7', provider: 'zarinpal' })).status).toBe(
      200,
    );
    expect((await state()).mode).toBe('payment_link');
    const before = Number(await balance());
    const t0 = Date.now();
    expect(await run(t0)).toMatchObject({ link_sent: 1 });
    const { pendingPayment } = await state();
    expect(pendingPayment?.checkoutUrl).toContain('/zarinpal/pg/StartPay/');
    const mail = mails('Your DiRouter balance is low: payment link');
    expect(mail).toHaveLength(1);
    expect(decodeBody(mail[0]?.raw ?? '')).toContain(pendingPayment?.checkoutUrl ?? 'missing');

    // While the link can still be paid no second link is prepared or mailed.
    for (const later of [1, 2, 10])
      expect(await run(t0 + later * MINUTE)).toMatchObject({ pending: 1 });
    expect(mails('Your DiRouter balance is low: payment link')).toHaveLength(1);

    // The customer pays the link: credited once through the normal callback.
    const page = await fetch(pendingPayment?.checkoutUrl ?? '', { redirect: 'manual' });
    const landing = await fetch(page.headers.get('location') ?? '', { redirect: 'manual' });
    expect(new URL(landing.headers.get('location') ?? '').origin).toBe(
      'https://portal.example.test',
    );
    expect(Number(await balance())).toBe(before + 7);
    expect((await state()).pendingPayment).toBeNull();
    expect(await checkLedger(db())).toMatchObject({
      totalUsd: '0.00000000',
      unbalancedTransactions: 0,
      driftedWallets: 0,
    });
  });

  it('a provider outage fails the attempt cleanly and is reported', async () => {
    await db().payment.deleteMany({
      where: { organizationId: CUSTOMER, origin: { startsWith: 'auto_recharge' } },
    });
    expect((await save({ thresholdUsd: '90', amountUsd: '7', provider: 'zarinpal' })).status).toBe(
      200,
    );
    const sent = mails('Auto-recharge failed').length;
    await mock.close();
    expect(await run()).toMatchObject({ failed: 1 });
    expect((await state()).consecutiveFailures).toBe(1);
    expect(mails('Auto-recharge failed')).toHaveLength(sent + 1);
  });

  it('the low-balance threshold becomes an alert rule with an email channel, and can be switched off', async () => {
    expect((await save({ lowBalanceAlertUsd: '4.5' })).status).toBe(200);
    expect((await state()).lowBalanceAlertUsd).toBe('4.50000000');
    const rule = await db().alertRule.findFirstOrThrow({
      where: { organizationId: CUSTOMER, type: 'wallet_balance_low' },
      include: { channel: true },
    });
    expect(rule).toMatchObject({ enabled: true, silenceMinutes: 1_440 });
    expect(rule.threshold?.toFixed(2)).toBe('4.50');
    expect(rule.channel).toMatchObject({ type: 'email', config: { to: OWNER_EMAIL } });

    // A new threshold updates the same rule; omitting it leaves the rule alone.
    expect((await save({ lowBalanceAlertUsd: '6' })).status).toBe(200);
    expect((await save({})).status).toBe(200);
    expect(
      await db().alertRule.count({
        where: { organizationId: CUSTOMER, type: 'wallet_balance_low' },
      }),
    ).toBe(1);
    expect((await state()).lowBalanceAlertUsd).toBe('6.00000000');

    expect((await save({ lowBalanceAlertUsd: null })).status).toBe(200);
    expect((await state()).lowBalanceAlertUsd).toBeNull();
    // The rule type is an ordinary alert rule: the alerts API accepts it too.
    const viaApi = await call('POST', `orgs/${CUSTOMER}/alerts/rules`, customer, {
      name: 'Second low balance rule',
      type: 'wallet_balance_low',
      threshold: 2,
    });
    expect(viaApi.status).toBe(201);
  });

  it('a removed card turns auto-recharge into payment links', async () => {
    expect(
      (await call('DELETE', `orgs/${CUSTOMER}/wallet/stored-methods/stripe`, customer)).status,
    ).toBe(200);
    expect((await save({ provider: 'stripe' })).status).toBe(200);
    expect(await state()).toMatchObject({ mode: 'payment_link', storedMethods: [] });
  });
});
