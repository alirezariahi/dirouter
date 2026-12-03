/**
 * Card 36.3: the provisioning API. With a management key (`drm_…`) a customer's backend creates
 * an API key with a budget, the key works on the gateway, and revoking it through the same API
 * takes it off the gateway; the management key itself is refused on every model endpoint.
 */
import assert from 'node:assert/strict';

import { adminClient, chat, request, urls, waitFor } from '../harness.mjs';

export async function register({ scenario, customer, adjust, publicModel }) {
  await scenario(
    '36.3 a management key creates a key with a budget and revokes it; the management key cannot send model requests',
    async () => {
      const { slug } = await publicModel('provisioning', { sale: { perRequestUsd: '0.01' } });
      const who = await customer('provisioning');
      await adjust(who.id, '3');
      const management = (
        await who.cust('POST', 'management-keys', { name: 'backend', expiresInDays: 1 }, 201)
      ).body;
      assert.match(management.key, /^drm_/);
      const listed = (await who.cust('GET', 'management-keys')).body;
      assert.ok(!JSON.stringify(listed).includes(management.key), 'the secret is shown once');
      const provisioning = adminClient(management.key);

      const created = (
        await provisioning(
          'POST',
          'provisioning/keys',
          {
            name: 'user-1001',
            rpm: 60,
            budgets: [{ period: 'monthly', limitUsd: '0.5' }],
          },
          201,
        )
      ).body;
      assert.match(created.key, /^dr-/);
      const read = (await provisioning('GET', `provisioning/keys/${created.id}`)).body;
      assert.equal(read.key, undefined, 'the secret is not returned again');
      assert.equal(read.budgets.length, 1);
      assert.equal(Number(read.budgets[0].limitUsd), 0.5);
      // The organization is the management key's own: the key shows up for its members too.
      assert.ok((await who.cust('GET', 'keys')).body.some((k) => k.id === created.id));

      const served = await waitFor('the gateway to accept the provisioned key', async () => {
        const res = await chat(created.key, {
          model: slug,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'provisioned' }],
        });
        return res.response.status === 200 ? res : undefined;
      });
      assert.equal(served.body.model, slug);

      const balance = (await provisioning('GET', 'provisioning/balance')).body;
      assert.equal(balance.prepaid, true);
      assert.ok(Number(balance.balanceUsd) > 2.9 && Number(balance.balanceUsd) <= 3);
      const usage = await provisioning('GET', 'provisioning/usage');
      assert.equal(usage.response.status, 200);

      const revoked = (await provisioning('DELETE', `provisioning/keys/${created.id}`)).body;
      assert.equal(revoked.state, 'revoked');
      await waitFor('the gateway to refuse the revoked key', async () => {
        const res = await chat(created.key, {
          model: slug,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'revoked' }],
        });
        return res.response.status === 401;
      });

      // The management key on the gateway: refused on every model endpoint.
      for (const path of ['/v1/chat/completions', '/v1/embeddings', '/v1/responses']) {
        const res = await request(`${urls.gateway}${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${management.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: slug,
            input: 'x',
            messages: [{ role: 'user', content: 'x' }],
          }),
        });
        assert.equal(res.response.status, 403, `${path}: ${res.text}`);
      }
      // A management key cannot create another management key.
      await provisioning('POST', `orgs/${who.id}/management-keys`, { name: 'nested' }, 403);

      // Revoked, the management key is refused at once.
      await who.cust('DELETE', `management-keys/${management.id}`, undefined, null);
      await provisioning('GET', 'provisioning/keys', undefined, 401);
    },
  );
}
