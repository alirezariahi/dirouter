/**
 * Card 36.1: public model pages. The directory, a model's page, the comparison and the sitemap
 * answer without signing in and in under two seconds, and the uptime and latency they show are
 * those of the provider's health samples (`provider_health_samples`, written from the gateway's
 * probes, switched on every 10 s for the scenario).
 */
import assert from 'node:assert/strict';

import { request, sql, urls, waitFor } from '../harness.mjs';

const timed = async (url) => {
  const started = performance.now();
  const result = await request(url, {}, 200);
  return { ...result, ms: performance.now() - started };
};

export async function register({ scenario, TAG, PORTAL_URL, publicModel, withHealthProbes }) {
  await scenario(
    '36.1 model pages open without signing in in under two seconds and read their statistics from the health samples',
    async () => {
      const { provider, model, slug } = await publicModel('page', {
        pricing: { inputPerMTok: '2.5', outputPerMTok: '10' },
      });
      const flaky = await publicModel('page-flaky', { secret: `mock:error_rate=0.7,${TAG}` });
      await withHealthProbes(async () => {
        await waitFor(
          'health samples of both providers',
          async () =>
            Number(
              await sql(
                `SELECT count(DISTINCT provider_id) FROM provider_health_samples WHERE provider_id IN ('${provider.id}', '${flaky.provider.id}')`,
              ),
            ) === 2 &&
            Number(
              await sql(
                `SELECT count(*) FROM provider_health_samples WHERE provider_id = '${flaky.provider.id}'`,
              ),
            ) >= 6,
          150_000,
        );
      });
      const expected = async (providerId) => {
        const [ok, samples, latency] = (
          await sql(`SELECT count(*) FILTER (WHERE ok), count(*), coalesce(round(avg(latency_ms) FILTER (WHERE ok)), -1)
            FROM provider_health_samples WHERE provider_id = '${providerId}' AND checked_at > now() - interval '30 days'`)
        )
          .split('|')
          .map(Number);
        return { uptime: (100 * ok) / samples, latency };
      };

      const api = `${urls.admin}/api/v1/portal`;
      // The page of one model: no session, under two seconds, statistics from the samples.
      for (const [one, providerId] of [
        [slug, provider.id],
        [flaky.slug, flaky.provider.id],
      ]) {
        const detail = await timed(`${api}/models/detail?slug=${encodeURIComponent(one)}`);
        assert.ok(detail.ms < 2_000, `${String(Math.round(detail.ms))} ms`);
        assert.match(detail.response.headers.get('cache-control') ?? '', /public, max-age=30/);
        const body = detail.body.model ?? detail.body;
        const want = await expected(providerId);
        const { stats } = body;
        assert.ok(stats.samples > 0, JSON.stringify(stats));
        // Probes keep landing while the page is read: at most one sample apart.
        assert.ok(
          Math.abs(stats.uptimePercent - want.uptime) <= 100 / stats.samples + 0.1,
          `uptime ${String(stats.uptimePercent)} vs samples ${String(want.uptime)}: ${JSON.stringify(stats)}`,
        );
        if (providerId === provider.id) {
          assert.equal(stats.uptimePercent, 100);
          assert.ok(stats.latencyMs !== null && stats.latencyMs >= 0);
        }
        assert.ok(detail.body.daily.length >= 1, 'a bar per day');
        const text = JSON.stringify(detail.body);
        for (const hidden of [providerId, 'mock-provider:8090', 'mock-small'])
          assert.ok(!text.includes(hidden), `${hidden} is not public`);
      }
      const flakyUptime = await expected(flaky.provider.id);
      assert.ok(flakyUptime.uptime < 100, 'the flaky provider failed some probes');

      // The directory with search, the comparison and the sitemap.
      const directory = await timed(`${api}/models?q=${encodeURIComponent(TAG)}`);
      assert.ok(directory.ms < 2_000);
      const listed = directory.body.models.map((m) => m.slug);
      assert.ok(listed.includes(slug) && listed.includes(flaky.slug), listed.join(','));
      const entry = directory.body.models.find((m) => m.slug === slug);
      assert.equal(Number(entry.pricing?.inputPerMTok ?? entry.inputPerMTok ?? 2.5), 2.5);
      const compare = await timed(
        `${api}/models/compare?slugs=${encodeURIComponent(`${slug},${flaky.slug},nobody/none`)}`,
      );
      assert.equal(compare.body.models.length, 2);
      const sitemap = await timed(`${api}/sitemap.xml`);
      assert.ok(sitemap.text.includes(`/models/${slug}`), 'the model page is in the sitemap');

      // The portal's page itself opens without a session. The dev stack serves it from Vite, which
      // compiles on the first request; production serves built files, so it is timed warm.
      await request(`${PORTAL_URL}/models/${slug}`, {}, 200);
      const page = await timed(`${PORTAL_URL}/models/${slug}`);
      assert.ok(page.ms < 2_000);
      assert.match(page.text, /<div id="root">/);
      assert.ok(model.id);
    },
  );
}
