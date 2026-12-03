/**
 * SSRF guard beyond the first address (card 22.3): a customer's endpoint (a tenant's provider or a
 * BYOK endpoint) may not send the gateway on to a private address with a redirect, and may not
 * hide its target from the guard behind an outbound proxy.
 *
 * Names resolve through a fake DNS here, and 127.0.0.1 stands in for a public address so the
 * first hop can be a local server; every other private address is still refused.
 */
import type * as Dns from 'node:dns';
import type * as DnsPromises from 'node:dns/promises';
import { createServer, type Server } from 'node:http';

import type { ProviderConfig } from '@dirouter/contracts';
import type * as Shared from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const HOSTS: Record<string, string> = {
  'public.test': '127.0.0.1',
  'internal.test': '10.0.0.5',
};

vi.mock('@dirouter/shared', async (original) => {
  const real = await original<typeof Shared>();
  return {
    ...real,
    isBlockedAddress: (address: string) =>
      address !== '127.0.0.1' && real.isBlockedAddress(address),
  };
});
vi.mock('node:dns', async (original) => {
  const real = await original<typeof Dns>();
  type Callback = (error: Error | null, addresses: unknown, family?: number) => void;
  const lookup = (hostname: string, options: { all?: boolean }, callback: Callback) => {
    const address = HOSTS[hostname];
    if (!address) {
      (real.lookup as unknown as (h: string, o: object, c: Callback) => void)(
        hostname,
        options,
        callback,
      );
      return;
    }
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
  return { ...real, default: { ...real, lookup }, lookup };
});
vi.mock('node:dns/promises', async (original) => {
  const real = await original<typeof DnsPromises>();
  const lookup = (hostname: string, options?: { all?: boolean }) => {
    const address = HOSTS[hostname];
    if (hostname === 'missing.test')
      return Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
    if (!address) return real.lookup(hostname, options ?? {});
    return Promise.resolve(options?.all ? [{ address, family: 4 }] : { address, family: 4 });
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

const { assertPublicHost, callUpstream, configureUpstreamGuard, mergeTimeouts, UpstreamBlocked } =
  await import('./upstream.js');

const listen = async (server: Server, host = '127.0.0.1') => {
  await new Promise<void>((r) => server.listen(0, host, r));
  const a = server.address();
  return typeof a === 'object' && a ? a.port : 0;
};

const provider = (id: string, organizationId: string, baseUrl: string): ProviderConfig =>
  ({
    id,
    organizationId,
    slug: id,
    type: 'openai-compatible',
    name: id,
    baseUrl,
    enabled: true,
    options: {},
    credentials: [],
  }) as unknown as ProviderConfig;

describe('SSRF guard: redirects and proxies of a customer endpoint', () => {
  let internalHits = 0;
  // What a redirect must never reach: a service on a private address.
  const internal = createServer((_req, res) => {
    internalHits++;
    res.end('{"secret":true}');
  });
  let internalPort = 0;
  // The customer's endpoint: answers every request with a redirect to that private address.
  const redirecting = createServer((_req, res) => {
    res.writeHead(302, { location: `http://0.0.0.0:${String(internalPort)}/secret` });
    res.end();
  });
  let redirectingPort = 0;
  // An outbound proxy that only records what it is asked to reach.
  const proxied: string[] = [];
  const proxy = createServer((req, res) => {
    proxied.push(req.url ?? '');
    res.end('{"proxied":true}');
  });
  proxy.on('connect', (req, socket) => {
    proxied.push(req.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  let proxyUrl = '';

  const call = async (p: ProviderConfig, url: string, viaProxy?: string) => {
    const result = await callUpstream(
      p,
      { url, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      mergeTimeouts({ connectMs: 2_000, totalMs: 5_000 }),
      new AbortController().signal,
      false,
      viaProxy,
    );
    try {
      return { status: result.response.status, text: await result.response.text() };
    } finally {
      result.done();
    }
  };

  beforeAll(async () => {
    internalPort = await listen(internal, '0.0.0.0');
    redirectingPort = await listen(redirecting);
    proxyUrl = `http://127.0.0.1:${String(await listen(proxy))}`;
    configureUpstreamGuard({ enabled: true, platformOrganizationId: () => 'platform' });
  });
  afterAll(async () => {
    configureUpstreamGuard({ enabled: false, platformOrganizationId: () => undefined });
    for (const s of [internal, redirecting, proxy]) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });

  it('does not follow a redirect of a customer endpoint to a private address', async () => {
    internalHits = 0;
    const url = `http://public.test:${String(redirectingPort)}/v1/chat/completions`;
    const answer = await call(provider('cust', 'customer', url), url);
    // The redirect itself is the upstream's answer; nothing was sent to its target.
    expect(answer.status).toBe(302);
    expect(internalHits).toBe(0);
  });

  it("the platform's own provider still follows its redirects", async () => {
    internalHits = 0;
    const url = `http://127.0.0.1:${String(redirectingPort)}/v1/chat/completions`;
    const answer = await call(provider('plat', 'platform', url), url);
    expect(answer.status).toBe(200);
    expect(internalHits).toBe(1);
  });

  it('checks the target of a customer endpoint before a proxy gets it', async () => {
    proxied.length = 0;
    for (const url of ['http://internal.test:8080/v1/x', 'http://10.0.0.5:8080/v1/x']) {
      await expect(
        call(provider('cust-proxy', 'customer', url), url, proxyUrl),
      ).rejects.toBeInstanceOf(UpstreamBlocked);
    }
    // The proxy was never asked to reach the private target.
    expect(proxied).toEqual([]);

    // A public target goes through the proxy as before.
    const ok = 'http://public.test:8080/v1/x';
    expect((await call(provider('cust-proxy', 'customer', ok), ok, proxyUrl)).status).toBe(200);
    expect(proxied).toHaveLength(1);
    // And the platform's own providers are not checked: they may be private.
    const own = 'http://internal.test:8080/v1/x';
    expect((await call(provider('plat-proxy', 'platform', own), own, proxyUrl)).status).toBe(200);
    expect(proxied).toHaveLength(2);
  });

  it('refuses private literals, private names and names it cannot resolve', async () => {
    await expect(assertPublicHost('10.1.2.3')).rejects.toBeInstanceOf(UpstreamBlocked);
    await expect(assertPublicHost('[::1]')).rejects.toBeInstanceOf(UpstreamBlocked);
    await expect(assertPublicHost('internal.test')).rejects.toBeInstanceOf(UpstreamBlocked);
    await expect(assertPublicHost('missing.test')).rejects.toBeInstanceOf(UpstreamBlocked);
    await expect(assertPublicHost('public.test')).resolves.toBeUndefined();
    await expect(assertPublicHost('93.184.216.34')).resolves.toBeUndefined();
  });
});
