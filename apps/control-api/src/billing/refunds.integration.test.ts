/**
 * Refunds, credit notes and plan-change proration over HTTP against real Postgres and Valkey,
 * with the fake Stripe and Zarinpal of the mock provider (card 35.7).
 */
import {
  changeSubscriptionPlan,
  chargeUsage,
  grantCreditInTransaction,
  isRetryableTransactionError,
  SYSTEM_WALLETS,
  toUnits,
} from '@dirouter/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { type BillingTestApp, startBillingApp } from './billing-test-app.js';
import { refundMinor } from './refunds.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const DAY = 86_400_000;

interface RefundView {
  id: string;
  status: string;
  amountUsd: string;
  amountMinor: string;
  method: string;
  automatic: boolean;
  providerRef: string | null;
  failureReason: string | null;
  transactionId: string | null;
  creditNoteNumber: string | null;
}
interface Quote {
  paidUsd: string;
  refundedUsd: string;
  refundableUsd: string;
  method: string;
  automatic: boolean;
  requestable: boolean;
  fullOnly: boolean;
  blocked?: string;
}

describe('refund amount in the payment currency', () => {
  const paid = { paidUsd: '10', paidMinor: 10_000_005n };
  it('is the same share of what was paid, rounded down', () => {
    expect(
      refundMinor({ ...paid, refundUsd: '3.33333333', refundedUsd: '0', refundedMinor: 0n }),
    ).toBe(3_333_334n);
    expect(
      refundMinor({ ...paid, refundUsd: '0.00000001', refundedUsd: '0', refundedMinor: 0n }),
    ).toBe(0n);
  });
  it('returns exactly the rest with the last refund, so parts add up to the payment', () => {
    const first = refundMinor({ ...paid, refundUsd: '3.3', refundedUsd: '0', refundedMinor: 0n });
    const second = refundMinor({
      ...paid,
      refundUsd: '3.3',
      refundedUsd: '3.3',
      refundedMinor: first,
    });
    const last = refundMinor({
      ...paid,
      refundUsd: '3.4',
      refundedUsd: '6.6',
      refundedMinor: first + second,
    });
    expect(first + second + last).toBe(paid.paidMinor);
  });
});

