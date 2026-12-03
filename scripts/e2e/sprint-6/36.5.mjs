/**
 * Card 36.5: the cost of a request in the answer and by lookup. The cost the gateway returns (in
 * `usage` of a JSON answer, in the last chunk of a stream, and from `GET /v1/requests/:id`) is the
 * charge in the request log and the debit in the customer's wallet, digit for digit.
 */
import assert from 'node:assert/strict';

import { request, urls } from '../harness.mjs';

export async function register({
  scenario,
  customer,
  adjust,
  publicModel,
  ask,
  logged,
  usageDebit,
}) {
  let setup;
  /** One prepaid customer with credit and a key, and a public model priced by tokens. */
  async function prepared() {
    if (setup) return setup;
    const { slug } = await publicModel('cost', {
      pricing: { inputPerMTok: '1234.5', outputPerMTok: '2345.6' },
      sale: { multiplier: '1.7' },
    });
    const who = await customer('cost');
    await adjust(who.id, '5');
    const key = await who.key('cost');
    setup = { slug, who, key };
    return setup;
  }

  const lookup = (key, id) =>
    request(`${urls.gateway}/v1/requests/${id}`, {
      headers: { authorization: `Bearer ${key}` },
    });

  await scenario(
    '36.5 the cost in a JSON answer equals the request log charge, the wallet debit and the lookup',
    async () => {
      const { slug, who, key } = await prepared();
      const answer = await ask(key.key, slug, {
        words: 40,
        headers: { 'x-dirouter-cost': 'true' },
      });
      assert.equal(answer.response.status, 200, answer.text);
      const id = answer.response.headers.get('x-request-id');
      assert.match(id ?? '', /^req_/);
      const { cost_usd: costUsd, cost } = answer.body.usage;
      assert.match(costUsd, /^\d+\.\d{8}$/);
      assert.ok(Number(costUsd) > 0, costUsd);
      assert.equal(cost, Number(costUsd));

      const row = await logged(id);
      assert.equal(row.charge, costUsd, 'request_log.charge_usd');
      assert.equal(await usageDebit(who.id, id), `-${costUsd}`, 'the wallet debit');
      const found = await lookup(key.key, id);
      assert.equal(found.response.status, 200, found.text);
      assert.equal(found.body.id, id);
      assert.equal(found.body.cost_usd, costUsd);
      assert.equal(found.body.model, slug);
      assert.equal(found.body.usage.input_tokens, row.input);
      assert.equal(found.body.usage.output_tokens, row.output);
      // The control plane returns the same figure to a member of the organization.
      assert.equal((await who.cust('GET', `requests/${id}`)).body.cost_usd, costUsd);

      // `usage.include` in the body is the OpenRouter way to ask; without an opt-in nothing changes.
      const included = await ask(key.key, slug, { extra: { usage: { include: true } } });
      assert.equal(included.response.status, 200, included.text);
      const includedId = included.response.headers.get('x-request-id');
      assert.equal(
        (await logged(includedId)).charge,
        included.body.usage.cost_usd,
        'usage.include',
      );
      const plain = await ask(key.key, slug);
      assert.equal(plain.response.status, 200, plain.text);
      assert.equal(plain.body.usage.cost_usd, undefined);
      assert.ok(plain.response.headers.get('x-request-id'));
    },
  );

  await scenario(
    '36.5 the cost in the last chunk of a stream equals the ledger row; another key cannot look it up',
    async () => {
      const { slug, who, key } = await prepared();
      const streamed = await ask(key.key, slug, {
        words: 25,
        headers: { 'x-dirouter-cost': 'true' },
        extra: { stream: true },
      });
      assert.equal(streamed.response.status, 200, streamed.text);
      const id = streamed.response.headers.get('x-request-id');
      const chunks = streamed.text
        .split('\n')
        .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
        .map((line) => JSON.parse(line.slice(6)));
      const last = chunks.at(-1);
      assert.deepEqual(last.choices, []);
      const costUsd = last.usage.cost_usd;
      assert.ok(Number(costUsd) > 0, JSON.stringify(last));
      assert.equal((await logged(id)).charge, costUsd);
      assert.equal(await usageDebit(who.id, id), `-${costUsd}`);

      // A key of another organization gets 404 for this id, as for an unknown one.
      const other = await customer('cost-other');
      const otherKey = await other.key('cost-other');
      assert.equal((await lookup(otherKey.key, id)).response.status, 404);
      assert.equal((await lookup(key.key, 'req_does_not_exist')).response.status, 404);
    },
  );
}
