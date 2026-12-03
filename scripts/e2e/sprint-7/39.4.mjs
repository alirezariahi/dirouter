/**
 * Card 39.4: platform baseline policies, monitor mode and hit statistics. A baseline the operator
 * sets applies to a customer organization, which sees it read-only and can only make it stricter;
 * a monitored policy records its hits and changes nothing; the statistics count both.
 */
import assert from 'node:assert/strict';

import { published, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  org,
  TAG,
  key,
  customer,
  adjust,
  publicModel,
  guardrail,
  ask,
  mockBody,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const term = `s7base${TAG}`;
    const baseline = await guardrail({
      baseline: true,
      type: 'keyword',
      stage: 'request',
      action: 'redact',
      message: 'Blocked by the platform baseline',
      config: { terms: [term] },
    });
    const { slug } = await publicModel('guard');
    const who = await customer('guard');
    await adjust(who.id, '5');
    const customerKey = await who.key('guard');
    setup = { term, baseline, slug, who, customerKey };
    return setup;
  }

  const statsOf = (call, policyId, scope = '') =>
    call('GET', `guardrails/stats?days=1${scope}`).then((r) =>
      r.body.policies.find((p) => p.policyId === policyId),
    );

  await scenario(
    '39.4 a platform baseline applies to a customer, read-only, and can only be made stricter',
    async () => {
      const { term, baseline, slug, who, customerKey } = await prepared();
      const seen = (await who.cust('GET', 'guardrails')).body.find((p) => p.id === baseline.id);
      assert.ok(seen, 'the customer sees the baseline');
      assert.equal(seen.readOnly, true);
      assert.equal(
        (await who.cust('PATCH', `guardrails/${baseline.id}`, { enabled: false }, null)).response
          .status,
        403,
      );
      assert.equal(
        (await who.cust('DELETE', `guardrails/${baseline.id}`, undefined, null)).response.status,
        403,
      );
      // Redact: the request passes without the term.
      const marker = `baseline-${TAG}`;
      assert.equal((await ask(customerKey.key, slug, `${marker} ${term}`)).response.status, 200);
      const redacted = JSON.stringify(await mockBody(marker));
      assert.ok(!redacted.includes(term) && redacted.includes('[REDACTED]'), redacted);
      // Stricter for this organization only: block.
      await published(() =>
        who.cust('POST', `guardrails/${baseline.id}/tighten`, { action: 'block', mode: 'enforce' }),
      );
      const blocked = await ask(customerKey.key, slug, `again ${term}`);
      assert.equal(blocked.response.status, 400, blocked.text);
      // The operator's own traffic still only redacts it.
      const operatorKey = await key('baseline');
      assert.equal((await ask(operatorKey.key, 'mock/small', `op ${term}`)).response.status, 200);
      // Weaker is refused: an action below the baseline's (flag < redact), and any mode but
      // enforce is not even a valid request.
      const weaker = await who.cust(
        'POST',
        `guardrails/${baseline.id}/tighten`,
        { action: 'flag' },
        null,
      );
      assert.equal(weaker.response.status, 403, weaker.text);
      const monitor = await who.cust(
        'POST',
        `guardrails/${baseline.id}/tighten`,
        { mode: 'monitor' },
        null,
      );
      assert.equal(monitor.response.status, 422, monitor.text);
      // Back to the baseline as the operator set it.
      await published(() =>
        who.cust('DELETE', `guardrails/${baseline.id}/tighten`, undefined, 204),
      );
      assert.equal((await ask(customerKey.key, slug, `third ${term}`)).response.status, 200);

      // The baseline's hits over every organization, for the operator.
      const across = await waitFor('the baseline hits over every organization', async () => {
        const entry = await statsOf(org, baseline.id, '&scope=baseline');
        return entry && entry.totals.hits >= 4 ? entry : undefined;
      });
      assert.ok(across.totals.blocked >= 1, JSON.stringify(across));
      assert.ok(across.totals.redacted >= 3, JSON.stringify(across));
    },
  );

  await scenario(
    '39.4 monitor mode records a would-be block and changes nothing; the statistics count it',
    async () => {
      const { slug, who, customerKey } = await prepared();
      const term = `s7mon${TAG}`;
      const monitored = await guardrail(
        {
          type: 'keyword',
          stage: 'request',
          action: 'block',
          mode: 'monitor',
          config: { terms: [term] },
        },
        who.cust,
      );
      const marker = `monitor-${TAG}`;
      const answer = await ask(customerKey.key, slug, `${marker} mentions ${term}`);
      assert.equal(answer.response.status, 200, answer.text);
      assert.match(JSON.stringify(await mockBody(marker)), new RegExp(term), 'nothing redacted');
      const entry = await waitFor('the monitored hit in the statistics', async () => {
        const found = await statsOf(who.cust, monitored.id);
        return found && found.totals.monitored >= 1 ? found : undefined;
      });
      assert.equal(entry.totals.blocked, 0, JSON.stringify(entry));
      assert.equal(entry.mode, 'monitor');
      assert.ok(entry.stages.request, 'counted per stage');
    },
  );
}
