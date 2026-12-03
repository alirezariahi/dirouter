/**
 * Card 35.8: customer BYOK. A request served by the customer's own provider key takes only the
 * operator's fee from the wallet; with fallback off a failing customer key is the answer and the
 * platform's credential is never called; one customer's key is never used for another customer.
 * The mock provider counts requests per API key, which shows whose key reached it.
 */
import assert from 'node:assert/strict';

import { published } from '../harness.mjs';

const UNITS = 100_000_000n;
const units = (usd) => {
  const [whole, frac = ''] = usd.replace('-', '').split('.');
  return BigInt(whole) * UNITS + BigInt(frac.padEnd(8, '0').slice(0, 8));
};
const usd = (u) => `${String(u / UNITS)}.${String(u % UNITS).padStart(8, '0')}`;
/** feePercent of an amount, rounded half up at 8 decimals (as the gateway does). */
const fee = (amount, percent) => usd((units(amount) * BigInt(percent) + 50n) / 100n);

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  customer,
  adjust,
  publicModel,
  ask,
  logged,
  usageDebit,
  mockStats,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const before = (await org('GET', 'billing/byok')).body;
    cleanups.push(() =>
      org('PUT', 'billing/byok', { enabled: before.enabled, feePercent: before.feePercent }, null),
    );
    await published(() => org('PUT', 'billing/byok', { enabled: true, feePercent: '10' }));
    const platform = await publicModel('byok', {
      pricing: { inputPerMTok: '1000', outputPerMTok: '2000' },
      sale: { multiplier: '2' },
    });
    const owner = await customer('byok-owner');
    const other = await customer('byok-other');
    await adjust(owner.id, '5');
    await adjust(other.id, '5');
    const offer = (await owner.cust('GET', 'byok')).body;
    assert.equal(offer.enabled, true);
    assert.ok(
      offer.providers.some((p) => p.id === platform.provider.id),
      `the platform provider is on offer: ${JSON.stringify(offer.providers)}`,
    );
    const ownerSecret = `s6-byok-customer-${TAG}`;
    const byokKey = (
      await published(() =>
        owner.cust(
          'POST',
          'byok/keys',
          { providerId: platform.provider.id, secret: ownerSecret, name: 'own key' },
          201,
        ),
      )
    ).body;
    assert.equal(byokKey.fallback, false);
    assert.ok(!JSON.stringify(byokKey).includes(ownerSecret), 'the secret is never returned');
    setup = {
      platform,
      owner,
      other,
      ownerSecret,
      byokKey,
      ownerKey: await owner.key('byok'),
      otherKey: await other.key('byok'),
    };
    return setup;
  }
  const hits = async (secret) => (await mockStats()).byKey[`Bearer ${secret}`] ?? 0;

  await scenario(
    '35.8 a request on the customer own key takes only the fee from the wallet; another customer stays on the platform key',
    async () => {
      const { platform, owner, other, ownerSecret, ownerKey, otherKey } = await prepared();
      const [ownBefore, platformBefore] = [await hits(ownerSecret), await hits(platform.secret)];

      // The customer without a key: the platform's credential, the full sale price.
      const full = await ask(otherKey.key, platform.slug, { words: 30 });
      assert.equal(full.response.status, 200, full.text);
      assert.equal(full.response.headers.get('x-dirouter-byok'), null);
      const fullRow = await logged(full.response.headers.get('x-request-id'));
      assert.ok(Number(fullRow.charge) > 0);
      assert.equal(fullRow.byok, '');
      assert.equal(await hits(platform.secret), platformBefore + 1);
      assert.equal(await hits(ownerSecret), ownBefore, "another customer's key is never used");

      // The owner of a key: the same request runs on its key and is charged the fee only.
      const own = await ask(ownerKey.key, platform.slug, { words: 30 });
      assert.equal(own.response.status, 200, own.text);
      assert.equal(own.response.headers.get('x-dirouter-byok'), 'true');
      const ownId = own.response.headers.get('x-request-id');
      const ownRow = await logged(ownId);
      assert.equal(ownRow.input, fullRow.input);
      assert.equal(ownRow.output, fullRow.output);
      assert.equal(Number(ownRow.cost), 0, 'the platform bought nothing');
      assert.equal(ownRow.charge, fee(fullRow.charge, 10), `10% of ${fullRow.charge}`);
      assert.equal(ownRow.byok, setup.byokKey.id, 'request_log.byok_key_id');
      assert.equal(await usageDebit(owner.id, ownId), `-${ownRow.charge}`);
      assert.equal(await hits(ownerSecret), ownBefore + 1);
      assert.equal(
        await hits(platform.secret),
        platformBefore + 1,
        'the platform key was not used',
      );

      // Usage shows the BYOK part on its own.
      const usage = (await owner.cust('GET', 'usage')).body;
      assert.ok(usage.byok.requests >= 1, JSON.stringify(usage.byok));
      assert.ok(Number(usage.byok.feeUsd) >= Number(ownRow.charge));

      // Isolation again, after the owner's traffic: the other customer still uses the platform.
      const again = await ask(otherKey.key, platform.slug);
      assert.equal(again.response.status, 200, again.text);
      assert.equal(again.response.headers.get('x-dirouter-byok'), null);
      assert.equal(await hits(ownerSecret), ownBefore + 1);
      assert.ok((await other.cust('GET', 'byok')).body.keys.length === 0);
      // Nor can it reach the owner's key through the API.
      await other.cust('PATCH', `byok/keys/${setup.byokKey.id}`, { enabled: false }, 404);
    },
  );

  await scenario(
    '35.8 with fallback off a failing customer key is the answer and the platform key is not called; with fallback on the platform serves at full price',
    async () => {
      const { platform, owner, ownerKey, byokKey } = await prepared();
      const broken = `mock:status=503,${TAG}`;
      await published(() => owner.cust('PATCH', `byok/keys/${byokKey.id}`, { secret: broken }));
      cleanups.push(() =>
        owner.cust('PATCH', `byok/keys/${byokKey.id}`, { secret: setup.ownerSecret }, null),
      );
      const platformBefore = await hits(platform.secret);
      const brokenBefore = await hits(broken);
      const balanceBefore = await owner.balance();

      const failed = await ask(ownerKey.key, platform.slug);
      assert.ok(failed.response.status >= 500, `${String(failed.response.status)} ${failed.text}`);
      assert.ok((await hits(broken)) > brokenBefore, 'the customer key was tried');
      assert.equal(await hits(platform.secret), platformBefore, 'no platform credential was used');
      assert.equal(await owner.balance(), balanceBefore);

      await published(() => owner.cust('PATCH', `byok/keys/${byokKey.id}`, { fallback: true }));
      const fellBack = await ask(ownerKey.key, platform.slug, { words: 30 });
      assert.equal(fellBack.response.status, 200, fellBack.text);
      assert.equal(fellBack.response.headers.get('x-dirouter-byok'), null);
      assert.equal(await hits(platform.secret), platformBefore + 1);
      const row = await logged(fellBack.response.headers.get('x-request-id'));
      assert.ok(Number(row.cost) > 0, 'a fallback is an ordinary platform request');
      assert.equal(row.byok, '');
      assert.equal(
        await usageDebit(owner.id, fellBack.response.headers.get('x-request-id')),
        `-${row.charge}`,
      );
      await published(() => owner.cust('PATCH', `byok/keys/${byokKey.id}`, { fallback: false }));
    },
  );
}
