/**
 * Card 35.7: refunds and plan-change proration. A refund can never exceed the unspent credit (nor
 * what the payment brought in); a completed refund goes back through the gateway, leaves the
 * wallet in one balanced posting and gets a credit note. Changing plan in the middle of a period
 * charges the prorated difference. "The middle of a period" needs time to pass: the scenario
 * moves the new subscription's period 15 days into the past in PostgreSQL (the only hook there
 * is) and checks the figures of the documented example.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { request, sql, urls } from '../harness.mjs';

const near = (actual, expected, what, tolerance = 0.0001) =>
  assert.ok(
    Math.abs(Number(actual) - expected) <= tolerance,
    `${what}: ${String(actual)} is not ${String(expected)}`,
  );

export async function register({
  scenario,
  cleanups,
  org,
  customer,
  adjust,
  pay,
  publicModel,
  ask,
  usageDebit,
  ledgerTransaction,
  walletEntry,
}) {
  await scenario(
    '35.7 a refund larger than the unspent credit is refused; the rest goes back through the gateway with a credit note',
    async () => {
      const { slug } = await publicModel('refund', { sale: { perRequestUsd: '1' } });
      const who = await customer('refund');
      const paid = await pay(who, { provider: 'stripe', amountUsd: '5' }, { result: 'OK' });
      assert.equal(paid.status, 'succeeded');
      const key = await who.key('refund');
      const used = await ask(key.key, slug);
      assert.equal(used.response.status, 200, used.text);
      await usageDebit(who.id, used.response.headers.get('x-request-id'));
      assert.equal(await who.balance(), 4);

      const quote = (await who.cust('GET', `wallet/payments/${paid.paymentId}/refund-quote`)).body;
      assert.equal(Number(quote.paidUsd), 5);
      assert.equal(Number(quote.refundableUsd), 4, 'only the unspent credit');
      assert.equal(quote.requestable, true);
      // More than the unspent credit: refused, by the customer and by the operator alike.
      const tooMuch = await who.cust(
        'POST',
        'wallet/refunds',
        { paymentId: paid.paymentId, amountUsd: '4.5', reason: 'too much' },
        null,
      );
      assert.equal(tooMuch.response.status, 422, tooMuch.text);
      const operatorTooMuch = await org(
        'POST',
        'billing/refunds',
        { paymentId: paid.paymentId, amountUsd: '4.01', reason: 'too much' },
        null,
      );
      assert.equal(operatorTooMuch.response.status, 422, operatorTooMuch.text);
      assert.equal(await who.balance(), 4);

      // The customer asks for 3; outside the automatic window it waits for the operator.
      const asked = (
        await who.cust(
          'POST',
          'wallet/refunds',
          { paymentId: paid.paymentId, amountUsd: '3', reason: 's6 refund' },
          201,
        )
      ).body;
      assert.equal(asked.status, 'pending');
      const approved = (await org('POST', `billing/refunds/${asked.id}/approve`, {}, null)).body;
      assert.equal(approved.status, 'succeeded', JSON.stringify(approved));
      assert.equal(await who.balance(), 1);
      const posted = await ledgerTransaction(`refund:${asked.id}`);
      assert.equal(posted.kind, 'refund');
      assert.equal(await walletEntry(who.id, `refund:${asked.id}`), '-3.00000000');
      const notes = (await who.cust('GET', 'wallet/credit-notes')).body;
      const note = (notes.items ?? notes).find((n) => n.refundId === asked.id);
      assert.ok(note, JSON.stringify(notes));
      assert.match(note.number, /^CN-\d{4}-\d{6}$/);
      // The fake Stripe returned the money once.
      const stripe = (await request(`${urls.mock}/__payments`, {}, 200)).body;
      assert.ok(
        Object.keys(stripe.stripeRefunded ?? {}).length > 0,
        JSON.stringify(stripe.stripeRefunded),
      );

      // Spent and refunded credit cannot go back again: 1 left, of which nothing beyond it.
      const after = (await who.cust('GET', `wallet/payments/${paid.paymentId}/refund-quote`)).body;
      assert.equal(Number(after.refundedUsd), 3);
      assert.equal(Number(after.refundableUsd), 1);
      await org(
        'POST',
        'billing/refunds',
        { paymentId: paid.paymentId, amountUsd: '1.5', reason: 'beyond' },
        422,
      );
    },
  );

  await scenario(
    '35.7 changing plan in the middle of a period charges the prorated difference',
    async () => {
      const plan = async (name, priceUsd, includedUsd) => {
        const created = (
          await org(
            'POST',
            'billing/plans',
            { name: `s6 ${name} ${randomUUID().slice(0, 6)}`, priceUsd, includedUsd },
            201,
          )
        ).body;
        cleanups.push(() => org('PATCH', `billing/plans/${created.id}`, { active: false }, null));
        return created;
      };
      const basic = await plan('basic', '30', '40');
      const pro = await plan('pro', '90', '120');
      const who = await customer('proration');
      await adjust(who.id, '100');
      cleanups.push(() => who.cust('DELETE', 'wallet/subscription', undefined, null));
      await who.cust('POST', 'wallet/subscription', { planId: basic.id }, 201);
      assert.equal(await who.balance(), 70);

      // Fifteen of thirty days are gone.
      await sql(`UPDATE subscriptions
        SET period_start = now() - interval '15 days', period_end = now() + interval '15 days'
        WHERE organization_id = '${who.id}'`);
      const quote = (await who.cust('GET', `wallet/subscription/change-quote?planId=${pro.id}`))
        .body;
      near(quote.creditUsd, 15, 'credit for the rest of basic');
      near(quote.chargeUsd, 45, 'charge for the rest of pro');
      near(quote.netUsd, 30, 'net');
      near(quote.allowanceUsd, 60, 'pro allowance for the rest of the period');

      const before = await who.balance();
      const changed = (await who.cust('POST', 'wallet/subscription', { planId: pro.id }, null))
        .body;
      const proration = changed.proration;
      assert.ok(proration, JSON.stringify(changed));
      near(proration.netUsd, 30, 'net of the change');
      assert.equal(
        Number((Number(proration.chargeUsd) - Number(proration.creditUsd)).toFixed(8)),
        Number(proration.netUsd),
      );
      const after = await who.balance();
      assert.equal(Number((before - after).toFixed(8)), Number(proration.netUsd));
      const kinds = await sql(`SELECT t.kind FROM wallet_transactions t
        JOIN wallet_entries e ON e.transaction_id = t.id
        JOIN wallets w ON w.id = e.wallet_id AND w.organization_id = '${who.id}'
        ORDER BY t.created_at DESC LIMIT 1`);
      assert.equal(kinds, 'plan');
      const current = (await who.cust('GET', 'wallet/subscription')).body;
      assert.equal(current.plan.id, pro.id);
      near(proration.allowanceUsd, 60, 'allowance of the change');
      near(current.remainingUsd, Number(proration.allowanceUsd), 'what is left of the allowance');
    },
  );
}
