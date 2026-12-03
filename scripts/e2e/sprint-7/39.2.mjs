/**
 * Card 39.2: a customer's own webhook as a guardrail. The mock's example webhook blocks text with
 * "forbidden" and replaces "darn" with "****"; the gateway sends it the stage's segments, signed
 * with the policy's secret (generated and shown once), and applies the decision on the request,
 * on the answer and on a stream.
 */
import assert from 'node:assert/strict';

export async function register({
  scenario,
  org,
  TAG,
  MOCK,
  key,
  guardrail,
  ask,
  privateModel,
  mockBody,
  guardrailServices,
}) {
  const webhook = (extra = {}) => ({
    type: 'webhook',
    stage: 'request',
    action: 'block',
    config: { url: `${MOCK}/guardrail-webhook`, timeoutMs: 2000 },
    ...extra,
  });

  await scenario(
    '39.2 the webhook blocks or rewrites a request; it gets the segments and a secret shown once',
    async () => {
      const caller = await key('webhook');
      const policy = await guardrail({ ...webhook(), virtualKeyId: caller.id });
      assert.match(policy.secret ?? '', /.{16,}/, 'a generated secret in the create answer');
      const listed = (await org('GET', 'guardrails')).body.find((p) => p.id === policy.id);
      assert.equal(listed.hasSecret, true);
      assert.equal(listed.secret, undefined, 'never returned again');

      const blocked = await ask(caller.key, 'mock/small', `this is forbidden ${TAG}`);
      assert.equal(blocked.response.status, 400, blocked.text);
      assert.match(blocked.text, /Blocked by the example webhook/);
      const sent = (await guardrailServices()).last.webhook;
      assert.equal(sent.type, 'guardrail.check');
      assert.equal(sent.stage, 'request');
      assert.equal(sent.policyId, policy.id);
      assert.equal(sent.virtualKeyId, caller.id);
      assert.match(sent.segments.map((s) => s.text).join(' '), new RegExp(`forbidden ${TAG}`));

      const marker = `webhook-${TAG}`;
      const rewritten = await ask(caller.key, 'mock/small', `${marker} well darn it`);
      assert.equal(rewritten.response.status, 200, rewritten.text);
      const upstream = JSON.stringify(await mockBody(marker));
      assert.match(upstream, /well \*\*\*\* it/, upstream);
      assert.ok(!/\bdarn\b/.test(upstream), upstream);
    },
  );

  await scenario('39.2 the webhook rewrites the answer, in JSON and in a held stream', async () => {
    const { slug } = await privateModel('darn', { secret: 'mock:text=oh darn that answer' });
    const caller = await key('webhook-answer');
    await guardrail({
      ...webhook({ stage: 'response', action: 'redact' }),
      virtualKeyId: caller.id,
    });
    const answer = await ask(caller.key, slug, `say it ${TAG}`);
    assert.equal(answer.response.status, 200, answer.text);
    assert.equal(answer.body.choices[0].message.content, 'oh **** that answer');
    const stream = await ask(caller.key, slug, `stream it ${TAG}`, { extra: { stream: true } });
    assert.equal(stream.response.status, 200, stream.text);
    const text = stream.text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '')
      .join('');
    assert.equal(text, 'oh **** that answer', stream.text.slice(0, 400));
  });

  await scenario('39.2 a webhook URL with credentials is refused when saved', async () => {
    const bad = await org(
      'POST',
      'guardrails',
      {
        name: `s7 bad ${TAG}`,
        ...webhook({ config: { url: 'http://user:pass@mock-provider:8090/guardrail-webhook' } }),
      },
      null,
    );
    assert.ok(
      [400, 422].includes(bad.response.status),
      `${String(bad.response.status)} ${bad.text}`,
    );
  });
}
