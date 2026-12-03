/**
 * Card 35.6: sale prices per request, by context tier and by expression. Above a context
 * threshold the tier's price is what the request log and the wallet ledger record; an expression
 * that does not compile, could go negative or divide by zero is refused when it is saved.
 */
import assert from 'node:assert/strict';

import { published } from '../harness.mjs';

const UNITS = 100_000_000n;
const units = (usd) => {
  const [whole, frac = ''] = usd.replace('-', '').split('.');
  return BigInt(whole) * UNITS + BigInt(frac.padEnd(8, '0').slice(0, 8));
};
const usd = (u) => `${String(u / UNITS)}.${String(u % UNITS).padStart(8, '0')}`;
const times = (amount, factor) => usd(units(amount) * BigInt(factor));

export async function register({
  scenario,
  org,
  customer,
  adjust,
  publicModel,
  ask,
  logged,
  usageDebit,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const model = await publicModel('tiers', {
      pricing: { inputPerMTok: '1000', outputPerMTok: '2000' },
      sale: { multiplier: '1' },
    });
    const who = await customer('tiers');
    await adjust(who.id, '20');
    setup = { ...model, who, key: await who.key('tiers') };
    return setup;
  }
  const patchSale = (modelId, sale, expected = 200) =>
    expected === 200
      ? published(() => org('PATCH', `models/${modelId}`, { sale }))
      : org('PATCH', `models/${modelId}`, { sale }, expected);
  /** One request; its request log row and its wallet debit. */
  async function charged(who, key, slug, words) {
    const res = await ask(key, slug, { words });
    assert.equal(res.response.status, 200, res.text);
    const id = res.response.headers.get('x-request-id');
    const row = await logged(id);
    assert.equal(await usageDebit(who.id, id), `-${row.charge}`, 'the wallet debit is the charge');
    return row;
  }

  await scenario(
    '35.6 above the context threshold the tier price is charged in the request log and the ledger; at or below it the base price',
    async () => {
      const { model, slug, who, key } = await prepared();
      const short = await charged(who, key.key, slug, 5);
      assert.equal(short.charge, short.cost, 'multiplier 1 below every tier');
      const threshold = short.input + 20;
      await patchSale(model.id, {
        multiplier: '1',
        contextTiers: [
          { aboveInputTokens: threshold, multiplier: '3' },
          { aboveInputTokens: threshold + 100_000, perRequestUsd: '9' },
        ],
      });
      const below = await charged(who, key.key, slug, 5);
      assert.ok(below.input <= threshold);
      assert.equal(below.charge, below.cost);
      const above = await charged(who, key.key, slug, 120);
      assert.ok(above.input > threshold, `${String(above.input)} > ${String(threshold)}`);
      assert.equal(above.charge, times(above.cost, 3), 'three times the cost above the threshold');

      // The preview prices a sample with the same function.
      const preview = (
        await org('POST', `models/${model.id}/sale-preview`, {
          usage: { inputTokens: above.input, outputTokens: above.output },
        })
      ).body;
      assert.equal(preview.chargeUsd, above.charge);
      assert.equal(preview.costUsd, above.cost);
      assert.notEqual(preview.contextTier, null);
      await patchSale(model.id, { contextTiers: [] });
    },
  );

  await scenario(
    '35.6 an invalid, negative or dividing-by-zero price expression is refused when saved; a valid one prices the request',
    async () => {
      const { model, slug, who, key } = await prepared();
      for (const expression of [
        'cost.usd *',
        'cost.usd - 1',
        'price.usd - cost.usd',
        'cost.usd / usage.output_tokens',
        'nonsense.value * 2',
        '"text"',
      ]) {
        const refused = await patchSale(model.id, { expression }, 422);
        assert.equal(refused.body.code, 'validation_failed', `${expression}: ${refused.text}`);
      }
      // Nothing of the refused expressions was stored.
      const stored = (await org('GET', `models/${model.id}`)).body;
      assert.ok(!stored.sale?.expression, JSON.stringify(stored.sale));

      await patchSale(model.id, { expression: 'max(cost.usd * 4, 0.000001)' });
      const priced = await charged(who, key.key, slug, 10);
      assert.equal(priced.charge, times(priced.cost, 4));
      await patchSale(model.id, { expression: null });
      const plain = await charged(who, key.key, slug, 10);
      assert.equal(plain.charge, plain.cost);
    },
  );

  await scenario('35.6 a fixed price per request ignores the tokens', async () => {
    const { model, slug, who, key } = await prepared();
    await patchSale(model.id, { perRequestUsd: '0.0123' });
    const small = await charged(who, key.key, slug, 3);
    const large = await charged(who, key.key, slug, 90);
    assert.equal(small.charge, '0.01230000');
    assert.equal(large.charge, '0.01230000');
    assert.notEqual(small.cost, large.cost);
    await patchSale(model.id, { perRequestUsd: null });
  });
}
