/**
 * Card 36.6: the public status page. A simulated outage of a provider (its credential makes the
 * mock answer 503, so the gateway's periodic health probes fail) shows on the status page without
 * anybody writing an incident, while a healthy provider stays operational; an operator incident
 * appears on the page and in the RSS feed; an SLO reports its error budget from the same samples.
 * Health probes are switched on (every 10 s) for the scenario only.
 */
import assert from 'node:assert/strict';

import { request, urls, waitFor } from '../harness.mjs';

/** Three failed probes 10 s apart, the worker's 30 s move to PostgreSQL and the 30 s cache. */
const OUTAGE_WAIT_MS = 150_000;

export async function register({ scenario, cleanups, org, TAG, publicModel, withHealthProbes }) {
  const status = async () => (await request(`${urls.admin}/api/v1/portal/status`, {}, 200)).body;

  await scenario(
    '36.6 a simulated provider outage shows on the public status page without an incident',
    async () => {
      const down = await publicModel('status-down', { secret: `mock:status=503,${TAG}` });
      const healthy = await publicModel('status-up');
      await withHealthProbes(async () => {
        const page = await waitFor(
          'the outage on the status page',
          async () => {
            const body = await status();
            const bad = body.providers.find((p) => p.slug === down.provider.slug);
            const good = body.providers.find((p) => p.slug === healthy.provider.slug);
            return bad?.state === 'outage' && good?.state === 'operational' ? body : undefined;
          },
          OUTAGE_WAIT_MS,
        );
        const bad = page.providers.find((p) => p.slug === down.provider.slug);
        assert.ok(bad.since, 'since when it is down');
        assert.equal(bad.uptimePercent, 0);
        assert.ok(page.models.some((m) => m.slug === down.slug && m.state === 'outage'));
        assert.notEqual(page.state, 'operational', 'the headline is the worst state on the page');
        // Nothing about the provider's internals is public.
        const text = JSON.stringify(page);
        for (const secret of [down.provider.id, 'mock-provider:8090', down.secret])
          assert.ok(!text.includes(secret), `${secret} is not on the public page`);

        // An SLO of the provider reads the same samples: its budget is spent.
        const slo = (
          await org(
            'POST',
            'slos',
            { name: `s6 ${TAG}`, providerId: down.provider.id, targetPercent: 99, windowDays: 1 },
            201,
          )
        ).body;
        cleanups.push(() => org('DELETE', `slos/${slo.id}`, undefined, null));
        const slos = (await org('GET', 'slos')).body;
        const mine = (slos.items ?? slos).find((s) => s.id === slo.id);
        assert.ok(JSON.stringify(mine).toLowerCase().includes('exhausted'), JSON.stringify(mine));
      });
    },
  );

  await scenario(
    '36.6 an operator incident shows on the status page and in the RSS feed',
    async () => {
      const title = `S6 incident ${TAG}`;
      const incident = (
        await org(
          'POST',
          'status/incidents',
          { title, impact: 'minor', message: 'Investigating slow answers.', providers: [] },
          201,
        )
      ).body;
      cleanups.push(() => org('DELETE', `status/incidents/${incident.id}`, undefined, null));
      const page = await status();
      const active = page.incidents.active.find((i) => i.title === title);
      assert.ok(active, 'a new incident clears the cache of the replica that received it');
      await org(
        'POST',
        `status/incidents/${incident.id}/updates`,
        { status: 'resolved', message: 'Resolved.' },
        201,
      );
      const rss = await request(`${urls.admin}/api/v1/portal/status/rss`, {}, 200);
      assert.match(rss.response.headers.get('content-type') ?? '', /xml/);
      assert.ok(rss.text.includes(`[resolved] ${title}`), rss.text.slice(0, 500));
      const after = await status();
      assert.ok(!after.incidents.active.some((i) => i.title === title));
      assert.ok(after.incidents.recent.some((i) => i.title === title));
      await org('DELETE', `status/incidents/${incident.id}`, undefined, null);
    },
  );
}
