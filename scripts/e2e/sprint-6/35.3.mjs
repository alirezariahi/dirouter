/**
 * Card 35.3: toman prices and the automatic exchange rate. A toman top-up is credited at the rate
 * of that moment, which is recorded on the payment, in its ledger transaction and on the invoice;
 * when the rate source goes down, the last valid rate stays in force and, once it is older than
 * the stale limit, is used with a warning. The rate source is the mock provider's `/fx/latest`
 * (FX_RATE_URL in compose.dev.yaml), steered with `PUT /__fx`.
 */
import assert from 'node:assert/strict';

import { request, sleep, urls } from '../harness.mjs';

const SOURCE_RATE = 1_050_000;
/** With a 2% margin: 1,050,000 × 1.02. */
const RATE = 1_071_000;

export async function register({
  scenario,
  cleanups,
  org,
  billing,
  customer,
  pay,
  ledgerTransaction,
}) {
  const fx = (body) =>
    request(
      `${urls.mock}/__fx`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      200,
    );
  const manual = { source: 'manual', marginPercent: '0', staleAfterMinutes: 120 };
  cleanups.push(() => fx({ down: false, garbage: false, rate: SOURCE_RATE }));
  cleanups.push(() => billing({ fx: manual }));

  /** Switches to the automatic rate with a 2% margin and reads the source once. */
  async function automatic(staleAfterMinutes = 120) {
    await fx({ down: false, garbage: false, rate: SOURCE_RATE });
    await billing({ fx: { source: 'auto', marginPercent: '2', staleAfterMinutes } });
    await org('POST', 'billing/fx-rate/refresh', undefined, null);
    const state = (await org('GET', 'billing/fx-rate')).body;
    assert.equal(Number(state.rate.irrPerUsd), RATE, JSON.stringify(state));
    assert.equal(state.rate.baseRate, `${String(SOURCE_RATE)}.00000000`);
    return state;
  }

  await scenario(
    '35.3 a toman top-up is credited at the rate of the moment, recorded in the ledger and listed on the invoice',
    async () => {
      try {
        const state = await automatic();
        assert.equal(state.warning, null);
        const who = await customer('toman');
        await who.cust('PUT', 'wallet/currency', { displayCurrency: 'IRT' });
        assert.equal((await who.cust('GET', 'wallet/currency')).body.displayCurrency, 'IRT');
        const publicRate = (await request(`${urls.admin}/api/v1/portal/fx-rate`, {}, 200)).body;
        assert.ok(JSON.stringify(publicRate).includes(String(RATE)), JSON.stringify(publicRate));

        // 535,500 tomans = 5,355,000 rials = exactly 5 USD at 1,071,000 rials per dollar.
        const paid = await pay(
          who,
          { provider: 'zibal', amount: '535500', currency: 'IRT' },
          { result: 'OK' },
        );
        assert.equal(paid.status, 'succeeded');
        assert.equal(paid.payment.amountMinor, '5355000');
        assert.equal(Number(paid.payment.exchangeRate), RATE);
        assert.equal(paid.payment.rateStale, false);
        assert.equal(await who.balance(), 5);
        const posted = await ledgerTransaction(`payment:${paid.paymentId}`);
        assert.equal(Number(posted.metadata.exchangeRate), RATE, JSON.stringify(posted.metadata));

        // A later rate leaves the recorded top-up alone.
        await fx({ rate: SOURCE_RATE + 50_000 });
        await org('POST', 'billing/fx-rate/refresh', undefined, null);
        const again = (await who.cust('GET', `wallet/payments/${paid.paymentId}`)).body;
        assert.equal(Number(again.exchangeRate), RATE);

        // The month's invoice lists the top-up with its own rate.
        const preview = (await who.cust('GET', 'invoices/preview')).body;
        const topup = (preview.topups ?? []).find((t) => t.paymentId === paid.paymentId);
        assert.ok(topup, `the top-up on the invoice: ${JSON.stringify(preview.topups)}`);
        assert.equal(Number(topup.exchangeRate), RATE);
        assert.equal(Number(topup.creditUsd ?? topup.amountUsd), 5);
      } finally {
        await billing({ fx: manual });
      }
    },
  );

  await scenario(
    '35.3 with the rate source down the last valid rate stays in force and, once stale, is used with a warning',
    async () => {
      try {
        await automatic(1);
        await fx({ down: true });
        const refused = await org('POST', 'billing/fx-rate/refresh', undefined, null);
        assert.notEqual(refused.response.status, 500, refused.text);
        let state = (await org('GET', 'billing/fx-rate')).body;
        assert.equal(Number(state.rate.irrPerUsd), RATE, 'the last valid rate is still in force');
        assert.ok(state.lastError, JSON.stringify(state));
        // Nonsense from the source is refused the same way.
        await fx({ down: false, garbage: true });
        await org('POST', 'billing/fx-rate/refresh', undefined, null);
        await fx({ down: true, garbage: false });
        assert.equal(Number((await org('GET', 'billing/fx-rate')).body.rate.irrPerUsd), RATE);

        // The stale limit is one minute here; the rate was read just before.
        await sleep(Math.max(0, Date.parse(state.rate.fetchedAt) + 62_000 - Date.now()));
        state = (await org('GET', 'billing/fx-rate')).body;
        assert.ok(state.warning, `a warning once stale: ${JSON.stringify(state)}`);
        assert.equal(state.rate.stale, true);
        assert.equal(Number(state.rate.irrPerUsd), RATE);

        const who = await customer('toman-stale');
        const paid = await pay(
          who,
          { provider: 'zibal', amount: '107100', currency: 'IRT' },
          { result: 'OK' },
        );
        assert.equal(paid.status, 'succeeded');
        assert.equal(Number(paid.payment.exchangeRate), RATE);
        assert.equal(paid.payment.rateStale, true);
        assert.equal(await who.balance(), 1);
        const posted = await ledgerTransaction(`payment:${paid.paymentId}`);
        assert.equal(posted.metadata.rateStale, true, JSON.stringify(posted.metadata));
      } finally {
        await fx({ down: false, garbage: false, rate: SOURCE_RATE });
        await billing({ fx: manual });
      }
    },
  );
}
