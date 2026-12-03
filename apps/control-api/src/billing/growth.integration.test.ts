/**
 * Coupons and referral rewards over HTTP against real Postgres and Valkey, paying through the
 * mock provider's fake Stripe (card 35.5).
 */
import { chargeUsage, computeInvoice, credited, SYSTEM_WALLETS } from '@dirouter/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type BillingTestApp, startBillingApp } from './billing-test-app.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;

interface Referral {
  enabled: boolean;
  code: string | null;
  link: string | null;
  referrals: { status: string; rewardedUsd: string }[];
  totalRewardedUsd: string;
  referred: boolean;
}
interface Grant {
  source: string;
  amountUsd: string;
  remainingUsd: string;
}

// Many HTTP round trips per test: generous on a busy runner; nothing here waits on a clock.
describe.skipIf(!DATABASE_URL || !VALKEY_URL)(
  'coupons and referrals over HTTP',
  { timeout: 60_000 },
  () => {
    let t: BillingTestApp;
    let n = 0;

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the answer's shape
    const admin = <T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown) =>
      t.json<T>(method, `orgs/${t.platform}/billing/${path}`, t.operator, body);
    const referralSettings = (referral: Record<string, unknown>) =>
      admin('PUT', 'settings', { referral: { enabled: true, ...referral } });
    const org = async (verified = true) => {
      const id = `org_growth_${String(++n)}`;
      return { id, token: await t.customer(id, { email: `${id}@example.com`, verified }) };
    };
    const start = (c: { id: string; token: string }, body: Record<string, unknown>) =>
      t.json<{ paymentId: string; redirectUrl: string; detail?: string }>(
        'POST',
        `orgs/${c.id}/wallet/payments`,
        c.token,
        { provider: 'stripe', ...body },
      );
    const pay = (c: { id: string; token: string }, body: Record<string, unknown>) =>
      t.pay(c.id, c.token, { provider: 'stripe', ...body });
    const referral = async (c: { id: string; token: string }) =>
      (await t.json<Referral>('GET', `orgs/${c.id}/wallet/referral`, c.token)).body;
    const claim = (c: { id: string; token: string }, code: string) =>
      t.call('POST', `orgs/${c.id}/wallet/referral/claim`, c.token, { code });
    const grants = async (c: { id: string; token: string }) =>
      (await t.json<Grant[]>('GET', `orgs/${c.id}/wallet/grants?all=true`, c.token)).body;
    const settle = () =>
      admin<{ grantedUsd: string; takenBackUsd: string }>('POST', 'referrals/settle');
    const ledgerOk = async () =>
      (await admin<{ ok: boolean; totalUsd: string }>('GET', 'ledger/check')).body;

    beforeAll(async () => {
      t = await startBillingApp({
        databaseUrl: DATABASE_URL ?? '',
        valkeyUrl: VALKEY_URL ?? '',
        operatorEmail: 'growth-op@example.com',
      });
      await t.db.$executeRawUnsafe(
        'TRUNCATE referral_rewards, referrals, referral_codes, coupon_redemptions, coupons CASCADE',
      );
      const saved = await admin('PUT', 'settings', {
        topup: { minUsd: '1', maxUsd: '1000' },
        providers: ['stripe'],
        referral: {
          enabled: true,
          basis: 'topup',
          rewardPercent: '10',
          minTopupUsd: '5',
        },
      });
      expect(saved.status).toBe(200);
    });

    afterAll(async () => {
      await t.close();
    });

    describe('coupons', () => {
      it('the operator defines a coupon; a customer sees what it takes off before paying', async () => {
        const body = {
          code: 'welcome25',
          kind: 'percent',
          percent: '25',
          maxDiscountUsd: '10',
          minTopupUsd: '4',
          maxRedemptions: 3,
        };
        const created = await admin<{ code: string; usable: boolean }>('POST', 'coupons', body);
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ code: 'WELCOME25', usable: true });
        expect((await admin('POST', 'coupons', body)).status).toBe(409);
        expect((await admin('POST', 'coupons', { code: 'BROKEN', kind: 'percent' })).status).toBe(
          422,
        );
        const c = await org();
        expect((await t.call('GET', `orgs/${c.id}/billing/coupons`, c.token)).status).toBe(404);
        const check = (code: string, amountUsd: string) =>
          t.json<Record<string, string>>(
            'GET',
            `orgs/${c.id}/wallet/coupons/check?code=${code}&amountUsd=${amountUsd}`,
            c.token,
          );
        expect((await check('Welcome25', '20')).body).toEqual({
          code: 'WELCOME25',
          topupUsd: '20.00000000',
          discountUsd: '5.00000000',
          payUsd: '15.00000000',
        });
        // The cap, the minimum top-up and an unknown code.
        expect((await check('WELCOME25', '100')).body.discountUsd).toBe('10.00000000');
        expect((await check('WELCOME25', '3')).status).toBe(422);
        expect((await check('NOSUCHCODE', '20')).status).toBe(422);
      });

      it('a top-up with a coupon charges less and credits the discount as credit that cannot be refunded', async () => {
        const c = await org();
        const paid = await pay(c, { amountUsd: '20', couponCode: 'WELCOME25' });
        expect(paid.status).toBe('succeeded');
        const payment = await t.db.payment.findUniqueOrThrow({ where: { id: paid.paymentId } });
        // 15 dollars were charged for 20 of credit.
        expect(payment.amountMinor).toBe(1500n);
        expect(payment.amountUsd.toFixed(8)).toBe('15.00000000');
        expect(payment.discountUsd.toFixed(8)).toBe('5.00000000');
        expect(await t.balance(c.id)).toBe('20.00000000');
        const wallet = await t.db.wallet.findUniqueOrThrow({ where: { organizationId: c.id } });
        const entries = await t.db.walletEntry.findMany({
          where: { transactionId: payment.transactionId ?? '' },
        });
        expect(
          Object.fromEntries(entries.map((e) => [e.walletId, e.amountUsd.toFixed(8)])),
        ).toEqual({
          [wallet.id]: '20.00000000',
          [SYSTEM_WALLETS.funding]: '-15.00000000',
          [SYSTEM_WALLETS.promo]: '-5.00000000',
        });
        expect(await grants(c)).toMatchObject([
          { source: 'coupon', amountUsd: '5.00000000', remainingUsd: '5.00000000' },
        ]);
        // Only what was paid can ever go back as money.
        const quote = await t.json<{ refundableUsd: string; paidUsd: string }>(
          'GET',
          `orgs/${c.id}/wallet/payments/${paid.paymentId}/refund-quote`,
          c.token,
        );
        expect(quote.body).toMatchObject({ paidUsd: '15.00000000', refundableUsd: '15.00000000' });

        // Once per organization, and not together with a package.
        const again = await start(c, { amountUsd: '20', couponCode: 'WELCOME25' });
        expect(again.status).toBe(409);
        expect((await start(c, { packageId: 'pkg_any', couponCode: 'WELCOME25' })).status).toBe(
          422,
        );
        expect(
          (await t.db.coupon.findUniqueOrThrow({ where: { code: 'WELCOME25' } })).redemptions,
        ).toBe(1);
      });

      it('the monthly invoice lists what was paid for a coupon or package top-up, the extra credit beside it', async () => {
        expect(
          (await admin('POST', 'coupons', { code: 'FIRSTBUY', kind: 'percent', percent: '25' }))
            .status,
        ).toBe(201);
        const c = await org();
        const coupon = await pay(c, { amountUsd: '8', couponCode: 'FIRSTBUY' });
        expect(coupon.status).toBe('succeeded');
        const pkg = await admin<{ id: string }>('POST', 'packages', {
          name: 'Invoice line',
          priceUsd: '10',
          bonusPercent: '20',
          validityDays: 30,
        });
        expect(pkg.status).toBe(201);
        const bought = await pay(c, { packageId: pkg.body.id });
        expect(bought.status).toBe('succeeded');
        expect(await t.balance(c.id)).toBe('20.00000000');

        const invoice = await computeInvoice(t.db, c.id, new Date().toISOString().slice(0, 7));
        const byPayment = new Map(invoice.topups.map((line) => [line.paymentId, line]));
        // The coupon took 2 off 8: 6 were paid, 2 came as credit.
        expect(byPayment.get(coupon.paymentId)).toMatchObject({
          amountUsd: '6.00000000',
          extraCreditUsd: '2.00000000',
          extraCreditSource: 'coupon',
          amountMinor: '600',
        });
        expect(byPayment.get(bought.paymentId)).toMatchObject({
          amountUsd: '10.00000000',
          extraCreditUsd: '2.00000000',
          extraCreditSource: 'package',
          amountMinor: '1000',
        });
        // Each line is the payment as it was charged, and the wallet got paid plus extra.
        for (const line of invoice.topups) {
          const payment = await t.db.payment.findUniqueOrThrow({ where: { id: line.paymentId } });
          expect(line.amountUsd).toBe(payment.amountUsd.toFixed(8));
          expect(line.amountMinor).toBe(payment.amountMinor.toString());
        }
        expect(invoice.topups.map(credited)).toEqual(['8.00000000', '12.00000000']);
        expect(invoice.totals.topup).toBe('20.00000000');
        expect((await ledgerOk()).ok).toBe(true);
      });

      it('the cap on uses holds when several customers pay at the same time', async () => {
        // One use is taken; two are left. Three customers start a checkout before any has paid.
        const buyers = await Promise.all([org(), org(), org()]);
        const checkouts = await Promise.all(
          buyers.map((c) => start(c, { amountUsd: '8', couponCode: 'WELCOME25' })),
        );
        expect(checkouts.map((c) => c.status)).toEqual([201, 201, 201]);
        const landed = await Promise.all(checkouts.map((c) => t.browse(c.body.redirectUrl)));
        expect(landed.map((l) => l.searchParams.get('status'))).toEqual([
          'succeeded',
          'succeeded',
          'succeeded',
        ]);
        // Each paid 6. Two got the 2 of discount on top; the third got exactly what it paid for.
        const balances = (await Promise.all(buyers.map((c) => t.balance(c.id)))).sort();
        expect(balances).toEqual(['6.00000000', '8.00000000', '8.00000000']);
        const coupon = await t.db.coupon.findUniqueOrThrow({ where: { code: 'WELCOME25' } });
        expect(coupon.redemptions).toBe(3);
        expect(await t.db.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(3);
        // Used up: nobody else can start a payment with it.
        const late = await org();
        expect((await start(late, { amountUsd: '8', couponCode: 'WELCOME25' })).status).toBe(422);
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('a fixed-amount coupon, its expiry and switching it off', async () => {
        const created = await admin<{ id: string }>('POST', 'coupons', {
          code: 'FIVEOFF',
          kind: 'amount',
          amountUsd: '5',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
        expect(created.status).toBe(201);
        const c = await org();
        const paid = await pay(c, { amountUsd: '12', couponCode: 'FIVEOFF' });
        expect(
          (await t.db.payment.findUniqueOrThrow({ where: { id: paid.paymentId } })).amountMinor,
        ).toBe(700n);
        expect(await t.balance(c.id)).toBe('12.00000000');

        const other = await org();
        await admin('PATCH', `coupons/${created.body.id}`, { active: false });
        expect((await start(other, { amountUsd: '12', couponCode: 'FIVEOFF' })).status).toBe(422);
        await admin('PATCH', `coupons/${created.body.id}`, {
          active: true,
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
        });
        expect((await start(other, { amountUsd: '12', couponCode: 'FIVEOFF' })).status).toBe(422);
        const listed = await admin<{ code: string; usable: boolean; redemptions: number }[]>(
          'GET',
          'coupons',
        );
        expect(listed.body.find((x) => x.code === 'FIVEOFF')).toMatchObject({
          usable: false,
          redemptions: 1,
        });
      });
    });

    describe('referrals', () => {
      it('the referral reward is paid only after the referred organization really tops up', async () => {
        const referrer = await org();
        const mine = await referral(referrer);
        expect(mine.enabled).toBe(true);
        expect(mine.code).toMatch(/^[0-9A-Z]{8}$/);
        expect(mine.link).toBe(`https://portal.localhost/signup?ref=${String(mine.code)}`);

        const friend = await org();
        expect((await claim(friend, String(mine.code).toLowerCase())).status).toBe(200);
        expect((await referral(friend)).referred).toBe(true);
        expect((await referral(referrer)).referrals).toMatchObject([
          { status: 'pending', rewardedUsd: '0.00000000' },
        ]);

        // Credit that is not a payment: a gift from the operator and a manual credit. No reward.
        await admin('POST', `wallets/${friend.id}/grants`, {
          amountUsd: '50',
          reason: 'gift',
          idempotencyKey: `growth-gift-${friend.id}`,
          validDays: 30,
        });
        await admin('POST', `wallets/${friend.id}/adjustments`, {
          amountUsd: '50',
          reason: 'manual credit',
          idempotencyKey: `growth-adjust-${friend.id}`,
        });
        expect((await settle()).body.grantedUsd).toBe('0.00000000');
        expect(await t.balance(referrer.id)).toBe('0.00000000');

        // A real payment below the threshold of 5: still nothing.
        await pay(friend, { amountUsd: '3' });
        expect(await t.balance(referrer.id)).toBe('0.00000000');

        // The second payment takes the total to 10: 10% of everything paid, at once.
        await pay(friend, { amountUsd: '7' });
        expect(await t.balance(referrer.id)).toBe('1.00000000');
        const [reward] = await grants(referrer);
        expect(reward).toMatchObject({ source: 'referral', amountUsd: '1.00000000' });
        const row = await t.db.referralReward.findFirstOrThrow({
          where: { referral: { referredOrganizationId: friend.id } },
        });
        const entries = await t.db.walletEntry.findMany({
          where: { transactionId: row.transactionId },
        });
        const wallet = await t.db.wallet.findUniqueOrThrow({
          where: { organizationId: referrer.id },
        });
        expect(
          Object.fromEntries(entries.map((e) => [e.walletId, e.amountUsd.toFixed(8)])),
        ).toEqual({ [wallet.id]: '1.00000000', [SYSTEM_WALLETS.promo]: '-1.00000000' });
        expect(await referral(referrer)).toMatchObject({
          totalRewardedUsd: '1.00000000',
          referrals: [{ status: 'qualified', rewardedUsd: '1.00000000' }],
        });
        // The reward is credit for usage only: the wallet holds 1 and none of it is plain.
        const summary = await t.json<{ wallet: { balanceUsd: string; grantedUsd: string } }>(
          'GET',
          `orgs/${referrer.id}/wallet`,
          referrer.token,
        );
        expect(summary.body.wallet).toMatchObject({
          balanceUsd: '1.00000000',
          grantedUsd: '1.00000000',
        });
        // Settling again grants nothing twice.
        expect((await settle()).body.grantedUsd).toBe('0.00000000');
        expect(await t.balance(referrer.id)).toBe('1.00000000');

        // The friend's 7 is refunded: 3 paid is below the threshold, the reward goes back.
        const payments = await t.db.payment.findMany({
          where: { organizationId: friend.id, amountUsd: 7 },
        });
        const refund = await admin<{ status: string }>('POST', 'refunds', {
          paymentId: payments[0]?.id,
        });
        expect(refund.body.status).toBe('succeeded');
        expect(await t.balance(referrer.id)).toBe('0.00000000');
        expect((await grants(referrer))[0]?.remainingUsd).toBe('0.00000000');
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('abuse: self-referral earns nothing', async () => {
        const referrer = await org();
        const code = String((await referral(referrer)).code);
        // Its own code.
        expect((await claim(referrer, code)).status).toBe(422);

        // A second organization of the same person.
        const second = await org();
        await t.db.membership.create({
          data: {
            id: `mem_same_person_${second.id}`,
            userId: `usr_${referrer.id}`,
            organizationId: second.id,
            role: 'ADMIN',
          },
        });
        expect((await claim(second, code)).status).toBe(422);
        await pay(second, { amountUsd: '50' });
        expect(await t.balance(referrer.id)).toBe('0.00000000');

        // The person joins the referred organization only after the code was claimed: the
        // referral is found out when it is settled, and blocked.
        const later = await org();
        expect((await claim(later, code)).status).toBe(200);
        await t.db.membership.create({
          data: {
            id: `mem_same_person_${later.id}`,
            userId: `usr_${referrer.id}`,
            organizationId: later.id,
            role: 'MEMBER',
          },
        });
        await pay(later, { amountUsd: '50' });
        await settle();
        expect(await t.balance(referrer.id)).toBe('0.00000000');
        expect(await t.db.referralReward.count({ where: { referral: { code } } })).toBe(0);
        const listed = await admin<{ referredOrganizationId: string; status: string }[]>(
          'GET',
          'referrals',
        );
        expect(listed.body.find((r) => r.referredOrganizationId === later.id)?.status).toBe(
          'blocked',
        );
        // A code is claimed once, and not by an organization that has already paid.
        const stranger = await org();
        await pay(stranger, { amountUsd: '5' });
        expect((await claim(stranger, code)).status).toBe(422);
        const twice = await org();
        expect((await claim(twice, code)).status).toBe(200);
        expect((await claim(twice, code)).status).toBe(409);
      });

      it('abuse: an unverified account earns nothing until its email is verified', async () => {
        const referrer = await org();
        const code = String((await referral(referrer)).code);
        const unverified = await org(false);
        expect((await claim(unverified, code)).status).toBe(200);
        await pay(unverified, { amountUsd: '30' });
        await settle();
        expect(await t.balance(referrer.id)).toBe('0.00000000');
        expect(await t.db.referralReward.count({ where: { referral: { code } } })).toBe(0);

        // The other way round: a referrer that never verified its email earns nothing either.
        const shady = await org(false);
        const shadyCode = String((await referral(shady)).code);
        const honest = await org();
        expect((await claim(honest, shadyCode)).status).toBe(200);
        await pay(honest, { amountUsd: '30' });
        await settle();
        expect(await t.balance(shady.id)).toBe('0.00000000');

        // Once the referred account's email is verified, the reward it had earned arrives.
        await t.db.user.update({
          where: { id: `usr_${unverified.id}` },
          data: { emailVerifiedAt: new Date() },
        });
        expect((await settle()).body.grantedUsd).toBe('3.00000000');
        expect(await t.balance(referrer.id)).toBe('3.00000000');
        expect(await t.balance(shady.id)).toBe('0.00000000');
      });

      it('the cap per referral and the usage basis', async () => {
        await referralSettings({ basis: 'topup', rewardPercent: '10', maxRewardUsd: '2' });
        const referrer = await org();
        const code = String((await referral(referrer)).code);
        const big = await org();
        await claim(big, code);
        await pay(big, { amountUsd: '100' });
        expect(await t.balance(referrer.id)).toBe('2.00000000');
        await pay(big, { amountUsd: '100' });
        expect(await t.balance(referrer.id)).toBe('2.00000000');

        // On the usage basis a payment alone earns nothing: only paid credit that is spent does.
        await referralSettings({
          basis: 'usage',
          rewardPercent: '10',
          minTopupUsd: '5',
          maxRewardUsd: '0',
        });
        const second = await org();
        const secondCode = String((await referral(second)).code);
        const spender = await org();
        await claim(spender, secondCode);
        await pay(spender, { amountUsd: '20' });
        expect(await t.balance(second.id)).toBe('0.00000000');
        const wallet = await t.db.wallet.findUniqueOrThrow({
          where: { organizationId: spender.id },
        });
        await chargeUsage(t.db, {
          requestId: `req_growth_${spender.id}`,
          walletId: wallet.id,
          amountUsd: '8',
        });
        await settle();
        expect(await t.balance(second.id)).toBe('0.80000000');
        expect(await ledgerOk()).toMatchObject({
          ok: true,
          totalUsd: '0.00000000',
          unbalancedTransactions: 0,
          driftedWallets: 0,
        });
        await referralSettings({ basis: 'topup', rewardPercent: '10', maxRewardUsd: '0' });
      });

      it('abuse: paying, spending the reward and refunding again and again earns one reward', async () => {
        await referralSettings({
          basis: 'topup',
          rewardPercent: '10',
          minTopupUsd: '5',
          maxRewardUsd: '2',
        });
        const referrer = await org();
        const code = String((await referral(referrer)).code);
        const friend = await org();
        await claim(friend, code);
        const books = async () => {
          const row = await t.db.referral.findUniqueOrThrow({
            where: { referredOrganizationId: friend.id },
          });
          return {
            rewarded: row.rewardedUsd.toFixed(2),
            debt: row.rewardDebtUsd.toFixed(2),
            granted: row.grantedTotalUsd.toFixed(2),
            takenBack: row.takenBackTotalUsd.toFixed(2),
          };
        };
        const refundAll = async (paymentId: string) =>
          (await admin<{ status: string }>('POST', 'refunds', { paymentId })).body.status;

        // Round one: 100 paid, the capped reward of 2 arrives and the referrer spends all of it.
        const first = await pay(friend, { amountUsd: '100' });
        expect(await t.balance(referrer.id)).toBe('2.00000000');
        const wallet = await t.db.wallet.findUniqueOrThrow({
          where: { organizationId: referrer.id },
        });
        await chargeUsage(t.db, {
          requestId: `req_growth_farm_${referrer.id}`,
          walletId: wallet.id,
          amountUsd: '2',
        });
        // The payment is refunded: nothing is left to take back, so the 2 stay owed.
        expect(await refundAll(first.paymentId)).toBe('succeeded');
        expect(await books()).toEqual({
          rewarded: '0.00',
          debt: '2.00',
          granted: '2.00',
          takenBack: '0.00',
        });

        // Round two: the same money is paid again. The reward it earns pays off the debt.
        const second = await pay(friend, { amountUsd: '100' });
        expect(await t.balance(referrer.id)).toBe('0.00000000');
        expect(await books()).toEqual({
          rewarded: '2.00',
          debt: '0.00',
          granted: '2.00',
          takenBack: '0.00',
        });
        // Refunded again and paid a third time: still nothing new.
        expect(await refundAll(second.paymentId)).toBe('succeeded');
        expect((await books()).debt).toBe('2.00');
        await pay(friend, { amountUsd: '100' });
        await settle();
        expect(await t.balance(referrer.id)).toBe('0.00000000');

        // Over its whole life the referral paid out its cap once.
        const rewards = await t.db.referralReward.findMany({
          where: { referral: { referredOrganizationId: friend.id } },
        });
        expect(rewards.map((r) => r.amountUsd.toFixed(2))).toEqual(['2.00']);
        expect(await books()).toEqual({
          rewarded: '2.00',
          debt: '0.00',
          granted: '2.00',
          takenBack: '0.00',
        });
        const listed = await admin<Record<string, string>[]>('GET', 'referrals');
        expect(listed.body.find((r) => r.referredOrganizationId === friend.id)).toMatchObject({
          rewardedUsd: '2.00000000',
          rewardDebtUsd: '0.00000000',
          grantedTotalUsd: '2.00000000',
        });
        expect(await ledgerOk()).toMatchObject({
          ok: true,
          totalUsd: '0.00000000',
          unbalancedTransactions: 0,
          driftedWallets: 0,
        });
        await referralSettings({ basis: 'topup', rewardPercent: '10', maxRewardUsd: '0' });
      });

      it('a reward that was only partly spent is taken back as far as it is held, the rest is owed', async () => {
        const referrer = await org();
        const code = String((await referral(referrer)).code);
        const friend = await org();
        await claim(friend, code);
        const paid = await pay(friend, { amountUsd: '50' });
        expect(await t.balance(referrer.id)).toBe('5.00000000');
        const wallet = await t.db.wallet.findUniqueOrThrow({
          where: { organizationId: referrer.id },
        });
        await chargeUsage(t.db, {
          requestId: `req_growth_part_${referrer.id}`,
          walletId: wallet.id,
          amountUsd: '3',
        });
        await admin('POST', 'refunds', { paymentId: paid.paymentId });
        expect(await t.balance(referrer.id)).toBe('0.00000000');
        const owed = await t.db.referral.findUniqueOrThrow({
          where: { referredOrganizationId: friend.id },
        });
        expect(owed.rewardDebtUsd.toFixed(2)).toBe('3.00');
        expect(owed.takenBackTotalUsd.toFixed(2)).toBe('2.00');
        // 80 paid next earns 8: 3 of it covers the debt, 5 is granted.
        await pay(friend, { amountUsd: '80' });
        expect(await t.balance(referrer.id)).toBe('5.00000000');
        const after = await t.db.referral.findUniqueOrThrow({
          where: { referredOrganizationId: friend.id },
        });
        expect(after.rewardedUsd.toFixed(2)).toBe('8.00');
        expect(after.rewardDebtUsd.toFixed(2)).toBe('0.00');
        expect(after.grantedTotalUsd.toFixed(2)).toBe('10.00');
        expect(await ledgerOk()).toMatchObject({ ok: true, totalUsd: '0.00000000' });
      });

      it('with referrals switched off there is no code and nothing can be claimed', async () => {
        const referrer = await org();
        const code = String((await referral(referrer)).code);
        await admin('PUT', 'settings', { referral: { enabled: false } });
        const c = await org();
        expect(await referral(c)).toMatchObject({ enabled: false, code: null, link: null });
        expect((await claim(c, code)).status).toBe(422);
        await referralSettings({});
      });
    });
  },
);
