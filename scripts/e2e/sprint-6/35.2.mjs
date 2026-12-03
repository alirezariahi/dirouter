/**
 * Card 35.2: credit that expires and credit packages. A package limited to some models pays for
 * those models only; expired credit is never spent, and its expiry is one balanced ledger posting
 * to the `expired` system wallet, so the ledger audit stays zero-sum (checked after every
 * scenario by the runner). Expiry needs time to pass: the operator gives gift credit that expires
 * a few seconds later, and posts the expiry with `POST billing/grants/expire` instead of waiting
 * for the worker's job, which waits five minutes after the date.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { sleep, sql } from '../harness.mjs';

export async function register({
  scenario,
  org,
  TAG,
  customer,
  pay,
  publicModel,
  ask,
  logged,
  usageDebit,
  ledgerTransaction,
  walletEntry,
}) {
  let models;
  /** Two public models sold at a fixed price per request, so the arithmetic is exact. */
  async function twoModels() {
    models ??= {
      allowed: await publicModel('grant-a', { sale: { perRequestUsd: '0.01' } }),
      other: await publicModel('grant-b', { sale: { perRequestUsd: '0.01' } }),
    };
    return models;
  }
  const grants = async (who, all = false) =>
    (await who.cust('GET', `wallet/grants${all ? '?all=true' : ''}`)).body;

  await scenario(
    '35.2 a package limited to one model is bought through a gateway and pays for that model only',
    async () => {
      const { allowed, other } = await twoModels();
      const pkg = (
        await org(
          'POST',
          'billing/packages',
          {
            name: `s6 package ${TAG}`,
            priceUsd: '2',
            bonusPercent: '50',
            validityDays: 30,
            allowedModels: [allowed.model.id],
          },
          201,
        )
      ).body;
      const who = await customer('package');
      const onSale = (await who.cust('GET', 'wallet/packages')).body;
      assert.ok(
        (onSale.items ?? onSale).some((p) => p.id === pkg.id),
        `package on sale: ${JSON.stringify(onSale)}`,
      );
      const bought = await pay(who, { provider: 'stripe', packageId: pkg.id }, { result: 'OK' });
      assert.equal(bought.status, 'succeeded');
      assert.equal(bought.payment.status, 'succeeded');
      // One balanced top-up: the wallet gets price + bonus, funding pays the price, promo the bonus.
      const topup = await ledgerTransaction(`payment:${bought.paymentId}`);
      assert.equal(topup.kind, 'topup');
      assert.equal(topup.count, 1);
      assert.equal(await walletEntry(who.id, `payment:${bought.paymentId}`), '3.00000000');
      const [grant] = await grants(who);
      assert.equal(grant.source, 'package');
      assert.equal(grant.remainingUsd, '3.00000000');
      assert.deepEqual(grant.allowedModels, [allowed.model.id]);
      const wallet = await who.wallet();
      assert.equal(wallet.balanceUsd, '3.00000000');

      const key = await who.key('package');
      // The other model may not spend the package credit, and there is no plain credit.
      const refused = await ask(key.key, other.slug);
      assert.equal(refused.response.status, 402, refused.text);
      assert.equal(refused.body.error.code, 'insufficient_credit');
      // The allowed model spends it.
      const served = await ask(key.key, allowed.slug);
      assert.equal(served.response.status, 200, served.text);
      const id = served.response.headers.get('x-request-id');
      assert.equal((await logged(id)).charge, '0.01000000');
      assert.equal(await usageDebit(who.id, id), '-0.01000000');
      const usage = await ledgerTransaction(`usage:${id}`);
      assert.deepEqual(usage.metadata.grants, [{ id: grant.id, amountUsd: '0.01000000' }]);
      assert.equal((await grants(who))[0].remainingUsd, '2.99000000');
      await org('PATCH', `billing/packages/${pkg.id}`, { active: false });
    },
  );

  await scenario(
    '35.2 expired credit is never spent and its expiry is posted to the expired wallet, balanced',
    async () => {
      const { allowed } = await twoModels();
      const who = await customer('expiry');
      const expiresAt = new Date(Date.now() + 8_000);
      const gift = (
        await org(
          'POST',
          `billing/wallets/${who.id}/grants`,
          {
            amountUsd: '1',
            reason: 's6 expiring gift',
            idempotencyKey: `s6-${randomUUID()}`,
            expiresAt: expiresAt.toISOString(),
          },
          201,
        )
      ).body;
      const key = await who.key('expiry');
      const before = await ask(key.key, allowed.slug);
      assert.equal(before.response.status, 200, before.text);
      await usageDebit(who.id, before.response.headers.get('x-request-id'));
      const grantId = gift.id ?? (await grants(who))[0].id;

      await sleep(Math.max(0, expiresAt.getTime() - Date.now()) + 1_000);
      // The gateway no longer counts the credit, although the expiry is not posted yet.
      const after = await ask(key.key, allowed.slug);
      assert.equal(after.response.status, 402, after.text);
      assert.equal(await who.balance(), 0.99);

      const run = (await org('POST', 'billing/grants/expire', undefined, null)).body;
      assert.ok(run.expired >= 1, JSON.stringify(run));
      const expiry = await ledgerTransaction(`expiry:${grantId}`);
      assert.equal(expiry.kind, 'expiry');
      assert.equal(expiry.count, 1);
      assert.equal(await walletEntry(who.id, `expiry:${grantId}`), '-0.99000000');
      const legs =
        await sql(`SELECT e.amount_usd || '|' || coalesce(w.organization_id, '') || '|' || w.id
        FROM wallet_entries e JOIN wallets w ON w.id = e.wallet_id
        WHERE e.transaction_id = '${expiry.id}' ORDER BY e.amount_usd`);
      const [customerLeg, expiredLeg] = legs.split('\n').map((l) => l.split('|'));
      assert.equal(customerLeg[0], '-0.99000000');
      assert.equal(expiredLeg[0], '0.99000000');
      assert.equal(expiredLeg[2], 'wal_system_expired');
      assert.equal(await who.balance(), 0);
      const closed = (await grants(who, true)).find((g) => g.id === grantId);
      assert.equal(closed.remainingUsd, '0.00000000');
      // Posting again changes nothing.
      await org('POST', 'billing/grants/expire', undefined, null);
      assert.equal((await ledgerTransaction(`expiry:${grantId}`)).count, 1);
    },
  );
}
