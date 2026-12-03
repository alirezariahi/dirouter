/**
 * Card 43.1: cache control headers and purge. Force refresh gets a fresh answer and updates the
 * cache; two namespaces never see each other's answers; a TTL of 0 stores nothing; a purge by
 * namespace drops its answers; the organization's TTL cap bounds what is stored.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { chat, published, sleep, valkey, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  ORG,
  PROJECT,
  TAG,
  gatewaySettings,
  key,
  privateModel,
  mockStats,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    await gatewaySettings({ cache: { exact: { enabled: true, ttlSeconds: 300 } } });
    const secret = `s7-cache-${TAG}`;
    const { slug, model } = await privateModel('cache', { secret });
    const caller = await key('cache');
    /** Provider calls of this model so far. */
    const upstream = async () => (await mockStats()).byKey[`Bearer ${secret}`] ?? 0;
    setup = { slug, model, caller, upstream };
    return setup;
  }

  /** A cacheable request (temperature 0) with a prompt of its own. */
  const cacheable = (slug, prompt) => ({
    model: slug,
    temperature: 0,
    max_tokens: 16,
    messages: [{ role: 'user', content: prompt }],
  });

  await scenario(
    '43.1 force refresh gets a fresh answer and updates the cache; two namespaces stay apart',
    async () => {
      const { slug, caller, upstream } = await prepared();
      const body = cacheable(slug, `refresh ${randomUUID()}`);
      const send = async (headers = {}) => {
        const answer = await chat(caller.key, body, headers);
        assert.equal(answer.response.status, 200, answer.text);
        return answer.response.headers.get('x-dirouter-cache');
      };
      const start = await upstream();
      assert.equal(await send(), null);
      await sleep(300);
      assert.equal(await send(), 'exact');
      assert.equal(await upstream(), start + 1);
      assert.equal(await send({ 'x-dirouter-cache': 'refresh' }), 'refresh');
      assert.equal(await upstream(), start + 2, 'refresh calls the provider');
      await sleep(300);
      assert.equal(await send(), 'exact', 'and stores the fresh answer');
      assert.equal(await upstream(), start + 2);
      assert.equal(await send({ 'x-dirouter-cache-refresh': '1' }), 'refresh');
      assert.equal(await upstream(), start + 3);

      // Namespaces: neither reads the default nor each other.
      const a = { 'x-dirouter-cache-namespace': `tenant-a-${TAG}` };
      const b = { 'x-dirouter-cache-namespace': `tenant-b-${TAG}` };
      assert.equal(await send(a), null);
      await sleep(300);
      assert.equal(await send(a), 'exact');
      assert.equal(await send(b), null);
      assert.equal(await upstream(), start + 5);

      // Bad values are refused before any provider is called.
      const badNamespace = await chat(caller.key, body, { 'x-dirouter-cache-namespace': 'a b!' });
      assert.equal(badNamespace.response.status, 400, badNamespace.text);
      const badTtl = await chat(caller.key, body, { 'x-dirouter-cache-ttl': '-1' });
      assert.equal(badTtl.response.status, 400, badTtl.text);
      assert.equal(await upstream(), start + 5);

      // A TTL of 0 stores nothing.
      const once = cacheable(slug, `ttl0 ${randomUUID()}`);
      await chat(caller.key, once, { 'x-dirouter-cache-ttl': '0' });
      await sleep(300);
      const again = await chat(caller.key, once);
      assert.equal(again.response.headers.get('x-dirouter-cache'), null);
    },
  );

  await scenario(
    '43.1 a purge by namespace drops its answers on the gateway at once and is audited',
    async () => {
      const { slug, caller } = await prepared();
      const namespace = `purge-${TAG}`;
      const headers = { 'x-dirouter-cache-namespace': namespace };
      const body = cacheable(slug, `purge ${randomUUID()}`);
      await chat(caller.key, body, headers);
      await sleep(300);
      assert.equal(
        (await chat(caller.key, body, headers)).response.headers.get('x-dirouter-cache'),
        'exact',
      );
      const kept = cacheable(slug, `kept ${randomUUID()}`);
      await chat(caller.key, kept);

      const empty = await org('POST', 'cache/purge', {}, null);
      assert.equal(empty.response.status, 422, 'an empty purge is refused');
      const purged = (await org('POST', 'cache/purge', { namespace })).body;
      assert.ok(purged.deletedEntries >= 1, JSON.stringify(purged));
      assert.ok(purged.seq > 0);
      // Every replica polls the purge log every second.
      await waitFor('the purge to reach the gateway', async () => {
        const answer = await chat(caller.key, body, { ...headers, 'x-dirouter-cache-ttl': '0' });
        return answer.response.headers.get('x-dirouter-cache') === null;
      });
      assert.equal(
        (await chat(caller.key, kept)).response.headers.get('x-dirouter-cache'),
        'exact',
        'other namespaces are untouched',
      );
      const audit = (await org('GET', 'audit?action=cache.purged&limit=20')).body.items;
      assert.ok(
        audit.some((a) => JSON.stringify(a).includes(namespace)),
        'cache.purged audited',
      );
    },
  );

  await scenario('43.1 the organization TTL cap bounds what is stored', async () => {
    const { slug, model, caller } = await prepared();
    const original = (await org('GET', 'cache/settings')).body;
    cleanups.push(() =>
      published(() =>
        org('PUT', 'cache/settings', { maxTtlSeconds: original.maxTtlSeconds ?? null }, null),
      ),
    );
    await published(() => org('PUT', 'cache/settings', { maxTtlSeconds: 8 }));
    const namespace = { 'x-dirouter-cache-namespace': `cap-${TAG}` };
    const body = cacheable(slug, `cap ${randomUUID()}`);
    await chat(caller.key, body, { ...namespace, 'x-dirouter-cache-ttl': '600' });
    const pattern = `dirouter:cache:exact:${ORG}|${PROJECT}|${model.id}|cap-${TAG}|*`;
    const entry = await waitFor('the capped answer in Valkey', async () =>
      (await valkey('--scan', '--pattern', pattern)).split('\n').find(Boolean),
    );
    const ttl = Number(await valkey('PTTL', entry));
    assert.ok(ttl > 0 && ttl <= 8_000, `asked for 600 s, kept at most 8 s: ${String(ttl)} ms`);
    await sleep(ttl + 1_000);
    assert.equal(
      (await chat(caller.key, body, namespace)).response.headers.get('x-dirouter-cache'),
      null,
      'gone after the cap',
    );
  });
}
