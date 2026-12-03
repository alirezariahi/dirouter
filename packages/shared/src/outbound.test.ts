/** The outbound URL policy shared by control-api and the worker (card 16.2). */
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import {
  checkOutboundUrl,
  isBlockedAddress,
  pinnedLookup,
  type PinnedPost,
  postPinned,
  safePost,
  signedWebhookHeaders,
} from './index.js';

describe('outbound URL policy (16.2)', () => {
  it('classifies private and metadata addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '192.168.0.1',
      '169.254.169.254',
      '::1',
      'fe80::1',
      '::ffff:10.0.0.1',
      '::ffff:a00:1',
    ])
      expect(isBlockedAddress(address), address).toBe(true);
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('allows private hosts in development and blocks them in production', async () => {
    expect(await checkOutboundUrl('http://mailpit:8025/x', { production: false })).toEqual({
      ok: true,
    });
    expect((await checkOutboundUrl('file:///etc/passwd', { production: false })).ok).toBe(false);
    expect((await checkOutboundUrl('http://h.example/x', { production: true })).ok).toBe(false);
    const privateLookup = async () => [{ address: '8.8.8.8' }, { address: '172.16.3.4' }];
    expect(
      (await checkOutboundUrl('https://h.example/x', { production: true, lookup: privateLookup }))
        .ok,
    ).toBe(false);
    expect((await checkOutboundUrl('https://[::1]/x', { production: true })).ok).toBe(false);
    expect(
      await checkOutboundUrl('https://h.example/x', {
        production: true,
        lookup: async () => [{ address: '8.8.8.8' }],
      }),
    ).toEqual({ ok: true });
  });
});

describe('pinned outbound requests (DNS rebinding)', () => {
  const init = { headers: { 'content-type': 'application/json' }, body: '{"a":1}' };

  it('connects to the checked address whatever the name resolves to, and follows no redirect', async () => {
    const seen: { url: string | undefined; host: string | undefined; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        seen.push({ url: req.url, host: req.headers.host, body });
        if (req.url === '/moved') res.writeHead(302, { location: '/hook' }).end();
        else res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = String((server.address() as AddressInfo).port);
    try {
      // `.invalid` never resolves: only the pinned address can carry this request.
      const pin = [{ address: '127.0.0.1', family: 4 as const }];
      const hook = new URL(`http://rebind.invalid:${port}/hook?x=1`);
      expect(await postPinned(hook, pin, init)).toEqual({ status: 204 });
      expect(seen).toEqual([{ url: '/hook?x=1', host: `rebind.invalid:${port}`, body: '{"a":1}' }]);
      expect(await postPinned(new URL(`http://rebind.invalid:${port}/moved`), pin, init)).toEqual({
        status: 302,
      });
      expect(seen.map((request) => request.url)).toEqual(['/hook?x=1', '/moved']);
    } finally {
      server.close();
    }
  });

  it('answers a lookup with the checked addresses, in the form it is asked in', () => {
    const lookup = pinnedLookup([
      { address: '2001:db8::1', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ]);
    const answers: unknown[] = [];
    const callback = (_error: unknown, address: unknown, family?: number) =>
      answers.push(family === undefined ? address : [address, family]);
    lookup('rebind.example', { all: true }, callback);
    lookup('rebind.example', {}, callback);
    lookup('rebind.example', { family: 4 }, callback);
    expect(answers).toEqual([
      [
        { address: '2001:db8::1', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ],
      ['2001:db8::1', 6],
      ['93.184.216.34', 4],
    ]);
  });

  it('resolves a name once and hands exactly the checked addresses to the request', async () => {
    // A rebinding name: a public address for the check, loopback for whoever asks again.
    let lookups = 0;
    const lookup = () =>
      Promise.resolve([{ address: lookups++ === 0 ? '93.184.216.34' : '127.0.0.1' }]);
    const requests: { url: string; addresses: unknown }[] = [];
    let status = 200;
    const post: PinnedPost = (url, addresses) => {
      requests.push({ url: url.href, addresses });
      return Promise.resolve({ status });
    };
    const options = { production: true, lookup, post };
    expect(await safePost('https://rebind.example/hook', init, options)).toEqual({ ok: true });
    expect(lookups).toBe(1);
    expect(requests).toEqual([
      { url: 'https://rebind.example/hook', addresses: [{ address: '93.184.216.34', family: 4 }] },
    ]);
    // The next delivery checks again; the name now points inward and nothing is sent.
    expect(await safePost('https://rebind.example/hook', init, options)).toEqual({
      ok: false,
      error: 'url host resolves to a private or reserved address',
    });
    expect(requests).toHaveLength(1);
    lookups = 0;
    status = 302;
    expect(await safePost('https://rebind.example/hook', init, options)).toEqual({
      ok: false,
      error: 'redirects are not followed (HTTP 302)',
    });
    status = 500;
    lookups = 0;
    expect(await safePost('https://rebind.example/hook', init, options)).toEqual({
      ok: false,
      error: 'HTTP 500',
    });
    // Development checks nothing, so there is nothing to pin: the system resolver is used.
    expect(await safePost('http://mailpit:8025/x', init, { production: false, post })).toEqual({
      ok: false,
      error: 'HTTP 500',
    });
    expect(requests.at(-1)).toEqual({ url: 'http://mailpit:8025/x', addresses: undefined });
  });
});

describe('signed webhooks of customer notifications and the status page', () => {
  it('signs the time, the delivery id and the body together', () => {
    const body = '{"type":"notification"}';
    const headers = signedWebhookHeaders(body, 'whsec', 'ntf_1', 1_700_000_000_999);
    expect(headers).toEqual({
      'content-type': 'application/json',
      'x-dirouter-timestamp': '1700000000',
      'x-dirouter-delivery': 'ntf_1',
      'x-dirouter-signature': `v1=${createHmac('sha256', 'whsec')
        .update(`1700000000.ntf_1.${body}`)
        .digest('hex')}`,
    });
    // Another time, another delivery or another body: another signature.
    const signature = (h: Record<string, string>) => h['x-dirouter-signature'];
    for (const other of [
      signedWebhookHeaders(body, 'whsec', 'ntf_1', 1_700_000_060_000),
      signedWebhookHeaders(body, 'whsec', 'ntf_2', 1_700_000_000_999),
      signedWebhookHeaders(`${body} `, 'whsec', 'ntf_1', 1_700_000_000_999),
    ])
      expect(signature(other)).not.toBe(signature(headers));
    // Without a secret the time and the id are still sent, and nothing claims to be a signature.
    expect(signedWebhookHeaders(body, null, 'ntf_1', 1_700_000_000_999)).toEqual({
      'content-type': 'application/json',
      'x-dirouter-timestamp': '1700000000',
      'x-dirouter-delivery': 'ntf_1',
    });
  });
});
