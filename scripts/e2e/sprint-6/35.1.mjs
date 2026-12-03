/**
 * Card 35.1: auto-recharge and the low-balance alert. When usage takes the balance to the
 * threshold, the control-api's run (once a minute) charges the card kept at the mock Stripe and
 * the top-up is in the ledger once; a declined card is emailed to the customer (Mailpit) and is
 * not retried in a loop: back-off, then a pause after the third failure in a row. The back-off is
 * 15 and 30 minutes, so the scenario moves `last_attempt_at` back in PostgreSQL to reach the next
 * attempt instead of waiting.
 */
import assert from 'node:assert/strict';

import { request, sleep, sql, urls, waitFor } from '../harness.mjs';

/** One run of the control-api is due at most a minute after the previous one. */
const RUN_WAIT_MS = 150_000;

export async function register({
  scenario,
  customer,
  pay,
  publicModel,
  ask,
  usageDebit,
  ledgerTransaction,
  walletEntry,
  mailTo,
}) {
  /** A customer with USD 5 paid by a card that Stripe keeps for auto-recharge. */
  async function withStoredCard(label) {
    const who = await customer(label);
    const paid = await pay(
      who,
      { provider: 'stripe', amountUsd: '5', saveMethod: true },
      { result: 'OK' },
    );
    assert.equal(paid.status, 'succeeded');
    const state = (await who.cust('GET', 'wallet/auto-recharge')).body;
    assert.deepEqual(
      state.storedMethods.map((m) => m.provider),
      ['stripe'],
    );
    assert.match(state.storedMethods[0].label ?? '', /4242/);
    return who;
  }
  const autoPayments = async (who) => {
    const out = await sql(
      `SELECT id || '|' || status || '|' || origin FROM payments WHERE organization_id = '${who.id}' AND origin LIKE 'auto_recharge%' ORDER BY created_at`,
    );
    return out ? out.split('\n').map((l) => l.split('|')) : [];
  };
  const row = async (who) => {
    const [failures, paused, reason] = (
      await sql(
        `SELECT consecutive_failures || '|' || (paused_at IS NOT NULL) || '|' || coalesce(last_failure_reason, '') FROM auto_recharges WHERE organization_id = '${who.id}'`,
      )
    ).split('|');
    return { failures: Number(failures), paused: paused === 'true', reason };
  };

  await scenario(
    '35.1 when usage takes the balance to the threshold the stored card is charged once and the top-up is in the ledger',
    async () => {
      const { slug } = await publicModel('recharge', { sale: { perRequestUsd: '1.5' } });
      const who = await withStoredCard('recharge');
      const saved = (
        await who.cust('PUT', 'wallet/auto-recharge', {
          enabled: true,
          thresholdUsd: '4',
          amountUsd: '3',
          provider: 'stripe',
          maxPerDay: 3,
          lowBalanceAlertUsd: '4.5',
        })
      ).body;
      assert.equal(saved.mode, 'stored_method');
      assert.equal(saved.lowBalanceAlertUsd, '4.50000000');
      // The alert threshold is an ordinary alert rule of the organization.
      assert.equal(
        await sql(
          `SELECT count(*) FROM alert_rules WHERE organization_id = '${who.id}' AND type = 'wallet_balance_low' AND enabled`,
        ),
        '1',
      );
      // Above the threshold nothing happens.
      assert.deepEqual(await autoPayments(who), []);

      const key = await who.key('recharge');
      const used = await ask(key.key, slug);
      assert.equal(used.response.status, 200, used.text);
      await usageDebit(who.id, used.response.headers.get('x-request-id'));
      assert.equal(await who.balance(), 3.5);

      const [payment] = await waitFor(
        'the auto-recharge payment',
        async () => {
          const rows = await autoPayments(who);
          return rows.some((r) => r[1] === 'SUCCEEDED') ? rows : undefined;
        },
        RUN_WAIT_MS,
      );
      assert.equal(payment[2], 'auto_recharge');
      const posted = await ledgerTransaction(`payment:${payment[0]}`);
      assert.equal(posted.kind, 'topup');
      assert.equal(posted.count, 1);
      assert.equal(await walletEntry(who.id, `payment:${payment[0]}`), '3.00000000');
      assert.equal(await who.balance(), 6.5);
      const state = (await who.cust('GET', 'wallet/auto-recharge')).body;
      assert.equal(state.attemptsToday, 1);
      assert.equal(state.consecutiveFailures, 0);
      // The mock Stripe charged the kept card off-session.
      const mock = (await request(`${urls.mock}/__payments`, {}, 200)).body;
      assert.ok(JSON.stringify(mock.stripe).length > 2);
      // The balance is above the threshold again: no second recharge.
      assert.equal((await autoPayments(who)).length, 1);
    },
  );

  await scenario(
    '35.1 a declined card is emailed to the customer and is not retried in a loop: back-off, then a pause',
    async () => {
      const who = await withStoredCard('recharge-declined');
      const customerRef = await sql(
        `SELECT customer_ref FROM stored_payment_methods WHERE organization_id = '${who.id}'`,
      );
      await request(
        `${urls.mock}/__payments/stripe/customers/${customerRef}/decline`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ declined: true }),
        },
        200,
      );
      // The balance (5) is at or below the threshold at once.
      await who.cust('PUT', 'wallet/auto-recharge', {
        enabled: true,
        thresholdUsd: '10',
        amountUsd: '3',
        provider: 'stripe',
        maxPerDay: 10,
      });
      const failure = (n) =>
        waitFor(
          `failure ${String(n)}`,
          async () => ((await row(who)).failures >= n ? row(who) : undefined),
          RUN_WAIT_MS,
        );
      const first = await failure(1);
      assert.equal(first.paused, false);
      assert.ok(first.reason, 'the gateway reason is kept');
      const mail = await mailTo(who.email, /Auto-recharge failed/);
      assert.match(mail.Text, /tried again in 15 minutes/);
      assert.equal(await who.balance(), 5, 'nothing was credited');

      // The next attempts come after 15 and 30 minutes; the clock of the last one is moved back.
      const rewind = (minutes) =>
        sql(`UPDATE auto_recharges SET last_attempt_at = now() - interval '${String(minutes)} minutes'
          WHERE organization_id = '${who.id}'`);
      await rewind(16);
      assert.equal((await failure(2)).paused, false);
      await rewind(31);
      const third = await failure(3);
      assert.equal(third.paused, true, 'the third failure in a row pauses auto-recharge');
      await mailTo(who.email, /auto-recharge is now paused/);
      const state = (await who.cust('GET', 'wallet/auto-recharge')).body;
      assert.ok(state.pausedAt);
      assert.equal(state.attemptsToday, 3);

      // Paused means paused: however long ago the last attempt was, nothing more is tried.
      await rewind(600);
      await sleep(70_000);
      assert.equal((await row(who)).failures, 3);
      assert.equal((await who.cust('GET', 'wallet/auto-recharge')).body.attemptsToday, 3);
      assert.equal(await who.balance(), 5);
      assert.ok((await autoPayments(who)).every((p) => p[1] !== 'SUCCEEDED'));
    },
  );
}
