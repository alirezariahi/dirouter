/**
 * Card 35.5: coupons, referrals and invite rewards. A referral earns only after the referred
 * organization really pays (gift credit counts for nothing, and nothing below the threshold);
 * self-referral and an unverified account earn nothing; a coupon lowers what is paid, not what is
 * credited, and its cap holds.
 */
import assert from 'node:assert/strict';

import { sql } from '../harness.mjs';

const TERMS = {
  enabled: true,
  basis: 'topup',
  rewardPercent: '10',
  minTopupUsd: '5',
  maxRewardUsd: '0',
  rewardValidDays: 0,
};

export async function register({ scenario, org, TAG, billing, customer, adjust, pay }) {
  const referralGrants = async (who) =>
    (await who.cust('GET', 'wallet/grants')).body.filter((g) => g.source === 'referral');
  const rewarded = async (who) =>
    (await referralGrants(who)).reduce((sum, g) => sum + Number(g.amountUsd), 0);
  const settle = () => org('POST', 'billing/referrals/settle', undefined, null);
  const codeOf = async (who) => (await who.cust('GET', 'wallet/referral')).body.code;

  await scenario(
    '35.5 a referral earns only after the referred organization really tops up past the threshold',
    async () => {
      await billing({ referral: TERMS });
      const referrer = await customer('referrer');
      const referred = await customer('referred');
      const summary = (await referrer.cust('GET', 'wallet/referral')).body;
      assert.match(summary.link, new RegExp(`signup\\?ref=${summary.code}$`));
      await referred.cust('POST', 'wallet/referral/claim', { code: summary.code }, null);

      // Gift credit is not a payment.
      await adjust(referred.id, '10', 's6 gift is not a payment');
      await settle();
      assert.equal(await rewarded(referrer), 0);
      // A real payment below the threshold (USD 5) earns nothing yet.
      const small = await pay(referred, { provider: 'stripe', amountUsd: '4' }, { result: 'OK' });
      assert.equal(small.status, 'succeeded');
      await settle();
      assert.equal(await rewarded(referrer), 0);
      // Past the threshold: 10% of everything paid (4 + 2).
      const more = await pay(referred, { provider: 'zibal', amountUsd: '2' }, { result: 'OK' });
      assert.equal(more.status, 'succeeded');
      await settle();
      assert.equal(await rewarded(referrer), 0.6);
      const [grant] = await referralGrants(referrer);
      assert.equal(grant.source, 'referral');
      // Settling again with nothing new changes nothing.
      await settle();
      assert.equal(await rewarded(referrer), 0.6);
      const posted = await sql(
        `SELECT kind FROM wallet_transactions WHERE idempotency_key LIKE 'referral:%' AND metadata::text LIKE '%${grant.id}%'`,
      );
      assert.ok(posted === '' || posted.split('\n').every((k) => k === 'gift'), posted);
      const operatorView = (await org('GET', 'billing/referrals')).body;
      const row = (operatorView.items ?? operatorView).find(
        (r) => r.referredOrganizationId === referred.id || r.referred?.id === referred.id,
      );
      assert.ok(row, 'the operator sees the referral');
    },
  );

  await scenario(
    '35.5 abuse: claiming your own code is refused and an unverified account earns nothing until verified',
    async () => {
      await billing({ referral: TERMS });
      const referrer = await customer('self-referrer');
      const code = await codeOf(referrer);
      const own = await referrer.cust('POST', 'wallet/referral/claim', { code }, null);
      assert.ok(own.response.status >= 400 && own.response.status < 500, own.text);
      assert.equal(
        await sql(
          `SELECT count(*) > 0 FROM audit_logs WHERE organization_id = '${referrer.id}' AND action = 'billing.referral_refused'`,
        ),
        't',
      );

      const unverified = await customer('unverified', { verify: false });
      const claim = await unverified.cust('POST', 'wallet/referral/claim', { code }, null);
      assert.ok(claim.response.status < 300, claim.text);
      const paid = await pay(unverified, { provider: 'stripe', amountUsd: '6' }, { result: 'OK' });
      assert.equal(paid.status, 'succeeded');
      await settle();
      assert.equal(await rewarded(referrer), 0, 'nothing while the referred owner is unverified');
      await unverified.verify();
      await settle();
      assert.equal(await rewarded(referrer), 0.6, 'the reward arrives once verified');
    },
  );

  await scenario(
    '35.5 a coupon lowers what is paid, not what is credited; its cap holds for the next customer',
    async () => {
      const code = `S6-${TAG}`.toUpperCase();
      await org(
        'POST',
        'billing/coupons',
        { code, kind: 'percent', percent: '25', maxRedemptions: 1, perOrganization: 1 },
        201,
      );
      const first = await customer('coupon-a');
      const quote = (
        await first.cust('GET', `wallet/coupons/check?code=${code.toLowerCase()}&amountUsd=20`)
      ).body;
      assert.equal(Number(quote.discountUsd), 5);
      assert.equal(Number(quote.payUsd), 15);
      const paid = await pay(
        first,
        { provider: 'stripe', amountUsd: '20', couponCode: code },
        { result: 'OK' },
      );
      assert.equal(paid.status, 'succeeded');
      assert.equal(Number(paid.payment.amountUsd), 15, JSON.stringify(paid.payment));
      assert.equal(Number(paid.payment.discountUsd), 5);
      assert.equal(await first.balance(), 20);
      const couponGrant = (await first.cust('GET', 'wallet/grants')).body.find(
        (g) => g.source === 'coupon',
      );
      assert.equal(Number(couponGrant.amountUsd), 5, 'the discount is credit, not money');
      // A refund of that payment can return at most what was paid.
      const refundQuote = (
        await first.cust('GET', `wallet/payments/${paid.paymentId}/refund-quote`)
      ).body;
      assert.ok(Number(refundQuote.refundableUsd) <= 15, JSON.stringify(refundQuote));

      // The one use is gone: the next customer gets no discount.
      const second = await customer('coupon-b');
      const used = await second.cust(
        'GET',
        `wallet/coupons/check?code=${code}&amountUsd=20`,
        undefined,
        null,
      );
      assert.equal(used.response.status, 422, used.text);
      await second.cust(
        'POST',
        'wallet/payments',
        { provider: 'stripe', amountUsd: '20', couponCode: code },
        422,
      );
    },
  );
}
