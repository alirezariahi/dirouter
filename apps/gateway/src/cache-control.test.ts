/**
 * Cache control per request (card 43.1): force refresh, namespaces and TTL headers, parsed on
 * their own and through a real gateway with the mock provider (in-memory cache, no Valkey).
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import {
  createLogger,
  DiRouterError,
  encrypt,
  generateKey,
  hashApiKey,
  parseKeyring,
} from '@dirouter/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { cacheKeyFor } from './cache.js';
import { cacheDirectivesOf, effectiveTtlSeconds, readsCache } from './cache-control.js';
import { buildGateway } from './server.js';

describe('cacheDirectivesOf', () => {
  it('reads bypass, refresh, namespace and TTL', () => {
    expect(cacheDirectivesOf({})).toEqual({ mode: 'default', namespace: '' });
    expect(cacheDirectivesOf({ 'x-dirouter-cache': 'BYPASS' })).toMatchObject({ mode: 'bypass' });
    expect(cacheDirectivesOf({ 'cache-control': 'no-cache' })).toMatchObject({ mode: 'bypass' });
    expect(cacheDirectivesOf({ 'x-dirouter-cache': 'refresh' })).toMatchObject({
      mode: 'refresh',
    });
    expect(cacheDirectivesOf({ 'x-dirouter-cache-refresh': '1' })).toMatchObject({
      mode: 'refresh',
    });
    // Bypass wins: a client that asked not to touch the cache never writes to it.
    expect(
      cacheDirectivesOf({ 'x-dirouter-cache': 'bypass', 'x-dirouter-cache-refresh': 'true' }),
    ).toMatchObject({ mode: 'bypass' });
    expect(
      cacheDirectivesOf({
        'x-dirouter-cache-namespace': 'tenant-1.v2',
        'x-dirouter-cache-ttl': '0',
      }),
    ).toEqual({ mode: 'default', namespace: 'tenant-1.v2', ttlSeconds: 0 });
    expect(readsCache({ mode: 'refresh', namespace: '' })).toBe(false);
  });

  it('refuses a malformed namespace or TTL with a 400', () => {
    for (const headers of [
      { 'x-dirouter-cache-namespace': 'a|b' },
      { 'x-dirouter-cache-namespace': 'x'.repeat(65) },
      { 'x-dirouter-cache-namespace': 'ns*' },
      { 'x-dirouter-cache-ttl': '-1' },
      { 'x-dirouter-cache-ttl': '1.5' },
      { 'x-dirouter-cache-ttl': String(31 * 86_400) },
    ]) {
      const result = cacheDirectivesOf(headers);
      expect(result).toBeInstanceOf(DiRouterError);
      expect((result as DiRouterError).status).toBe(400);
    }
  });
});

describe('effectiveTtlSeconds', () => {
  it('takes the client TTL over the configured one, under the organization cap', () => {
    expect(effectiveTtlSeconds(300, {}, {})).toBe(300);
    expect(effectiveTtlSeconds(300, { ttlSeconds: 3_600 }, {})).toBe(3_600);
    expect(effectiveTtlSeconds(300, {}, { cacheMaxTtlSeconds: 60 })).toBe(60);
    expect(effectiveTtlSeconds(300, { ttlSeconds: 3_600 }, { cacheMaxTtlSeconds: 600 })).toBe(600);
    expect(effectiveTtlSeconds(300, { ttlSeconds: 0 }, { cacheMaxTtlSeconds: 600 })).toBe(0);
  });
});

describe('cacheKeyFor with namespaces', () => {
  it('gives two namespaces different keys and keeps the scope readable', () => {
    const request = {
      inboundApi: 'openai.chat' as const,
      model: 'm',
      system: [],
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
      stream: false,
    };
    const scope = { organizationId: 'org', projectId: 'p' };
    const a = cacheKeyFor(scope, request, 'm1', 'a');
    const b = cacheKeyFor(scope, request, 'm1', 'b');
    expect(a).not.toBe(b);
    expect(a.startsWith('org|p|m1|a|')).toBe(true);
    expect(cacheKeyFor(scope, request, 'm1').startsWith('org|p|m1||')).toBe(true);
  });
});

describe('cache control through the gateway', () => {
  const keyring = parseKeyring(generateKey());
  const pepper = 'p'.repeat(32);
  const KEY = 'dr-cache-control-key-0001';
  const mock = buildMock();
  let mockRoot = '';
  let gw: ReturnType<typeof buildGateway>;
  let base = '';

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const snapshot: ConfigSnapshotInput = {
      schemaVersion: 1,
      version: 1,
      generatedAt: new Date().toISOString(),
      providers: [
        {
          id: 'oa',
          organizationId: 'org',
          slug: 'oa',
          type: 'openai-compatible',
          name: 'oa',
          baseUrl: `${mockRoot}/v1`,
          enabled: true,
          options: {},
          credentials: [
            { id: 'oa-k', name: 'oa', secret: encrypt(keyring, 'sk-x', 'oa-k'), enabled: true },
          ],
        },
      ],
      models: [
        {
          id: 'gpt-x',
          organizationId: 'org',
          slug: 'gpt-x',
          providerId: 'oa',
          upstreamModel: 'mock-small',
          enabled: true,
          contextWindow: 100_000,
          pricing: { inputPerMTok: '1.00', outputPerMTok: '2.00' },
          capabilities: {},
        },
      ],
      combos: [],
      aliases: [],
      virtualKeys: [
        {
          id: 'vk',
          hash: hashApiKey(KEY, pepper),
          prefix: 'dr-cac',
          organizationId: 'org',
          teamId: null,
          projectId: 'prj',
          enabled: true,
          expiresAt: null,
        },
      ],
      settings: { cache: { exact: { enabled: true, ttlSeconds: 60 } } },
    };
    const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-cache-control-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
    gw = buildGateway({
      logger: createLogger({ service: 'test', level: 'silent' }),
      keyring,
      pepper,
      dataDir,
      emitUsage: () => undefined,
    });
    await gw.start();
    await gw.app.listen({ port: 0, host: '127.0.0.1' });
    const ga = gw.app.server.address();
    base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;
  });

  afterAll(async () => {
    await gw.app.close();
    await mock.close();
  });

  beforeEach(async () => {
    await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' });
  });

  /** What the mock answers from now on. */
  const answerWith = (text: string) =>
    fetch(`${mockRoot}/__mock/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directives: `text=${text}` }),
    });
  const chat = async (content: string, headers: Record<string, string> = {}, stream = false) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers },
      body: JSON.stringify({ model: 'gpt-x', messages: [{ role: 'user', content }], stream }),
    });
    const raw = await res.text();
    const text = stream
      ? raw
          .split('\n')
          .filter((l) => l.startsWith('data: {'))
          .map(
            (l) =>
              (JSON.parse(l.slice(6)) as { choices?: { delta?: { content?: string } }[] })
                .choices?.[0]?.delta?.content ?? '',
          )
          .join('')
      : res.status === 200
        ? ((JSON.parse(raw) as { choices: { message: { content: string } }[] }).choices[0]?.message
            .content ?? '')
        : raw;
    return { status: res.status, cache: res.headers.get('x-dirouter-cache'), text };
  };

  it('force refresh gets a fresh answer and updates the cache', async () => {
    await answerWith('old-answer');
    expect(await chat('refresh me')).toMatchObject({ cache: null, text: 'old-answer' });
    expect(await chat('refresh me')).toMatchObject({ cache: 'exact', text: 'old-answer' });

    await answerWith('new-answer');
    // Without refresh the stale entry is served; with it the provider answers again.
    expect(await chat('refresh me')).toMatchObject({ cache: 'exact', text: 'old-answer' });
    expect(await chat('refresh me', { 'x-dirouter-cache': 'refresh' })).toMatchObject({
      cache: 'refresh',
      text: 'new-answer',
    });
    // The fresh answer replaced the old entry for everyone.
    expect(await chat('refresh me')).toMatchObject({ cache: 'exact', text: 'new-answer' });
  });

  it('force refresh of a stream updates the cache too', async () => {
    await answerWith('stream-old');
    await chat('refresh my stream');
    await answerWith('stream-new');
    const refreshed = await chat('refresh my stream', { 'x-dirouter-cache-refresh': '1' }, true);
    expect(refreshed).toMatchObject({ cache: 'refresh', text: 'stream-new' });
    expect(await chat('refresh my stream')).toMatchObject({ cache: 'exact', text: 'stream-new' });
  });

  it('two namespaces never see each other’s answers', async () => {
    await answerWith('answer-for-a');
    const a = { 'x-dirouter-cache-namespace': 'tenant-a' };
    const b = { 'x-dirouter-cache-namespace': 'tenant-b' };
    expect(await chat('shared prompt', a)).toMatchObject({ cache: null, text: 'answer-for-a' });
    expect(await chat('shared prompt', a)).toMatchObject({ cache: 'exact' });
    await answerWith('answer-for-b');
    // Same key, same prompt: namespace b and the default namespace still go upstream.
    expect(await chat('shared prompt', b)).toMatchObject({ cache: null, text: 'answer-for-b' });
    expect(await chat('shared prompt', b)).toMatchObject({ cache: 'exact', text: 'answer-for-b' });
    expect(await chat('shared prompt', a)).toMatchObject({ cache: 'exact', text: 'answer-for-a' });
    await answerWith('answer-default');
    expect(await chat('shared prompt')).toMatchObject({ cache: null, text: 'answer-default' });
  });

  it('a TTL of 0 keeps the answer out of the cache', async () => {
    await chat('do not keep', { 'x-dirouter-cache-ttl': '0' });
    expect((await chat('do not keep')).cache).toBeNull();
  });

  it('refuses malformed cache headers before calling the provider', async () => {
    const res = await chat('bad header', { 'x-dirouter-cache-namespace': 'no spaces allowed' });
    expect(res.status).toBe(400);
    expect(res.text).toContain('x-dirouter-cache-namespace');
    const stats = (await (await fetch(`${mockRoot}/__mock/stats`)).json()) as {
      requests: number;
    };
    expect(stats.requests).toBe(0);
  });
});
