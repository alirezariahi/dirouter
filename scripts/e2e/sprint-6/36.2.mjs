/**
 * Card 36.2: customer notifications. A change of a public model's sale price reaches the inbox of
 * the customers who used that model (read from the worker's usage rollup) and nobody else's. The
 * worker's `customer-notifications` job runs once a minute (CUSTOMER_NOTIFY_INTERVAL_MS), so the
 * scenario waits for its runs; it also shows the operator's announcement on the public banner.
 */
import assert from 'node:assert/strict';

import { published, request, sql, urls, waitFor } from '../harness.mjs';

/** Two runs of the job, the usage rollup (30 s) and some slack. */
const JOB_WAIT_MS = 180_000;

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  customer,
  adjust,
  publicModel,
  ask,
}) {
  const inbox = async (who) => (await who.cust('GET', 'notifications?limit=100')).body;

  await scenario(
    '36.2 a price change of a model is announced to the customers who used it and to nobody else',
    async () => {
      const { model, slug } = await publicModel('notice', {
        pricing: { inputPerMTok: '1000', outputPerMTok: '2000' },
        sale: { multiplier: '1.5' },
      });
      const user = await customer('notice-user');
      const bystander = await customer('notice-bystander');
      await adjust(user.id, '2');
      const key = await user.key('notice');
      const used = await ask(key.key, slug);
      assert.equal(used.response.status, 200, used.text);

      // The job must have recorded the model's price before it can see a change, and the usage
      // must be in the daily rollup it reads.
      await waitFor(
        'the job to record the new model and the rollup to hold the usage',
        async () =>
          (await sql(`SELECT count(*) FROM model_notice_states WHERE model_id = '${model.id}'`)) ===
            '1' &&
          (await sql(
            `SELECT count(*) FROM usage_daily WHERE organization_id = '${user.id}' AND model_slug = '${slug}'`,
          )) !== '0',
        JOB_WAIT_MS,
      );
      await published(() => org('PATCH', `models/${model.id}`, { sale: { multiplier: '2' } }));

      const notice = await waitFor(
        'the price change in the user inbox',
        async () =>
          (await inbox(user)).items.find(
            (n) => n.type === 'price_change' && JSON.stringify(n).includes(slug),
          ),
        JOB_WAIT_MS,
      );
      assert.match(notice.title, new RegExp(slug.replace('/', '\\/')));
      assert.ok(notice.data?.before && notice.data?.after, JSON.stringify(notice));
      assert.equal(notice.readAt ?? null, null);
      const box = await inbox(user);
      assert.ok(box.unread >= 1);
      // The bystander heard about the new model, never about its price.
      const others = (await inbox(bystander)).items.filter((n) => JSON.stringify(n).includes(slug));
      assert.ok(
        others.every((n) => n.type !== 'price_change'),
        JSON.stringify(others.map((n) => n.type)),
      );
      // Read state belongs to the organization that owns the notification.
      await bystander.cust('POST', `notifications/${notice.id}/read`, undefined, 404);
      await user.cust('POST', `notifications/${notice.id}/read`, undefined, null);
      assert.ok((await inbox(user)).items.find((n) => n.id === notice.id).readAt, 'marked read');
      const preferences = (await user.cust('GET', 'notifications/preferences')).body;
      assert.ok(JSON.stringify(preferences).includes('price_change'));
    },
  );

  await scenario('36.2 an operator announcement shows on the public portal banner', async () => {
    const title = `S6 maintenance ${TAG}`;
    const created = (
      await org('POST', 'announcements', { title, body: 'e2e', severity: 'info' }, 201)
    ).body;
    cleanups.push(() => org('DELETE', `announcements/${created.id}`, undefined, null));
    const banner = await waitFor(
      'the announcement on the public endpoint (cached 30 s)',
      async () => {
        const { body } = await request(`${urls.admin}/api/v1/portal/announcements`, {}, 200);
        return JSON.stringify(body).includes(title) ? body : undefined;
      },
      45_000,
    );
    assert.ok(banner);
    await org('DELETE', `announcements/${created.id}`, undefined, null);
  });
}
