/**
 * Credit grants and packages over HTTP against real Postgres and Valkey (card 35.2).
 */
import { walletKey } from '@dirouter/contracts/wallet';
import { chargeUsage, SYSTEM_WALLETS } from '@dirouter/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ValkeyService } from '../infra/valkey.service.js';
import { type BillingTestApp, startBillingApp } from './billing-test-app.js';
import { percentOf } from './credits.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const DAY = 86_400_000;
const BUYER = 'org_credit_buyer';
const GIFTED = 'org_credit_gifted';

describe('package bonus', () => {
  it('is the percentage of the price, rounded down to the ledger precision', () => {
    expect(percentOf('10', '20')).toBe('2.00000000');
    expect(percentOf('9.99', '12.5')).toBe('1.24875000');
    expect(percentOf('0.00000003', '50')).toBe('0.00000001');
    expect(percentOf('25', '0')).toBe('0.00000000');
  });
});

describe.skipIf(!DATABASE_URL || !VALKEY_URL)(
  'credit grants and packages over HTTP',
  { timeout: 60_000 },
  () => {
    let t: BillingTestApp;
    let buyer = '';
    let gifted = '';
    const MODEL_A = 'mdl_credit_a';
    const MODEL_B = 'mdl_credit_b';

    const ledgerCheck = async () =>
      (await t.json<{ ok: boolean }>('GET', `orgs/${t.platform}/billing/ledger/check`, t.operator))
        .body;
    const grantsOf = async (org: string, token: string, all = false) =>
      (
        await t.json<
          {
            id: string;
            source: string;
            amountUsd: string;
            remainingUsd: string;
            allowedModels: string[];
            expiresAt: string | null;
            expired: boolean;
          }[]
        >('GET', `orgs/${org}/wallet/grants${all ? '?all=true' : ''}`, token)
      ).body;

    beforeAll(async () => {
      t = await startBillingApp({
        databaseUrl: DATABASE_URL ?? '',
        valkeyUrl: VALKEY_URL ?? '',
        operatorEmail: 'credits-op@example.com',
      });
      buyer = await t.customer(BUYER);
      gifted = await t.customer(GIFTED);
      await t.db.provider.create({
        data: {
          id: 'prv_credit',
          organizationId: t.platform,
          slug: 'credit-provider',
          name: 'P',
          type: 'OPENAI_COMPATIBLE',
          baseUrl: 'http://127.0.0.1:1/v1',
        },
      });
      for (const [id, slug] of [
        [MODEL_A, 'credit-a'],
        [MODEL_B, 'credit-b'],
      ] as const)
        await t.db.model.create({
          data: {
            id,
            organizationId: t.platform,
            providerId: 'prv_credit',
            slug,
            upstreamModel: slug,
            inputPrice: 1,
            outputPrice: 1,
          },
        });
      const put = await t.call('PUT', `orgs/${t.platform}/billing/settings`, t.operator, {
        topup: { minUsd: '1', maxUsd: '100' },
        providers: ['stripe'],
      });
      expect(put.status).toBe(200);
    });

    afterAll(async () => {
      await t.close();
    });

    let packageId = '';

    it('the operator defines a package; customers see only packages on sale', async () => {
      const bad = await t.call('POST', `orgs/${t.platform}/billing/packages`, t.operator, {
        name: 'Typo',
        priceUsd: '10',
        validityDays: 30,
        allowedModels: ['mdl_does_not_exist'],
      });
      expect(bad.status).toBe(422);
      const created = await t.json<{ id: string; creditUsd: string; bonusUsd: string }>(
        'POST',
        `orgs/${t.platform}/billing/packages`,
        t.operator,
        {
          name: 'Starter',
          priceUsd: '10',
          bonusPercent: '20',
          validityDays: 30,
          allowedModels: [MODEL_A],
        },
      );
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ bonusUsd: '2.00000000', creditUsd: '12.00000000' });
      packageId = created.body.id;
      const hidden = await t.json<{ id: string }>(
        'POST',
        `orgs/${t.platform}/billing/packages`,
        t.operator,
        { name: 'Retired', priceUsd: '5', validityDays: 7, active: false },
      );
      expect(hidden.status).toBe(201);
      // Operator routes do not exist for customers.
      expect((await t.call('GET', `orgs/${BUYER}/billing/packages`, buyer)).status).toBe(404);
      const onSale = await t.json<{ id: string }[]>('GET', `orgs/${BUYER}/wallet/packages`, buyer);
      expect(onSale.body.map((p) => p.id)).toEqual([packageId]);
      const retired = await t.call('POST', `orgs/${BUYER}/wallet/payments`, buyer, {
        provider: 'stripe',
        packageId: hidden.body.id,
      });
      expect(retired.status).toBe(404);
      const both = await t.call('POST', `orgs/${BUYER}/wallet/payments`, buyer, {
        provider: 'stripe',
        packageId,
        amountUsd: '10',
      });
      expect(both.status).toBe(422);
    });

    it('buying a package credits price plus bonus as one grant with its expiry and models', async () => {
      const before = Date.now();
      const paid = await t.pay(BUYER, buyer, { provider: 'stripe', packageId });
      expect(paid.status).toBe('succeeded');
      expect(await t.balance(BUYER)).toBe('12.00000000');
      const payment = await t.db.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
      expect(payment).toMatchObject({ status: 'SUCCEEDED', packageId, amountMinor: 1000n });

      // The customer paid 10: that comes from funding; the 2 bonus comes from promo.
      const entries = await t.db.walletEntry.findMany({
        where: { transactionId: payment.transactionId ?? '' },
      });
      expect(Object.fromEntries(entries.map((e) => [e.walletId, e.amountUsd.toFixed(8)]))).toEqual({
        [(await t.db.wallet.findUniqueOrThrow({ where: { organizationId: BUYER } })).id]:
          '12.00000000',
        [SYSTEM_WALLETS.funding]: '-10.00000000',
        [SYSTEM_WALLETS.promo]: '-2.00000000',
      });

      const [grant] = await grantsOf(BUYER, buyer);
      expect(grant).toMatchObject({
        source: 'package',
        amountUsd: '12.00000000',
        remainingUsd: '12.00000000',
        allowedModels: [MODEL_A],
        expired: false,
      });
      const expiresAt = new Date(grant?.expiresAt ?? 0).getTime();
      expect(expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 30 * DAY);
      const summary = await t.json<{ wallet: { balanceUsd: string; grantedUsd: string } }>(
        'GET',
        `orgs/${BUYER}/wallet`,
        buyer,
      );
      expect(summary.body.wallet).toMatchObject({
        balanceUsd: '12.00000000',
        grantedUsd: '12.00000000',
      });
      // The gateway's copy of the wallet knows the condition.
      const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: BUYER } });
      const mirrored = await t.app.get(ValkeyService).client.hget(walletKey(wallet.id), 'grants');
      expect(JSON.parse(mirrored ?? '[]')).toEqual([[1_200_000_000, expiresAt, [MODEL_A]]]);

      // A repeated webhook or callback does not grant twice.
      await t.call('GET', `payments/stripe/return?payment=${paid.paymentId}`);
      expect(await t.balance(BUYER)).toBe('12.00000000');
      expect(await grantsOf(BUYER, buyer)).toHaveLength(1);
    });

    it('the package pays only for its models; an operator debit cannot take it', async () => {
      const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: BUYER } });
      const other = await chargeUsage(t.db, {
        requestId: 'req_credit_other',
        walletId: wallet.id,
        amountUsd: '1',
        modelId: MODEL_B,
      });
      expect(other).toMatchObject({ collectedUsd: '0.00000000', writtenOffUsd: '1.00000000' });
      const listed = await chargeUsage(t.db, {
        requestId: 'req_credit_listed',
        walletId: wallet.id,
        amountUsd: '1',
        modelId: MODEL_A,
      });
      expect(listed).toMatchObject({ collectedUsd: '1.00000000', fromGrantsUsd: '1.00000000' });
      expect((await grantsOf(BUYER, buyer))[0]?.remainingUsd).toBe('11.00000000');

      const debit = await t.call(
        'POST',
        `orgs/${t.platform}/billing/wallets/${BUYER}/adjustments`,
        t.operator,
        { amountUsd: '-1', reason: 'manual debit', idempotencyKey: 'credit-debit-1' },
      );
      expect(debit.status).toBe(402);
      expect(await t.balance(BUYER)).toBe('11.00000000');
    });

    it('the operator gives gift credit with an expiry date, once per idempotency key', async () => {
      const body = {
        amountUsd: '4',
        reason: 'conference gift',
        idempotencyKey: 'gift-credit-0001',
        validDays: 10,
      };
      const url = `orgs/${t.platform}/billing/wallets/${GIFTED}/grants`;
      const first = await t.json<{ created: boolean; grantId: string }>(
        'POST',
        url,
        t.operator,
        body,
      );
      expect(first.status).toBe(201);
      expect(first.body.created).toBe(true);
      const second = await t.json<{ created: boolean; grantId: string }>(
        'POST',
        url,
        t.operator,
        body,
      );
      expect(second.body).toMatchObject({ created: false, grantId: first.body.grantId });
      expect(await t.balance(GIFTED)).toBe('4.00000000');
      expect(
        (await t.call('POST', `orgs/${GIFTED}/billing/wallets/${GIFTED}/grants`, gifted, body))
          .status,
      ).toBe(404);
      const past = await t.call('POST', url, t.operator, {
        ...body,
        idempotencyKey: 'gift-credit-0002',
        validDays: undefined,
        expiresAt: new Date(Date.now() - DAY).toISOString(),
      });
      expect(past.status).toBe(422);
      const [grant] = await grantsOf(GIFTED, gifted);
      expect(grant).toMatchObject({ source: 'manual', remainingUsd: '4.00000000' });
    });

    it('a gift code batch with a validity gives credit that expires', async () => {
      const batch = await t.json<{ codes: string[]; creditValidDays: number }>(
        'POST',
        `orgs/${t.platform}/billing/gift-batches`,
        t.operator,
        { name: 'spring', kind: 'gift', amountUsd: '3', count: 1, creditValidDays: 14 },
      );
      expect(batch.status).toBe(201);
      expect(batch.body.creditValidDays).toBe(14);
      const before = Date.now();
      const redeemed = await t.call('POST', `orgs/${GIFTED}/wallet/redeem`, gifted, {
        code: batch.body.codes[0],
      });
      expect(redeemed.status).toBe(200);
      expect(await t.balance(GIFTED)).toBe('7.00000000');
      const grants = await grantsOf(GIFTED, gifted);
      const gift = grants.find((g) => g.source === 'gift');
      expect(gift).toMatchObject({ amountUsd: '3.00000000', allowedModels: [] });
      const expiresAt = new Date(gift?.expiresAt ?? 0).getTime();
      expect(expiresAt).toBeGreaterThanOrEqual(before + 14 * DAY);
      // Soonest expiry first: the 10-day gift before the 14-day code.
      expect(grants.map((g) => g.source)).toEqual(['manual', 'gift']);
    });

    it('expired credit leaves the wallet in a balanced posting and the audit stays clean', async () => {
      expect(await ledgerCheck()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      // Fifteen days later both of the gifted organization's grants are past their date.
      await t.db.$executeRaw`
      UPDATE "credit_grants" g SET "expires_at" = g."expires_at" - interval '15 days'
        FROM "wallets" w WHERE w."id" = g."wallet_id" AND w."organization_id" = ${GIFTED}`;
      expect((await grantsOf(GIFTED, gifted)).every((g) => g.expired)).toBe(true);
      expect((await t.call('POST', `orgs/${GIFTED}/billing/grants/expire`, gifted)).status).toBe(
        404,
      );
      const run = await t.json<{ expired: number; expiredUsd: string }>(
        'POST',
        `orgs/${t.platform}/billing/grants/expire`,
        t.operator,
      );
      expect(run.body).toEqual({ expired: 2, expiredUsd: '7.00000000' });
      expect(await t.balance(GIFTED)).toBe('0.00000000');
      expect(await grantsOf(GIFTED, gifted)).toEqual([]);
      expect(await grantsOf(GIFTED, gifted, true)).toHaveLength(2);
      const statement = await t.json<{ kind: string; amountUsd: string }[]>(
        'GET',
        `orgs/${GIFTED}/wallet/statement`,
        gifted,
      );
      expect(
        statement.body
          .filter((e) => e.kind === 'expiry')
          .map((e) => e.amountUsd)
          .sort(),
      ).toEqual(['-3.00000000', '-4.00000000']);
      // The buyer's package is still valid and untouched.
      expect(await t.balance(BUYER)).toBe('11.00000000');
      expect(await ledgerCheck()).toMatchObject({
        ok: true,
        totalUsd: '0.00000000',
        unbalancedTransactions: 0,
        driftedWallets: 0,
      });
      const again = await t.json<{ expired: number }>(
        'POST',
        `orgs/${t.platform}/billing/grants/expire`,
        t.operator,
      );
      expect(again.body.expired).toBe(0);
    });
  },
);
