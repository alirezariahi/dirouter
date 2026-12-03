/**
 * Card 37.1: the money flows of sprint 6 end to end, as one customer lives them: sign-up with an
 * SMS code, a toman top-up, a package, usage, credit that expires, a referral, BYOK and a refund.
 * The runner checks the ledger audit after each scenario and once more after the whole run. Every
 * scenario sets up what it needs itself (the shared customer and model are made on first use), so
 * any one of them runs alone: `node scripts/e2e/sprint-6.mjs "37.1 journey: refund"`.
 */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';

import { adminClient, published, request, sleep, urls, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  PORTAL_URL,
  CAPTCHA,
  billing,
  customer,
  pay,
  publicModel,
  ask,
  logged,
  usageDebit,
  ledgerTransaction,
  walletEntry,
  skip,
}) {
  let journeyCustomer;
  let journeyModel;
  let journeyKey;
  let tomanTopup;
  const journey = async () => (journeyCustomer ??= await customer('journey'));
  const model = async () =>
    (journeyModel ??= await publicModel('journey', {
      pricing: { inputPerMTok: '1000', outputPerMTok: '2000' },
      sale: { multiplier: '2' },
    }));
  const key = async () => (journeyKey ??= await (await journey()).key('journey'));
  /** 300,000 tomans through Zibal at the manual rate of 1,000,000 rials: USD 3. */
  async function topup() {
    if (tomanTopup) return tomanTopup;
    const who = await journey();
    const paid = await pay(
      who,
      { provider: 'zibal', amount: '300000', currency: 'IRT' },
      { result: 'OK' },
    );
    assert.equal(paid.status, 'succeeded');
    tomanTopup = paid;
    return paid;
  }

  await scenario('37.1 journey: sign-up with a mobile number and an SMS code', async () => {
    const config = (await request(`${urls.admin}/api/v1/portal/config`, {}, 200)).body;
    if (!config.phone?.enabled)
      skip('phone sign-in is off: needs SMS_PROVIDER pointed at the mock on control-api');
    const phone = `0935${String(randomInt(0, 10_000_000)).padStart(7, '0')}`;
    const post = (path, body, expected) =>
      request(
        `${urls.admin}/api/v1/portal/${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: PORTAL_URL },
          body: JSON.stringify(body),
        },
        expected,
      );
    const started = (await post('phone/start', { phone, captchaToken: CAPTCHA }, 200)).body;
    assert.match(started.phone, /\*/, 'the number is masked in the answer');
    const code = await waitFor('the SMS code', async () => {
      const { body } = await request(`${urls.mock}/__mock/sms`, {}, 200);
      return body.messages.filter((m) => m.to.endsWith(phone.slice(-10))).at(-1)?.code;
    });
    await post('phone/verify', { challengeId: started.challengeId, code }, 422);
    const signedUp = (
      await post(
        'phone/verify',
        { challengeId: started.challengeId, code, name: 'S6 Journey Phone' },
        null,
      )
    ).body;
    assert.ok(signedUp.accessToken, JSON.stringify(signedUp));
    const user = adminClient(signedUp.accessToken);
    const me = (await user('GET', 'auth/me')).body;
    assert.equal(me.phoneVerified, true);
    const id = me.organizations[0].id;
    const wallet = (await user('GET', `orgs/${id}/wallet`)).body.wallet;
    assert.ok(wallet.id, 'a prepaid wallet');
    // A verified number counts like a verified address: the account may create keys.
    const project = (await user('GET', `orgs/${id}/projects`)).body.find(
      (p) => p.slug === 'default',
    );
    await published(() =>
      user('POST', `orgs/${id}/keys`, { name: `phone-${TAG}`, projectId: project.id }, 201),
    );
  });

  await scenario('37.1 journey: toman top-up', async () => {
    const who = await journey();
    const before = await who.balance();
    const paid = await topup();
    assert.equal(paid.payment.amountMinor, '3000000');
    assert.equal(Number(paid.payment.exchangeRate), 1_000_000);
    assert.equal(await walletEntry(who.id, `payment:${paid.paymentId}`), '3.00000000');
    assert.ok((await who.balance()) >= before);
    const preview = (await who.cust('GET', 'invoices/preview')).body;
    assert.ok((preview.topups ?? []).some((t) => t.paymentId === paid.paymentId));
  });

  await scenario('37.1 journey: package purchase', async () => {
    const who = await journey();
    const pkg = (
      await org(
        'POST',
        'billing/packages',
        { name: `s6 journey ${TAG}`, priceUsd: '2', bonusPercent: '10', validityDays: 7 },
        201,
      )
    ).body;
    cleanups.push(() => org('PATCH', `billing/packages/${pkg.id}`, { active: false }, null));
    const bought = await pay(who, { provider: 'stripe', packageId: pkg.id }, { result: 'OK' });
    assert.equal(bought.status, 'succeeded');
    assert.equal(await walletEntry(who.id, `payment:${bought.paymentId}`), '2.20000000');
    const grant = (await who.cust('GET', 'wallet/grants')).body.find(
      (g) => g.source === 'package' && g.remainingUsd === '2.20000000',
    );
    assert.ok(grant, 'the package is a grant that expires in 7 days');
    assert.ok(Date.parse(grant.expiresAt) > Date.now() + 6 * 86_400_000);
  });

  await scenario('37.1 journey: usage', async () => {
    const who = await journey();
    if ((await who.balance()) < 0.5) await topup();
    const { slug } = await model();
    const before = await who.balance();
    let spent = 0;
    for (let i = 0; i < 3; i++) {
      const res = await ask((await key()).key, slug, { words: 10 + i * 10 });
      assert.equal(res.response.status, 200, res.text);
      const id = res.response.headers.get('x-request-id');
      const row = await logged(id);
      assert.equal(Number(row.charge), Number((Number(row.cost) * 2).toFixed(8)));
      assert.equal(await usageDebit(who.id, id), `-${row.charge}`);
      spent += Number(row.charge);
    }
    assert.equal(Number((before - (await who.balance())).toFixed(8)), Number(spent.toFixed(8)));
  });

  await scenario('37.1 journey: credit that expires', async () => {
    const who = await journey();
    const expiresAt = new Date(Date.now() + 5_000);
    const gift = (
      await org(
        'POST',
        `billing/wallets/${who.id}/grants`,
        {
          amountUsd: '0.75',
          reason: 's6 journey expiring gift',
          idempotencyKey: `s6-${randomUUID()}`,
          expiresAt: expiresAt.toISOString(),
        },
        201,
      )
    ).body;
    const withGift = await who.balance();
    await sleep(Math.max(0, expiresAt.getTime() - Date.now()) + 1_000);
    await org('POST', 'billing/grants/expire', undefined, null);
    const grantId =
      gift.id ??
      (await who.cust('GET', 'wallet/grants?all=true')).body.find(
        (g) => g.expiresAt === expiresAt.toISOString(),
      ).id;
    const expiry = await ledgerTransaction(`expiry:${grantId}`);
    assert.equal(expiry.kind, 'expiry');
    const left = Number(await walletEntry(who.id, `expiry:${grantId}`));
    assert.ok(left < 0 && left >= -0.75, String(left));
    assert.equal(Number((withGift + left).toFixed(8)), await who.balance());
  });

  await scenario('37.1 journey: referral', async () => {
    const who = await journey();
    await billing({
      referral: {
        enabled: true,
        basis: 'topup',
        rewardPercent: '10',
        minTopupUsd: '5',
        maxRewardUsd: '0',
        rewardValidDays: 30,
      },
    });
    const { code } = (await who.cust('GET', 'wallet/referral')).body;
    const friend = await customer('journey-friend');
    await friend.cust('POST', 'wallet/referral/claim', { code }, null);
    const rewards = async () =>
      (await who.cust('GET', 'wallet/grants')).body.filter(
        (g) => g.source === 'referral' && g.amountUsd === '0.50000000',
      );
    const before = (await rewards()).length;
    const paid = await pay(friend, { provider: 'stripe', amountUsd: '5' }, { result: 'OK' });
    assert.equal(paid.status, 'succeeded');
    await org('POST', 'billing/referrals/settle', undefined, null);
    const after = await rewards();
    assert.equal(after.length, before + 1, 'USD 0.50: 10% of the 5 the friend paid');
    assert.ok(after.at(-1).expiresAt, 'a reward valid for 30 days');
  });

  await scenario('37.1 journey: BYOK', async () => {
    const who = await journey();
    if ((await who.balance()) < 0.5) await topup();
    const before = (await org('GET', 'billing/byok')).body;
    cleanups.push(() =>
      org('PUT', 'billing/byok', { enabled: before.enabled, feePercent: before.feePercent }, null),
    );
    await published(() => org('PUT', 'billing/byok', { enabled: true, feePercent: '5' }));
    const { provider, slug } = await model();
    const own = (
      await published(() =>
        who.cust(
          'POST',
          'byok/keys',
          { providerId: provider.id, secret: `s6-journey-own-${TAG}` },
          201,
        ),
      )
    ).body;
    cleanups.push(() => who.cust('DELETE', `byok/keys/${own.id}`, undefined, null));
    const res = await ask((await key()).key, slug, { words: 20 });
    assert.equal(res.response.status, 200, res.text);
    assert.equal(res.response.headers.get('x-dirouter-byok'), 'true');
    const id = res.response.headers.get('x-request-id');
    const row = await logged(id);
    assert.equal(Number(row.cost), 0);
    assert.equal(row.byok, own.id);
    assert.equal(await usageDebit(who.id, id), `-${row.charge}`, 'only the fee');
    await published(() => who.cust('DELETE', `byok/keys/${own.id}`, undefined, null));
  });

  await scenario('37.1 journey: refund of the toman top-up', async () => {
    const who = await journey();
    const paid = await topup();
    const quote = (await who.cust('GET', `wallet/payments/${paid.paymentId}/refund-quote`)).body;
    assert.equal(quote.method, 'manual', 'Zibal cannot refund through its API');
    const refundable = Number(quote.refundableUsd);
    if (refundable <= 0) skip(`nothing left to refund: ${JSON.stringify(quote)}`);
    const tooMuch = await org(
      'POST',
      'billing/refunds',
      { paymentId: paid.paymentId, amountUsd: (refundable + 0.01).toFixed(2), reason: 'too much' },
      null,
    );
    assert.equal(tooMuch.response.status, 422, tooMuch.text);
    const amount = Math.min(1, Math.floor(refundable * 100) / 100).toFixed(2);
    const before = await who.balance();
    const refunded = (
      await org(
        'POST',
        'billing/refunds',
        {
          paymentId: paid.paymentId,
          amountUsd: amount,
          reason: 's6 journey refund',
          payoutReference: `s6-payout-${TAG}`,
        },
        null,
      )
    ).body;
    assert.equal(refunded.status, 'succeeded', JSON.stringify(refunded));
    assert.equal(
      await walletEntry(who.id, `refund:${refunded.id}`),
      `-${Number(amount).toFixed(8)}`,
    );
    assert.equal(Number((before - (await who.balance())).toFixed(8)), Number(amount));
    const notes = (await who.cust('GET', 'wallet/credit-notes')).body;
    assert.ok((notes.items ?? notes).some((n) => n.refundId === refunded.id));
  });
}
