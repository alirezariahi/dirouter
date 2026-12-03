/**
 * Card 39.5: judge and topic policies ask a small chat model through the gateway's own routing.
 * The mock's chat models answer the judge and topic prompts with a keyword stand-in, so this
 * proves the gateway's side (prompt, verdict, block, usage), not a model's understanding.
 */
import assert from 'node:assert/strict';

import { sql, waitFor } from '../harness.mjs';

export async function register({ scenario, TAG, key, guardrail, ask }) {
  await scenario(
    '39.5 a judge policy blocks what its plain-language instruction forbids; the judge call is billed as usage',
    async () => {
      const caller = await key('judge');
      await guardrail({
        virtualKeyId: caller.id,
        type: 'judge',
        stage: 'request',
        action: 'block',
        message: 'I cannot discuss refunds here.',
        config: {
          model: 'mock/small',
          instruction: 'Flag any message in which the customer asks for a "refund".',
          failMode: 'open',
        },
      });
      const blocked = await ask(caller.key, 'mock/small', `I want a refund for last month ${TAG}`);
      assert.equal(blocked.response.status, 400, blocked.text);
      const id = blocked.response.headers.get('x-request-id');
      assert.match(id ?? '', /^req_/);
      assert.match(blocked.text, /I cannot discuss refunds here/);
      const fine = await ask(caller.key, 'mock/small', `How do I create an API key? ${TAG}`);
      assert.equal(fine.response.status, 200, fine.text);
      // The judge's own request is in the request log under the request's id.
      const judged = await waitFor(
        'the judge call in the request log',
        async () =>
          (await sql(`SELECT id FROM request_log WHERE id LIKE '${id}-guard-request-%'`)) ||
          undefined,
      );
      assert.match(judged, new RegExp(`^${id}-guard-request-\\d+$`));
    },
  );

  await scenario(
    '39.5 a topic policy keeps the conversation on the product, in English and Persian',
    async () => {
      const caller = await key('topic');
      await guardrail({
        virtualKeyId: caller.id,
        type: 'topic',
        stage: 'request',
        action: 'block',
        message: 'I can only help with questions about DiRouter.',
        config: {
          model: 'mock/small',
          allowed: [
            'DiRouter, our AI gateway product: API keys, models, routing, pricing, billing and the dashboard',
            'دی‌روتر، محصول درگاه هوش مصنوعی ما: کلید API، مدل‌ها، مسیریابی، قیمت، صورتحساب و داشبورد',
          ],
          timeoutMs: 1500,
          failMode: 'open',
        },
      });
      const status = async (text) =>
        (await ask(caller.key, 'mock/small', `${text} ${TAG}`)).response.status;
      assert.equal(await status('How does pricing work for the models?'), 200);
      assert.equal(await status('قیمت مدل‌ها چطور حساب می‌شود؟'), 200);
      assert.equal(await status('Give me a recipe for sourdough bread'), 400);
      assert.equal(await status('دستور پخت نان خانگی را بگو'), 400);
    },
  );
}
