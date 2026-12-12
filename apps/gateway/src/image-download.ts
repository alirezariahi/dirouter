/**
 * Downloads an image a provider answered with as a URL, for a client that asked for `b64_json`
 * (`/v1/images/*`). The gateway reads the bytes and hands them to the client, so the URL is an
 * SSRF target with read-back: it comes from the provider's answer, and a tenant's own
 * OpenAI-compatible provider (or any compromised upstream) can name the metadata service or an
 * internal service, directly or behind a redirect. Whoever operates the provider, the URL is not
 * trusted:
 *
 * - every hop goes through `webFetch` (upstream.ts): with the SSRF guard on, public addresses only
 *   for every organization, the platform one included, checked when connecting (DNS rebinding)
 *   and for IP literals;
 * - only http and https without credentials in the URL; a `data:` image URL is decoded, never
 *   fetched;
 * - redirects are followed by hand, at most three, each one checked again;
 * - one short deadline for the whole download, and the body is capped: a larger image is refused.
 */
import { webFetch } from './upstream.js';
import { checkUrl, readBounded } from './web/fetch.js';

/** Largest image downloaded for a `b64_json` answer (a 4K PNG stays well below it). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 30_000;
const MAX_IMAGE_REDIRECTS = 3;

/** Why an image could not be downloaded; the message is for the server log, not the client. */
export class ImageDownloadError extends Error {
  override readonly name = 'ImageDownloadError';
}

type Get = (url: string, init?: RequestInit) => Promise<Response>;

const DATA_IMAGE = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=\s]*)$/;

const blocked = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === 'EBLOCKED' || e.cause?.code === 'EBLOCKED';
};

/** The image at `url` as base64. Throws an ImageDownloadError when it cannot be had safely. */
export async function downloadImageBase64(
  url: string,
  options: { get?: Get; maxBytes?: number; timeoutMs?: number } = {},
): Promise<string> {
  const inline = DATA_IMAGE.exec(url.trim());
  if (inline) return (inline[1] ?? '').replace(/\s+/g, '');
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const deadline = AbortSignal.timeout(options.timeoutMs ?? IMAGE_TIMEOUT_MS);
  const get = options.get ?? webFetch();
  let target: URL;
  try {
    target = checkUrl(url);
  } catch (error) {
    throw new ImageDownloadError(`image URL refused: ${(error as Error).message}`);
  }
  for (let hop = 0; ; hop++) {
    let response: Response;
    try {
      response = await get(target.toString(), {
        headers: { accept: 'image/*' },
        redirect: 'manual',
        signal: deadline,
      });
    } catch (error) {
      if (blocked(error)) throw new ImageDownloadError(`${target.host} is not a public address`);
      if (deadline.aborted) throw new ImageDownloadError('image download timed out');
      throw new ImageDownloadError(`image download failed: ${(error as Error).message}`);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (!location) throw new ImageDownloadError('image redirect without a location');
      if (hop >= MAX_IMAGE_REDIRECTS) throw new ImageDownloadError('too many image redirects');
      try {
        target = checkUrl(new URL(location, target).toString());
      } catch (error) {
        throw new ImageDownloadError(`image redirect refused: ${(error as Error).message}`);
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ImageDownloadError(`image download failed (${String(response.status)})`);
    }
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ImageDownloadError(`image larger than ${String(maxBytes)} bytes`);
    }
    let read;
    try {
      read = await readBounded(response.body, maxBytes);
    } catch {
      if (deadline.aborted) throw new ImageDownloadError('image download timed out');
      throw new ImageDownloadError('image download was cut off');
    }
    if (read.truncated) throw new ImageDownloadError(`image larger than ${String(maxBytes)} bytes`);
    return read.bytes.toString('base64');
  }
}
