/** Downloading a provider's image URL for a `b64_json` answer under the SSRF guard. */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { downloadImageBase64, ImageDownloadError } from './image-download.js';
import { configureUpstreamGuard, webFetch } from './upstream.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

/** A body of `size` bytes sent in 64 KiB pieces, without a content-length. */
function streamOf(size: number): Response {
  let left = size;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left <= 0) {
          controller.close();
          return;
        }
        const piece = Math.min(left, 65_536);
        left -= piece;
        controller.enqueue(new Uint8Array(piece));
      },
    }),
    { status: 200, headers: { 'content-type': 'image/png' } },
  );
}

describe('image download for b64_json', () => {
  afterEach(() => {
    configureUpstreamGuard({ enabled: false, platformOrganizationId: () => undefined });
  });
  afterAll(() => {
    configureUpstreamGuard({ enabled: false, platformOrganizationId: () => undefined });
  });

  it('downloads a public image, following a redirect by hand', async () => {
    const get = vi.fn((url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      return Promise.resolve(
        url === 'https://cdn.example.com/a.png'
          ? redirect('/b.png')
          : new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }),
      );
    });
    expect(await downloadImageBase64('https://cdn.example.com/a.png', { get })).toBe(
      PNG.toString('base64'),
    );
    expect(get.mock.calls.map((c) => c[0])).toEqual([
      'https://cdn.example.com/a.png',
      'https://cdn.example.com/b.png',
    ]);
  });

  it('decodes a data: image URL without fetching anything', async () => {
    const get = vi.fn();
    expect(
      await downloadImageBase64(`data:image/png;base64,${PNG.toString('base64')}`, { get }),
    ).toBe(PNG.toString('base64'));
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses schemes other than http(s) and URLs with credentials, without fetching', async () => {
    const get = vi.fn();
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/a.png',
      'gopher://127.0.0.1:6379/_INFO',
      'data:text/html;base64,PGgxPg==',
      'http://user:pw@example.com/a.png',
      'not a url',
      '',
    ])
      await expect(downloadImageBase64(url, { get })).rejects.toBeInstanceOf(ImageDownloadError);
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses a redirect to another scheme, and more than three redirects', async () => {
    await expect(
      downloadImageBase64('https://cdn.example.com/a.png', {
        get: () => Promise.resolve(redirect('file:///etc/passwd')),
      }),
    ).rejects.toThrow(/redirect refused/);
    let n = 0;
    const loop = vi.fn(() => Promise.resolve(redirect(`https://cdn.example.com/${String(++n)}`)));
    await expect(
      downloadImageBase64('https://cdn.example.com/a.png', { get: loop }),
    ).rejects.toThrow(/too many/);
    expect(loop).toHaveBeenCalledTimes(4);
  });

  it('refuses private, loopback and link-local addresses with the guard on, for every organization', async () => {
    configureUpstreamGuard({ enabled: true, platformOrganizationId: () => 'platform' });
    for (const url of [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://127.0.0.1:3000/internal/config',
      'http://10.0.0.7/a.png',
      'http://[::1]/a.png',
      // Resolved by the connect-time lookup guard.
      'http://localhost:3000/internal/config',
    ])
      await expect(downloadImageBase64(url, { timeoutMs: 5_000 })).rejects.toThrow(
        /not a public address/,
      );
  });

  it('refuses a public URL that redirects to a private address, checked again at that hop', async () => {
    configureUpstreamGuard({ enabled: true, platformOrganizationId: () => 'platform' });
    const guarded = webFetch();
    // The first hop answers like a public host would; every later hop goes through the real guard.
    const get = vi.fn((url: string, init?: RequestInit) =>
      url === 'https://images.example.com/a.png'
        ? Promise.resolve(redirect('http://control-api:3000/internal/requests'))
        : url.startsWith('http://control-api')
          ? Promise.resolve(redirect('http://169.254.169.254/latest/meta-data/'))
          : guarded(url, init),
    );
    await expect(
      downloadImageBase64('https://images.example.com/a.png', { get, timeoutMs: 5_000 }),
    ).rejects.toThrow(/not a public address/);
    expect(get.mock.calls.map((c) => c[0])).toEqual([
      'https://images.example.com/a.png',
      'http://control-api:3000/internal/requests',
      'http://169.254.169.254/latest/meta-data/',
    ]);
  });

  it('refuses an image larger than the cap, declared or streamed', async () => {
    await expect(
      downloadImageBase64('https://cdn.example.com/a.png', {
        maxBytes: 1_000,
        get: () =>
          Promise.resolve(
            new Response(new Uint8Array(10), {
              status: 200,
              headers: { 'content-length': '5000000' },
            }),
          ),
      }),
    ).rejects.toThrow(/larger than 1000 bytes/);
    await expect(
      downloadImageBase64('https://cdn.example.com/a.png', {
        maxBytes: 100_000,
        get: () => Promise.resolve(streamOf(1_000_000)),
      }),
    ).rejects.toThrow(/larger than 100000 bytes/);
    // Exactly at the cap is fine.
    expect(
      Buffer.from(
        await downloadImageBase64('https://cdn.example.com/a.png', {
          maxBytes: 100_000,
          get: () => Promise.resolve(streamOf(100_000)),
        }),
        'base64',
      ).length,
    ).toBe(100_000);
  });

  it('refuses an error status and gives up at the deadline', async () => {
    await expect(
      downloadImageBase64('https://cdn.example.com/a.png', {
        get: () => Promise.resolve(new Response('no', { status: 404 })),
      }),
    ).rejects.toThrow(/\(404\)/);
    await expect(
      downloadImageBase64('https://cdn.example.com/a.png', {
        timeoutMs: 50,
        get: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
      }),
    ).rejects.toThrow(/timed out/);
  });
});