describe.skipIf(!DATABASE_URL || !VALKEY_URL)(
  'refunds and proration over HTTP',
  { timeout: 60_000 },
  () => {
    let t: BillingTestApp;
    let n = 0;

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the answer's shape
    const admin = <T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) =>
      t.json<T>(method, `orgs/${t.platform}/billing/${path}`, t.operator, body);
    const settings = (refunds: { requestWindowDays?: number; autoWindowDays?: number }) =>
      admin('PUT', 'settings', {
        exchangeRates: { IRR: '1000000' },
        topup: { minUsd: '1', maxUsd: '1000' },
        providers: ['zarinpal', 'stripe'],
        refunds,
      });
    /** A fresh customer that has paid `amountUsd` through `provider`. */
    const paidCustomer = async (amountUsd: string, provider: 'stripe' | 'zarinpal' = 'stripe') => {
      const org = `org_refund_${String(++n)}`;
      const token = await t.customer(org);
      const paid = await t.pay(org, token, { provider, amountUsd });
      expect(paid.status).toBe('succeeded');
      const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: org } });
      return { org, token, paymentId: paid.paymentId, walletId: wallet.id };
    };
    /** A fresh customer that bought a package of 10 with a 20% bonus (a grant of 12). */
    const pkgBuyer = async (name: string) => {
      const pkg = await admin<{ id: string }>('POST', 'packages', {
        name,
        priceUsd: '10',
        bonusPercent: '20',
        validityDays: 30,
      });
      const org = `org_refund_${String(++n)}`;
      const token = await t.customer(org);
      const paid = await t.pay(org, token, { provider: 'stripe', packageId: pkg.body.id });
      const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: org } });
      const grant = await t.db.creditGrant.findFirstOrThrow({
        where: { sourceRef: paid.paymentId },
      });
      return { org, paymentId: paid.paymentId, walletId: wallet.id, grantId: grant.id };
    };
    const quote = async (org: string, token: string, paymentId: string) =>
      (await t.json<Quote>('GET', `orgs/${org}/wallet/payments/${paymentId}/refund-quote`, token))
        .body;
    const refundByOperator = (body: Record<string, unknown>) =>
      admin<RefundView & { detail?: string }>('POST', 'refunds', body);
    const spend = (walletId: string, amountUsd: string) =>
      chargeUsage(t.db, { requestId: `req_refund_${String(++n)}`, walletId, amountUsd });
    const stripeRefunded = async () =>
      Object.values(
        (
          (await (await fetch(`${t.mockUrl}/__payments`)).json()) as {
            stripeRefunded: Record<string, number>;
          }
        ).stripeRefunded,
      ).reduce((sum, cents) => sum + cents, 0);
    const ledgerOk = async () =>
      (await admin<{ ok: boolean; totalUsd: string }>('GET', 'ledger/check')).body;

    beforeAll(async () => {
      t = await startBillingApp({
        databaseUrl: DATABASE_URL ?? '',
        valkeyUrl: VALKEY_URL ?? '',
        operatorEmail: 'refunds-op@example.com',
      });
      expect((await settings({})).status).toBe(200);
    });

    afterAll(async () => {
      await t.close();
    });

    it('a refund larger than the unspent credit is impossible', async () => {
      const c = await paidCustomer('20');
      await spend(c.walletId, '15');
      expect(await quote(c.org, c.token, c.paymentId)).toMatchObject({
        paidUsd: '20.00000000',
        refundableUsd: '5.00000000',
        method: 'gateway',
      });
      // The customer, the operator and a direct request for the paid amount all get the same answer.
      const asked = await t.json<{ detail: string }>(
        'POST',
        `orgs/${c.org}/wallet/refunds`,
        c.token,
        {
          paymentId: c.paymentId,
          amountUsd: '5.00000001',
        },
      );
      expect(asked.status).toBe(422);
      expect(asked.body.detail).toContain('at most USD 5.00000000');
      expect((await refundByOperator({ paymentId: c.paymentId, amountUsd: '20' })).status).toBe(
        422,
      );
      expect(await t.balance(c.org)).toBe('5.00000000');
      expect(await t.db.refund.count({ where: { paymentId: c.paymentId } })).toBe(0);

      // Everything that is left can go back, and then nothing more.
      const all = await refundByOperator({ paymentId: c.paymentId });
      expect(all.status).toBe(201);
      expect(all.body).toMatchObject({ status: 'succeeded', amountUsd: '5.00000000' });
      expect(await t.balance(c.org)).toBe('0.00000000');
      expect((await quote(c.org, c.token, c.paymentId)).refundableUsd).toBe('0.00000000');
      expect((await refundByOperator({ paymentId: c.paymentId, amountUsd: '0.01' })).status).toBe(
        422,
      );
    });

    it('a partial refund debits the ledger, returns the money at the provider and issues a credit note', async () => {
      const c = await paidCustomer('10');
      const before = await stripeRefunded();
      const refund = await refundByOperator({
        paymentId: c.paymentId,
        amountUsd: '2.5',
        reason: 'customer asked',
      });
      expect(refund.status).toBe(201);
      expect(refund.body).toMatchObject({
        status: 'succeeded',
        amountUsd: '2.50000000',
        amountMinor: '250',
        method: 'gateway',
        automatic: false,
      });
      expect(refund.body.providerRef).toMatch(/^re_/);
      expect(await stripeRefunded()).toBe(before + 250);
      expect(await t.balance(c.org)).toBe('7.50000000');
      const entries = await t.db.walletEntry.findMany({
        where: { transactionId: refund.body.transactionId ?? '' },
        include: { transaction: true },
      });
      expect(Object.fromEntries(entries.map((e) => [e.walletId, e.amountUsd.toFixed(8)]))).toEqual({
        [c.walletId]: '-2.50000000',
        [SYSTEM_WALLETS.funding]: '2.50000000',
      });
      expect(entries[0]?.transaction.kind).toBe('refund');

      const year = String(new Date().getUTCFullYear());
      expect(refund.body.creditNoteNumber).toMatch(new RegExp(`^CN-${year}-\\d{6}$`));
      const notes = await t.json<Record<string, unknown>[]>(
        'GET',
        `orgs/${c.org}/wallet/credit-notes`,
        c.token,
      );
      expect(notes.body).toHaveLength(1);
      expect(notes.body[0]).toMatchObject({
        number: refund.body.creditNoteNumber,
        refundId: refund.body.id,
        paymentId: c.paymentId,
        amountUsd: '2.50000000',
        currency: 'USD',
        amountMinor: '250',
        reason: 'customer asked',
        ledgerTransactionId: refund.body.transactionId,
        buyer: { legalName: c.org },
        seller: { legalName: 'Operator' },
      });
      const listed = await t.json<RefundView[]>('GET', `orgs/${c.org}/wallet/refunds`, c.token);
      expect(listed.body.map((r) => r.id)).toEqual([refund.body.id]);
      expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
    });

    it('concurrent refunds of one payment never return more than was paid', async () => {
      const c = await paidCustomer('10');
      // Extra plain credit, so only the payment's own amount limits the refunds.
      await admin('POST', `wallets/${c.org}/adjustments`, {
        amountUsd: '50',
        reason: 'bank transfer',
        idempotencyKey: `refund-extra-${c.org}`,
      });
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          refundByOperator({ paymentId: c.paymentId, amountUsd: '4' }),
        ),
      );
      const done = results.filter((r) => r.body.status === 'succeeded');
      expect(done.length).toBe(2);
      const rows = await t.db.refund.findMany({ where: { paymentId: c.paymentId } });
      const returned = rows
        .filter((r) => r.status === 'SUCCEEDED')
        .reduce((sum, r) => sum + toUnits(r.amountUsd.toFixed(8)), 0n);
      expect(returned).toBe(toUnits('8'));
      expect(rows.some((r) => r.status === 'PROCESSING' || r.status === 'PENDING')).toBe(false);
      expect(await t.balance(c.org)).toBe('52.00000000');
      expect(await quote(c.org, c.token, c.paymentId)).toMatchObject({
        refundedUsd: '8.00000000',
        refundableUsd: '2.00000000',
      });
      expect(await ledgerOk()).toMatchObject({ ok: true });
    });

    it('credit held by a grant is not unspent credit that can be refunded', async () => {
      const c = await paidCustomer('5');
      await admin('POST', `wallets/${c.org}/adjustments`, {
        amountUsd: '-4',
        reason: 'correction',
        idempotencyKey: `refund-debit-${c.org}`,
      });
      await t.db.$transaction((tx) =>
        grantCreditInTransaction(tx, {
          walletId: c.walletId,
          source: 'manual',
          kind: 'gift',
          idempotencyKey: `refund-grant-${c.org}`,
          expiresAt: new Date(Date.now() + DAY),
          funding: [{ walletId: SYSTEM_WALLETS.promo, amountUsd: '-10' }],
        }),
      );
      expect(await t.balance(c.org)).toBe('11.00000000');
      expect((await quote(c.org, c.token, c.paymentId)).refundableUsd).toBe('1.00000000');
      expect((await refundByOperator({ paymentId: c.paymentId, amountUsd: '2' })).status).toBe(422);
      expect((await refundByOperator({ paymentId: c.paymentId, amountUsd: '1' })).body.status).toBe(
        'succeeded',
      );
      expect(await t.balance(c.org)).toBe('10.00000000');
    });

    it('credit that was given, not paid, never leaves the wallet as money', async () => {
      const gift = (org: string, amountUsd: string) =>
        admin('POST', `wallets/${org}/adjustments`, {
          amountUsd,
          reason: 'goodwill credit',
          idempotencyKey: `refund-gift-${org}`,
        });
      // 10 paid, 30 given without conditions, 25 spent: the paid 10 went first.
      const c = await paidCustomer('10');
      await gift(c.org, '30');
      await spend(c.walletId, '25');
      expect(await t.balance(c.org)).toBe('15.00000000');
      expect(await quote(c.org, c.token, c.paymentId)).toMatchObject({
        paidUsd: '10.00000000',
        refundableUsd: '0.00000000',
        blocked:
          'the paid credit has been spent; the balance that is left was given, not paid, and cannot be refunded',
      });
      expect((await refundByOperator({ paymentId: c.paymentId })).status).toBe(422);
      expect((await refundByOperator({ paymentId: c.paymentId, amountUsd: '5' })).status).toBe(422);
      expect(await t.balance(c.org)).toBe('15.00000000');
      expect(await t.db.refund.count({ where: { paymentId: c.paymentId } })).toBe(0);

      // 10 paid, 30 given, 4 spent: 6 of paid credit is left, however large the balance.
      const d = await paidCustomer('10');
      await gift(d.org, '30');
      await spend(d.walletId, '4');
      expect(await t.balance(d.org)).toBe('36.00000000');
      expect((await quote(d.org, d.token, d.paymentId)).refundableUsd).toBe('6.00000000');
      expect((await refundByOperator({ paymentId: d.paymentId, amountUsd: '6.01' })).status).toBe(
        422,
      );
      // The customer asks for the 6; before the operator decides, 3 more are spent.
      const asked = await t.json<RefundView>('POST', `orgs/${d.org}/wallet/refunds`, d.token, {
        paymentId: d.paymentId,
        amountUsd: '6',
      });
      expect(asked.body).toMatchObject({ status: 'pending', amountUsd: '6.00000000' });
      await spend(d.walletId, '3');
      const late = await admin<{ detail: string }>('POST', `refunds/${asked.body.id}/approve`, {});
      expect(late.status).toBe(422);
      expect(late.body.detail).toContain('only USD 3.00000000 of paid credit');
      expect(await t.balance(d.org)).toBe('33.00000000');
      // What is left of the paid credit goes back, and then nothing more does.
      const rest = await refundByOperator({ paymentId: d.paymentId });
      expect(rest.body).toMatchObject({ status: 'succeeded', amountUsd: '3.00000000' });
      expect(await t.balance(d.org)).toBe('30.00000000');
      expect((await quote(d.org, d.token, d.paymentId)).refundableUsd).toBe('0.00000000');
      expect((await refundByOperator({ paymentId: d.paymentId, amountUsd: '1' })).status).toBe(422);

      // A second payment adds to the paid credit; a refund of the first one may use it, as
      // before, but together they never return more than is paid and unspent.
      const again = await t.pay(d.org, d.token, { provider: 'stripe', amountUsd: '5' });
      expect((await quote(d.org, d.token, d.paymentId)).refundableUsd).toBe('5.00000000');
      expect((await quote(d.org, d.token, again.paymentId)).refundableUsd).toBe('5.00000000');
      expect((await refundByOperator({ paymentId: again.paymentId })).body).toMatchObject({
        status: 'succeeded',
        amountUsd: '5.00000000',
      });
      expect((await quote(d.org, d.token, d.paymentId)).refundableUsd).toBe('0.00000000');
      expect(await t.balance(d.org)).toBe('30.00000000');
      expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
    });

    it('refunding a coupon top-up takes the same share of the discount back', async () => {
      await t.db.$executeRawUnsafe('TRUNCATE coupon_redemptions, coupons CASCADE');
      const created = await admin('POST', 'coupons', {
        code: 'QUARTER',
        kind: 'percent',
        percent: '25',
      });
      expect(created.status).toBe(201);
      /** A fresh customer that topped up 20 with the coupon: 15 paid, 5 from promo as a grant. */
      const couponCustomer = async () => {
        const org = `org_refund_${String(++n)}`;
        const token = await t.customer(org);
        const paid = await t.pay(org, token, {
          provider: 'stripe',
          amountUsd: '20',
          couponCode: 'QUARTER',
        });
        expect(paid.status).toBe('succeeded');
        const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: org } });
        return { org, token, paymentId: paid.paymentId, walletId: wallet.id };
      };
      const discountLeft = async (paymentId: string) =>
        (
          await t.db.creditGrant.findFirstOrThrow({
            where: { source: 'coupon', sourceRef: paymentId },
          })
        ).remainingUsd.toFixed(8);
      const legs = async (transactionId: string | null) =>
        Object.fromEntries(
          (await t.db.walletEntry.findMany({ where: { transactionId: transactionId ?? '' } })).map(
            (e) => [e.walletId, e.amountUsd.toFixed(8)],
          ),
        );
      const promo = async () =>
        (
          await t.db.walletEntry.aggregate({
            where: { walletId: SYSTEM_WALLETS.promo },
            _sum: { amountUsd: true },
          })
        )._sum.amountUsd?.toFixed(8) ?? '0.00000000';

      // Nothing spent: a part of the payment takes the same part of the discount with it.
      const promoBefore = await promo();
      const c = await couponCustomer();
      expect(await t.balance(c.org)).toBe('20.00000000');
      expect((await quote(c.org, c.token, c.paymentId)).refundableUsd).toBe('15.00000000');
      const part = await refundByOperator({ paymentId: c.paymentId, amountUsd: '6' });
      expect(part.body).toMatchObject({ status: 'succeeded', amountUsd: '6.00000000' });
      expect(await legs(part.body.transactionId)).toEqual({
        [c.walletId]: '-8.00000000',
        [SYSTEM_WALLETS.funding]: '6.00000000',
        [SYSTEM_WALLETS.promo]: '2.00000000',
      });
      expect(await t.balance(c.org)).toBe('12.00000000');
      expect(await discountLeft(c.paymentId)).toBe('3.00000000');
      // The rest of the payment: the rest of the discount. Promo has everything back.
      const rest = await refundByOperator({ paymentId: c.paymentId });
      expect(rest.body).toMatchObject({ status: 'succeeded', amountUsd: '9.00000000' });
      expect(await t.balance(c.org)).toBe('0.00000000');
      expect(await discountLeft(c.paymentId)).toBe('0.00000000');
      expect(await promo()).toBe(promoBefore);
      // The use of the coupon stays counted: a refund does not hand it out again.
      expect(
        (await t.db.coupon.findUniqueOrThrow({ where: { code: 'QUARTER' } })).redemptions,
      ).toBe(1);
      const again = await t.call('POST', `orgs/${c.org}/wallet/payments`, c.token, {
        provider: 'stripe',
        amountUsd: '20',
        couponCode: 'QUARTER',
      });
      expect(again.status).toBe(409);

      // 2 of the discount is spent (grants pay first): that share of the payment, 6, stays.
      const d = await couponCustomer();
      await spend(d.walletId, '2');
      expect(await discountLeft(d.paymentId)).toBe('3.00000000');
      expect((await quote(d.org, d.token, d.paymentId)).refundableUsd).toBe('9.00000000');
      const tooMuch = await refundByOperator({ paymentId: d.paymentId, amountUsd: '15' });
      expect(tooMuch.status).toBe(422);
      const most = await refundByOperator({ paymentId: d.paymentId });
      expect(most.body).toMatchObject({ status: 'succeeded', amountUsd: '9.00000000' });
      expect(await legs(most.body.transactionId)).toEqual({
        [d.walletId]: '-12.00000000',
        [SYSTEM_WALLETS.funding]: '9.00000000',
        [SYSTEM_WALLETS.promo]: '3.00000000',
      });
      expect(await t.balance(d.org)).toBe('6.00000000');
      expect(await quote(d.org, d.token, d.paymentId)).toMatchObject({
        refundableUsd: '0.00000000',
        blocked:
          'the discount of the coupon used for this payment has been spent, so the payment cannot be refunded',
      });
      expect((await refundByOperator({ paymentId: d.paymentId, amountUsd: '1' })).status).toBe(422);

      // The discount is spent between a request and its approval: the approval is refused.
      const e = await couponCustomer();
      const asked = await t.json<RefundView>('POST', `orgs/${e.org}/wallet/refunds`, e.token, {
        paymentId: e.paymentId,
      });
      expect(asked.body).toMatchObject({ status: 'pending', amountUsd: '15.00000000' });
      await spend(e.walletId, '5');
      const late = await admin<{ detail: string }>('POST', `refunds/${asked.body.id}/approve`, {});
      expect(late.status).toBe(422);
      expect(late.body.detail).toContain('the discount of the coupon');
      expect(await t.balance(e.org)).toBe('15.00000000');

      // The provider refuses: the money and the discount are both back where they were.
      const f = await couponCustomer();
      await fetch(`${t.mockUrl}/__payments/stripe/refunds/fail?count=1`, { method: 'POST' });
      const refused = await refundByOperator({ paymentId: f.paymentId, amountUsd: '7.5' });
      expect(refused.body).toMatchObject({ status: 'failed' });
      expect(await t.balance(f.org)).toBe('20.00000000');
      expect(await discountLeft(f.paymentId)).toBe('5.00000000');
      expect((await quote(f.org, f.token, f.paymentId)).refundableUsd).toBe('15.00000000');
      expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
    });

    it('a request waits for the operator outside the automatic window and is refunded at once inside it', async () => {
      const c = await paidCustomer('8');
      expect(await quote(c.org, c.token, c.paymentId)).toMatchObject({
        requestable: true,
        automatic: false,
      });
      const asked = await t.json<RefundView>('POST', `orgs/${c.org}/wallet/refunds`, c.token, {
        paymentId: c.paymentId,
        amountUsd: '3',
        reason: 'not needed',
      });
      expect(asked.status).toBe(201);
      expect(asked.body).toMatchObject({ status: 'pending', automatic: false });
      expect(await t.balance(c.org)).toBe('8.00000000');
      // A customer cannot approve; the operator can.
      expect(
        (
          await t.call(
            'POST',
            `orgs/${c.org}/billing/refunds/${asked.body.id}/approve`,
            c.token,
            {},
          )
        ).status,
      ).toBe(404);
      const approved = await admin<RefundView>('POST', `refunds/${asked.body.id}/approve`, {});
      expect(approved.body).toMatchObject({ status: 'succeeded', amountUsd: '3.00000000' });
      expect(await t.balance(c.org)).toBe('5.00000000');
      expect((await admin('POST', `refunds/${asked.body.id}/approve`, {})).status).toBe(409);

      // Only the refunds section is sent: gateways, rates and limits keep their stored values.
      const saved = await admin<{ providers: string[]; refunds: { autoWindowDays: number } }>(
        'PUT',
        'settings',
        { refunds: { autoWindowDays: 7 } },
      );
      expect(saved.body).toMatchObject({
        providers: ['zarinpal', 'stripe'],
        exchangeRates: { IRR: '1000000' },
        refunds: { autoWindowDays: 7, requestWindowDays: 30 },
      });
      expect((await quote(c.org, c.token, c.paymentId)).automatic).toBe(true);
      const auto = await t.json<RefundView>('POST', `orgs/${c.org}/wallet/refunds`, c.token, {
        paymentId: c.paymentId,
        amountUsd: '1',
      });
      expect(auto.body).toMatchObject({ status: 'succeeded', automatic: true });
      expect(auto.body.creditNoteNumber).toMatch(/^CN-/);
      expect(await t.balance(c.org)).toBe('4.00000000');

      // Eight days after the payment the automatic window is over; after forty the customer can
      // no longer ask, though the operator still may.
      await t.db.payment.update({
        where: { id: c.paymentId },
        data: { completedAt: new Date(Date.now() - 8 * DAY) },
      });
      const late = await t.json<RefundView>('POST', `orgs/${c.org}/wallet/refunds`, c.token, {
        paymentId: c.paymentId,
        amountUsd: '1',
      });
      expect(late.body).toMatchObject({ status: 'pending', automatic: false });
      const rejected = await admin<RefundView>('POST', `refunds/${late.body.id}/reject`, {
        reason: 'outside our policy',
      });
      expect(rejected.body).toMatchObject({
        status: 'rejected',
        failureReason: 'outside our policy',
      });
      expect(await t.balance(c.org)).toBe('4.00000000');
      await t.db.payment.update({
        where: { id: c.paymentId },
        data: { completedAt: new Date(Date.now() - 40 * DAY) },
      });
      expect((await quote(c.org, c.token, c.paymentId)).requestable).toBe(false);
      expect(
        (
          await t.call('POST', `orgs/${c.org}/wallet/refunds`, c.token, {
            paymentId: c.paymentId,
            amountUsd: '1',
          })
        ).status,
      ).toBe(422);
      expect((await refundByOperator({ paymentId: c.paymentId, amountUsd: '1' })).body.status).toBe(
        'succeeded',
      );
      await settings({});
    });

    it('when the provider refuses, the credit is back in the wallet and no credit note exists', async () => {
      const c = await paidCustomer('6');
      await fetch(`${t.mockUrl}/__payments/stripe/refunds/fail?count=1`, { method: 'POST' });
      const refund = await refundByOperator({ paymentId: c.paymentId, amountUsd: '6' });
      expect(refund.body).toMatchObject({
        status: 'failed',
        failureReason: 'Refund refused by the mock',
        creditNoteNumber: null,
      });
      expect(await t.balance(c.org)).toBe('6.00000000');
      const row = await t.db.refund.findUniqueOrThrow({ where: { id: refund.body.id } });
      expect(row.reversalTransactionId).not.toBeNull();
      const statement = await t.json<{ kind: string; amountUsd: string }[]>(
        'GET',
        `orgs/${c.org}/wallet/statement`,
        c.token,
      );
      expect(statement.body.filter((e) => e.kind === 'refund').map((e) => e.amountUsd)).toEqual([
        '6.00000000',
        '-6.00000000',
      ]);
      // The failed attempt holds nothing: the whole payment can still be refunded.
      expect((await quote(c.org, c.token, c.paymentId)).refundableUsd).toBe('6.00000000');
      expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
    });

    it('a provider that cannot refund is paid out by the operator, with a reference', async () => {
      const c = await paidCustomer('4', 'zarinpal');
      expect(await quote(c.org, c.token, c.paymentId)).toMatchObject({
        method: 'manual',
        automatic: false,
        refundableUsd: '4.00000000',
      });
      const without = await refundByOperator({ paymentId: c.paymentId, amountUsd: '1' });
      expect(without.status).toBe(422);
      expect(await t.db.refund.count({ where: { paymentId: c.paymentId } })).toBe(0);
      const paidOut = await refundByOperator({
        paymentId: c.paymentId,
        amountUsd: '1',
        payoutReference: 'bank-transfer-7781',
      });
      expect(paidOut.body).toMatchObject({
        status: 'succeeded',
        method: 'manual',
        // A quarter of the 4,000,000 rials that were paid.
        amountMinor: '1000000',
        providerRef: 'bank-transfer-7781',
      });
      expect(await t.balance(c.org)).toBe('3.00000000');

      // A customer's request: the credit leaves the wallet only when the operator has paid out.
      const asked = await t.json<RefundView>('POST', `orgs/${c.org}/wallet/refunds`, c.token, {
        paymentId: c.paymentId,
      });
      expect(asked.body).toMatchObject({ status: 'pending', amountUsd: '3.00000000' });
      expect((await admin('POST', `refunds/${asked.body.id}/approve`, {})).status).toBe(422);
      expect(await t.balance(c.org)).toBe('3.00000000');
      const approved = await admin<RefundView>('POST', `refunds/${asked.body.id}/approve`, {
        payoutReference: 'bank-transfer-7782',
      });
      expect(approved.body).toMatchObject({ status: 'succeeded', amountMinor: '3000000' });
      expect(await t.balance(c.org)).toBe('0.00000000');
      const pending = await admin<RefundView[]>('GET', 'refunds?status=pending');
      expect(pending.body.some((r) => r.id === asked.body.id)).toBe(false);
    });

    it('a package purchase is refunded in full, with its bonus, only while it is untouched', async () => {
      const pkg = await admin<{ id: string }>('POST', 'packages', {
        name: 'Refundable',
        priceUsd: '10',
        bonusPercent: '20',
        validityDays: 30,
      });
      const org = `org_refund_${String(++n)}`;
      const token = await t.customer(org);
      const buy = async () =>
        (await t.pay(org, token, { provider: 'stripe', packageId: pkg.body.id })).paymentId;
      const first = await buy();
      expect(await t.balance(org)).toBe('12.00000000');
      expect(await quote(org, token, first)).toMatchObject({
        refundableUsd: '10.00000000',
        fullOnly: true,
      });
      expect((await refundByOperator({ paymentId: first, amountUsd: '5' })).status).toBe(422);
      const refund = await refundByOperator({ paymentId: first });
      expect(refund.body).toMatchObject({
        status: 'succeeded',
        amountUsd: '10.00000000',
        amountMinor: '1000',
      });
      expect(await t.balance(org)).toBe('0.00000000');
      const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: org } });
      const entries = await t.db.walletEntry.findMany({
        where: { transactionId: refund.body.transactionId ?? '' },
      });
      expect(Object.fromEntries(entries.map((e) => [e.walletId, e.amountUsd.toFixed(8)]))).toEqual({
        [wallet.id]: '-12.00000000',
        [SYSTEM_WALLETS.funding]: '10.00000000',
        [SYSTEM_WALLETS.promo]: '2.00000000',
      });
      expect(
        (
          await t.db.creditGrant.findFirstOrThrow({ where: { sourceRef: first } })
        ).remainingUsd.toFixed(8),
      ).toBe('0.00000000');

      // A second package, partly used: nothing of it can be refunded any more.
      const second = await buy();
      await spend(wallet.id, '0.5');
      expect(await quote(org, token, second)).toMatchObject({
        refundableUsd: '0.00000000',
        blocked: 'the package credit has been used or has expired',
      });
      expect((await refundByOperator({ paymentId: second })).status).toBe(422);
      expect(await t.balance(org)).toBe('11.50000000');
      expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
    });

    describe('a package refund that is still in progress when its grant expires', () => {
      const HOUR = 3_600_000;
      const stripeDown = (down: boolean) =>
        fetch(`${t.mockUrl}/__payments/outage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'stripe', down }),
        });
      const grantOf = (id: string) => t.db.creditGrant.findUniqueOrThrow({ where: { id } });
      const expiredAccount = async () =>
        (
          await t.db.walletEntry.aggregate({
            where: { walletId: SYSTEM_WALLETS.expired },
            _sum: { amountUsd: true },
          })
        )._sum.amountUsd?.toFixed(8) ?? '0.00000000';
      /** A package refund left `processing` because the provider cannot be reached. */
      const stuckRefund = async (name: string) => {
        const c = await pkgBuyer(name);
        await stripeDown(true);
        const refund = await refundByOperator({ paymentId: c.paymentId });
        await stripeDown(false);
        expect(refund.body).toMatchObject({ status: 'processing' });
        expect(await t.balance(c.org)).toBe('0.00000000');
        return { ...c, refundId: refund.body.id };
      };
      const refuse = async (refundId: string) => {
        await fetch(`${t.mockUrl}/__payments/stripe/refunds/fail?count=1`, { method: 'POST' });
        return admin<RefundView>('POST', `refunds/${refundId}/approve`, {});
      };

      it('the expiry run leaves the grant alone until the refund is decided, then expires what came back', async () => {
        const c = await stuckRefund('Expires mid-refund');
        // The grant's date passes while the provider still has not answered.
        await t.db.creditGrant.update({
          where: { id: c.grantId },
          data: { expiresAt: new Date(Date.now() - HOUR) },
        });
        await admin('POST', 'grants/expire');
        expect((await grantOf(c.grantId)).expiredAt).toBeNull();

        // The provider refuses: the credit is back, in the grant, which is still open.
        expect((await refuse(c.refundId)).body).toMatchObject({ status: 'failed' });
        expect(await t.balance(c.org)).toBe('12.00000000');
        expect((await grantOf(c.grantId)).remainingUsd.toFixed(8)).toBe('12.00000000');

        // The next run expires it like any other grant: nothing stays locked in the wallet.
        const before = await expiredAccount();
        await admin('POST', 'grants/expire');
        expect(await t.balance(c.org)).toBe('0.00000000');
        const closed = await grantOf(c.grantId);
        expect(closed.remainingUsd.toFixed(8)).toBe('0.00000000');
        expect(closed.expiredAt).not.toBeNull();
        expect(toUnits(await expiredAccount()) - toUnits(before)).toBe(toUnits('12'));
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('a refund that succeeds lets the emptied grant be closed', async () => {
        const c = await stuckRefund('Refunded after expiry');
        await t.db.creditGrant.update({
          where: { id: c.grantId },
          data: { expiresAt: new Date(Date.now() - HOUR) },
        });
        await admin('POST', 'grants/expire');
        expect((await grantOf(c.grantId)).expiredAt).toBeNull();
        const done = await admin<RefundView>('POST', `refunds/${c.refundId}/approve`, {});
        expect(done.body).toMatchObject({ status: 'succeeded' });
        await admin('POST', 'grants/expire');
        expect((await grantOf(c.grantId)).expiredAt).not.toBeNull();
        expect(await t.balance(c.org)).toBe('0.00000000');
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('credit that comes back to a grant that is already closed expires in the same transaction', async () => {
        const c = await stuckRefund('Closed mid-refund');
        // Closed by other means than the expiry run (which would have waited).
        await t.db.creditGrant.update({
          where: { id: c.grantId },
          data: { expiresAt: new Date(Date.now() - HOUR), expiredAt: new Date() },
        });
        const before = await expiredAccount();
        expect((await refuse(c.refundId)).body).toMatchObject({ status: 'failed' });
        expect(await t.balance(c.org)).toBe('0.00000000');
        expect((await grantOf(c.grantId)).remainingUsd.toFixed(8)).toBe('0.00000000');
        expect(toUnits(await expiredAccount()) - toUnits(before)).toBe(toUnits('12'));
        const posting = await t.db.walletTransaction.findUniqueOrThrow({
          where: { idempotencyKey: `refund-reversal-expiry:${c.refundId}` },
        });
        expect(posting.kind).toBe('expiry');
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });
    });

    describe('locking', () => {
      const waiting = async () => {
        const [row] = await t.db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS "n" FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return Number(row?.n ?? 0);
      };

      it('a package refund takes the wallet lock before the grant, like a usage charge', async () => {
        const c = await pkgBuyer('Lock order');
        let refunding: ReturnType<typeof refundByOperator> | undefined;
        // What a usage charge does: the wallet first, then its grants.
        await t.db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "wallets" WHERE "id" = ${c.walletId} FOR UPDATE`;
            refunding = refundByOperator({ paymentId: c.paymentId });
            // The refund is now waiting for a lock we hold.
            for (let i = 0; i < 100 && (await waiting()) === 0; i++)
              await new Promise((resolve) => setTimeout(resolve, 50));
            expect(await waiting()).toBeGreaterThan(0);
            // It must not be holding the grant while it waits: NOWAIT fails if it is, and a
            // plain lock here would be a deadlock.
            await tx.$queryRaw`
              SELECT 1 FROM "credit_grants" WHERE "id" = ${c.grantId} FOR UPDATE NOWAIT`;
          },
          { timeout: 20_000 },
        );
        expect((await refunding)?.body).toMatchObject({ status: 'succeeded' });
        expect(await t.balance(c.org)).toBe('0.00000000');
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('recognizes a real deadlock as an error to retry, and a refusal as one not to', async () => {
        const a = await paidCustomer('2');
        const b = await paidCustomer('2');
        const lock = (tx: { $queryRaw: typeof t.db.$queryRaw }, id: string) =>
          tx.$queryRaw`SELECT 1 FROM "wallets" WHERE "id" = ${id} FOR UPDATE`;
        let bothHold!: () => void;
        const ready = new Promise<void>((resolve) => (bothHold = resolve));
        let holding = 0;
        const cross = (first: string, second: string) =>
          t.db.$transaction(
            async (tx) => {
              await lock(tx, first);
              if (++holding === 2) bothHold();
              await ready;
              await lock(tx, second);
            },
            { timeout: 20_000 },
          );
        const results = await Promise.allSettled([
          cross(a.walletId, b.walletId),
          cross(b.walletId, a.walletId),
        ]);
        const failed = results.filter((r) => r.status === 'rejected');
        expect(failed).toHaveLength(1);
        expect(isRetryableTransactionError(failed[0]?.reason)).toBe(true);
        expect(isRetryableTransactionError(new Error('wallet has 0, needs 1'))).toBe(false);
        expect(isRetryableTransactionError(undefined)).toBe(false);
      });

      it('a refund whose debit is rolled back by a deadlock is tried again, not failed', async () => {
        const c = await paidCustomer('9');
        const deadlock = () =>
          Promise.reject(
            Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), {
              code: 'P2034',
            }),
          );
        // The refund and its audit row are created in their own transaction, which goes through;
        // once the refund waits, the first two tries of the debit are deadlock victims and the
        // third goes through.
        const original = t.db.$transaction.bind(t.db);
        let victims = 2;
        const spy = vi
          .spyOn(t.db, '$transaction')
          .mockImplementation(async (...args: Parameters<typeof original>) => {
            const waiting = await t.db.refund.count({
              where: { paymentId: c.paymentId, status: 'PENDING' },
            });
            if (waiting > 0 && victims-- > 0) return deadlock();
            return original(...args);
          });
        try {
          const refund = await refundByOperator({ paymentId: c.paymentId, amountUsd: '4' });
          expect(refund.body).toMatchObject({ status: 'succeeded', failureReason: null });
          expect(await t.balance(c.org)).toBe('5.00000000');

          // A database that keeps deadlocking does not close the request: it stays pending.
          victims = Number.POSITIVE_INFINITY;
          const stuck = await refundByOperator({ paymentId: c.paymentId, amountUsd: '1' });
          expect(stuck.status).toBe(503);
          spy.mockRestore();
          const [left] = await t.db.refund.findMany({
            where: { paymentId: c.paymentId, status: 'PENDING' },
          });
          expect(left).toMatchObject({ status: 'PENDING', failureReason: null });
          expect(await t.balance(c.org)).toBe('5.00000000');
          // Approving it again carries it out.
          const approved = await admin<RefundView>('POST', `refunds/${left?.id ?? ''}/approve`, {});
          expect(approved.body).toMatchObject({ status: 'succeeded', amountUsd: '1.00000000' });
          expect(await t.balance(c.org)).toBe('4.00000000');
        } finally {
          spy.mockRestore();
        }
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });
    });

    describe('changing plan in the middle of a period', () => {
      const ORG = 'org_proration';
      let token = '';
      let basic = '';
      let pro = '';
      let walletId = '';
      const subscription = () =>
        t.db.subscription.findUniqueOrThrow({ where: { organizationId: ORG } });
      /** Puts the running period around a fixed clock: 30 days long, `elapsedDays` of it gone. */
      const period = async (elapsedDays: number) => {
        const start = new Date(Date.UTC(2030, 0, 1));
        await t.db.subscription.update({
          where: { organizationId: ORG },
          data: { periodStart: start, periodEnd: new Date(start.getTime() + 30 * DAY) },
        });
        return new Date(start.getTime() + elapsedDays * DAY);
      };

      beforeAll(async () => {
        token = await t.customer(ORG);
        basic = (
          await admin<{ id: string }>('POST', 'plans', {
            name: 'Basic',
            priceUsd: '30',
            includedUsd: '30',
          })
        ).body.id;
        pro = (
          await admin<{ id: string }>('POST', 'plans', {
            name: 'Pro',
            priceUsd: '90',
            includedUsd: '120',
          })
        ).body.id;
        await admin('POST', `wallets/${ORG}/adjustments`, {
          amountUsd: '100',
          reason: 'bank transfer',
          idempotencyKey: 'proration-funding-1',
        });
        walletId = (await t.db.wallet.findUniqueOrThrow({ where: { organizationId: ORG } })).id;
        const subscribed = await t.call('POST', `orgs/${ORG}/wallet/subscription`, token, {
          planId: basic,
        });
        expect(subscribed.status).toBe(201);
        expect(await t.balance(ORG)).toBe('70.00000000');
      });

      it('an upgrade at mid-period charges exactly the difference for the time left', async () => {
        const at = await period(15);
        const before = await subscription();
        const result = await changeSubscriptionPlan(t.db, ORG, pro, at);
        // Half the period is left: 15 back for Basic, 45 for Pro.
        expect(result.proration).toMatchObject({
          creditUsd: '15.00000000',
          chargeUsd: '45.00000000',
          netUsd: '30.00000000',
          allowanceUsd: '60.00000000',
        });
        expect(await t.balance(ORG)).toBe('40.00000000');
        const entries = await t.db.walletEntry.findMany({
          where: { transactionId: result.transactionId ?? '' },
          include: { transaction: true },
        });
        expect(
          Object.fromEntries(entries.map((e) => [e.walletId, e.amountUsd.toFixed(8)])),
        ).toEqual({
          [walletId]: '-30.00000000',
          [SYSTEM_WALLETS.revenue]: '30.00000000',
        });
        expect(entries[0]?.transaction.kind).toBe('plan');
        const after = await subscription();
        expect(after.planId).toBe(pro);
        // The period does not move, and exactly the prorated allowance of the new plan is left.
        expect(after.periodEnd).toEqual(before.periodEnd);
        expect(after.usedUsd.toFixed(8)).toBe('60.00000000');
      });

      it('a downgrade credits the unused part back to the wallet', async () => {
        const at = await period(10);
        await t.db.subscription.update({ where: { organizationId: ORG }, data: { usedUsd: 0 } });
        const result = await changeSubscriptionPlan(t.db, ORG, basic, at);
        // Twenty of thirty days are left: 60 back for Pro, 20 for Basic.
        expect(result.proration).toMatchObject({
          creditUsd: '60.00000000',
          chargeUsd: '20.00000000',
          netUsd: '-40.00000000',
        });
        expect(await t.balance(ORG)).toBe('80.00000000');
        expect((await subscription()).planId).toBe(basic);
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('the API quotes the change, carries it out for that price and refuses what the wallet cannot pay', async () => {
        // A real clock now: the period started 15 days ago and ends in 15.
        const now = Date.now();
        await t.db.subscription.update({
          where: { organizationId: ORG },
          data: {
            periodStart: new Date(now - 15 * DAY),
            periodEnd: new Date(now + 15 * DAY),
            usedUsd: 0,
          },
        });
        const quoted = await t.json<{ netUsd: string; creditUsd: string; chargeUsd: string }>(
          'GET',
          `orgs/${ORG}/wallet/subscription/change-quote?planId=${pro}`,
          token,
        );
        expect(quoted.status).toBe(200);
        // Half the period, to within the seconds this test takes (a second is 0.00002 USD here).
        expect(Math.abs(Number(quoted.body.netUsd) - 30)).toBeLessThan(0.01);
        expect((await subscription()).planId).toBe(basic);

        const balance = Number(await t.balance(ORG));
        const changed = await t.json<{
          plan: { id: string };
          proration: { netUsd: string };
          remainingUsd: string;
        }>('POST', `orgs/${ORG}/wallet/subscription`, token, { planId: pro });
        expect(changed.status).toBe(201);
        expect(changed.body.plan.id).toBe(pro);
        expect(Math.abs(Number(changed.body.proration.netUsd) - 30)).toBeLessThan(0.01);
        // The wallet moved by exactly the quoted net, to the last digit.
        expect(toUnits(await t.balance(ORG))).toBe(
          toUnits(balance.toFixed(8)) - toUnits(changed.body.proration.netUsd),
        );
        expect(Math.abs(Number(changed.body.remainingUsd) - 60)).toBeLessThan(0.01);
        expect(
          (await t.call('POST', `orgs/${ORG}/wallet/subscription`, token, { planId: pro })).status,
        ).toBe(409);

        // Back to Basic, then an upgrade the wallet cannot pay: refused, nothing changes.
        await t.call('POST', `orgs/${ORG}/wallet/subscription`, token, { planId: basic });
        const have = await t.balance(ORG);
        await admin('POST', `wallets/${ORG}/adjustments`, {
          amountUsd: `-${have}`,
          reason: 'emptied for the test',
          idempotencyKey: 'proration-empty-1',
        });
        const refused = await t.call('POST', `orgs/${ORG}/wallet/subscription`, token, {
          planId: pro,
        });
        expect(refused.status).toBe(402);
        expect((await subscription()).planId).toBe(basic);
        expect(await t.balance(ORG)).toBe('0.00000000');
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });
    });
  },
);
