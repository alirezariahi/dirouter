/**
 * Card 35.4: the Zibal, NextPay and Vandar gateways against their simulators in the mock
 * provider. Each one tops a wallet up end to end; a callback that arrives again (reloaded by the
 * payer, sent twice by the gateway, replayed at once) credits once; a forged "OK" for a cancelled
 * payment credits nothing; when the chosen gateway is down another rial gateway takes the payment.
 */
import assert from 'node:assert/strict';

import { request, sql, urls } from '../harness.mjs';

const IRANIAN = ['zibal', 'nextpay', 'vandar'];

export async function register({
  scenario,
  cleanups,
  customer,
  pay,
  follow,
  ledgerTransaction,
  walletEntry,
}) {
  const outage = (provider, down) =>
    request(
      `${urls.mock}/__payments/outage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, down }),
      },
      200,
    );
  /** How many ledger transactions a payment produced, and what reached the wallet. */
  const credited = async (who, paymentId) => ({
    transactions: Number(
      await sql(
        `SELECT count(*) FROM wallet_transactions WHERE idempotency_key = 'payment:${paymentId}'`,
      ),
    ),
    amount: await walletEntry(who.id, `payment:${paymentId}`),
  });

  for (const provider of IRANIAN) {
    await scenario(
      `35.4 ${provider}: a top-up is credited once although its callback arrives four times`,
      async () => {
        const who = await customer(`gw-${provider}`);
        const options = (await who.cust('GET', 'wallet/payment-options')).body;
        assert.ok(options.providers.includes(provider), JSON.stringify(options));
        const paid = await pay(who, { provider, amountUsd: '3' }, { result: 'OK' });
        assert.equal(paid.provider, provider, JSON.stringify(paid));
        assert.equal(paid.status, 'succeeded', paid.landing?.toString());
        assert.equal(paid.payment.status, 'succeeded');
        // The gateway charges rials (tomans at NextPay) at the rate in force: 1,000,000 IRR per USD.
        assert.equal(Number(paid.payment.exchangeRate), 1_000_000);
        // The same callback three more times at once, then once more.
        await Promise.all([1, 2, 3].map(() => fetch(paid.callback, { redirect: 'manual' })));
        await fetch(paid.callback, { redirect: 'manual' });
        assert.deepEqual(await credited(who, paid.paymentId), {
          transactions: 1,
          amount: '3.00000000',
        });
        assert.equal((await ledgerTransaction(`payment:${paid.paymentId}`)).kind, 'topup');
        assert.equal(await who.balance(), 3);
      },
    );
  }

  await scenario(
    '35.4 a payment cancelled at the gateway is not credited, not even by a forged OK callback',
    async () => {
      const who = await customer('gw-forged');
      for (const provider of IRANIAN) {
        const cancelled = await pay(who, { provider, amountUsd: '2' }, { result: 'NOK' });
        assert.equal(cancelled.status, 'failed', `${provider}: ${String(cancelled.landing)}`);
        const forged = cancelled.callback
          .replace('success=0', 'success=1')
          .replace('status=3', 'status=2')
          .replace('payment_status=FAILED', 'payment_status=OK');
        await fetch(forged, { redirect: 'manual' });
        const row = (await who.cust('GET', `wallet/payments/${cancelled.paymentId}`)).body;
        assert.notEqual(row.status, 'succeeded', provider);
        assert.deepEqual(await credited(who, cancelled.paymentId), {
          transactions: 0,
          amount: '',
        });
      }
      assert.equal(await who.balance(), 0);
    },
  );

  await scenario(
    '35.4 when the chosen gateway is down another rial gateway takes the payment; without fallback the answer is 503',
    async () => {
      const who = await customer('gw-fallback');
      cleanups.push(() => outage('zibal', false));
      await outage('zibal', true);
      try {
        const started = (
          await who.cust('POST', 'wallet/payments', { provider: 'zibal', amountUsd: '2' }, 201)
        ).body;
        assert.equal(started.fallbackFrom, 'zibal');
        assert.notEqual(started.provider, 'zibal');
        assert.notEqual(started.provider, 'stripe', 'a rial payment never falls back to Stripe');
        const run = await follow(started.redirectUrl);
        assert.equal(run.status, 'succeeded');
        assert.equal((await credited(who, started.paymentId)).amount, '2.00000000');
        // The attempt at the gateway that was down is on record as failed.
        const payments = (await who.cust('GET', 'wallet/payments')).body;
        const list = payments.items ?? payments;
        assert.ok(
          list.some((p) => p.provider === 'zibal' && p.status === 'failed'),
          JSON.stringify(list.map((p) => [p.provider, p.status])),
        );
        await who.cust(
          'POST',
          'wallet/payments',
          { provider: 'zibal', amountUsd: '2', fallback: false },
          503,
        );
      } finally {
        await outage('zibal', false);
      }
      assert.equal(await who.balance(), 2);
    },
  );
}
