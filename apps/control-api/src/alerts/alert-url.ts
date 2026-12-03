/**
 * Outbound URL policy for notification channels (card 16.2); free of framework imports.
 *
 * Channel URLs are entered by organization admins and fetched by the server, so they are a
 * server-side request forgery vector. The policy:
 * - always: an absolute http(s) URL without embedded credentials;
 * - in production: https only, and every address the host resolves to must be public
 *   (no loopback, private, link-local, carrier-grade NAT, metadata or multicast ranges);
 * - in development: private hosts are allowed, because the dev stack posts to local mock services.
 *
 * A request to a URL an outsider entered goes through `safePost`, which connects to the addresses
 * this policy accepted and to no other (no second DNS answer, no redirect).
 *
 * The same helper is duplicated in apps/worker/src/alerts.ts (the worker cannot import from this
 * app); keep the two in sync.
 */
import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, includes the cloud metadata address 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3], // multicast and reserved
] as const)
  blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 127], // unspecified and loopback
  ['64:ff9b::', 96], // NAT64
  ['fc00::', 7], // unique local, includes fd00:ec2::254
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const)
  blocked.addSubnet(network, prefix, 'ipv6');

/** True for any address a production server must not be made to call. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return true;
  // IPv4-mapped IPv6 (`::ffff:a.b.c.d` or `::ffff:7f00:1`) is judged by its IPv4 address.
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address);
  if (mapped) {
    if (mapped[1]) return blocked.check(mapped[1], 'ipv4');
    const high = Number.parseInt(mapped[2] ?? '0', 16);
    const low = Number.parseInt(mapped[3] ?? '0', 16);
    return blocked.check(
      `${String(high >> 8)}.${String(high & 255)}.${String(low >> 8)}.${String(low & 255)}`,
      'ipv4',
    );
  }
  return blocked.check(address, 'ipv6');
}

export type UrlCheck = { ok: true } | { ok: false; error: string };

/** Syntax-level check, usable when a channel is saved (no network access). */
export function checkUrlSyntax(raw: unknown, production: boolean): UrlCheck {
  if (typeof raw !== 'string') return { ok: false, error: 'url must be a string' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'url is not a valid absolute URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { ok: false, error: 'url must use http or https' };
  if (url.username || url.password) return { ok: false, error: 'url must not contain credentials' };
  if (production && url.protocol !== 'https:') return { ok: false, error: 'url must use https' };
  return { ok: true };
}

export interface UrlPolicyOptions {
  /** Defaults to NODE_ENV === 'production'. */
  production?: boolean | undefined;
  /** Injected for tests; defaults to the system resolver. */
  lookup?: ((host: string) => Promise<{ address: string }[]>) | undefined;
}

/** Full check right before a request: syntax, then (production) every resolved address. */
export async function checkOutboundUrl(
  raw: unknown,
  options: UrlPolicyOptions = {},
): Promise<UrlCheck> {
  const target = await resolveOutboundUrl(raw, options);
  return target.ok ? { ok: true } : target;
}

/**
 * The full check, handing back what it looked at: the parsed URL and, in production, the
 * addresses that passed. A caller that connects to exactly those (`postPinned`) cannot be sent
 * elsewhere by a second DNS answer.
 */
export async function resolveOutboundUrl(
  raw: unknown,
  options: UrlPolicyOptions = {},
): Promise<OutboundTarget> {
  const production = options.production ?? process.env.NODE_ENV === 'production';
  const syntax = checkUrlSyntax(raw, production);
  if (!syntax.ok) return syntax;
  const url = new URL(raw as string);
  if (!production) return { ok: true, url, addresses: undefined };
  // URL keeps brackets around IPv6 literals.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      const lookup = options.lookup ?? ((name: string) => dnsLookup(name, { all: true }));
      addresses = (await lookup(host)).map((entry) => entry.address);
    } catch {
      return { ok: false, error: 'url host could not be resolved' };
    }
  }
  if (addresses.length === 0) return { ok: false, error: 'url host could not be resolved' };
  if (addresses.some(isBlockedAddress))
    return { ok: false, error: 'url host resolves to a private or reserved address' };
  return {
    ok: true,
    url,
    addresses: addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 })),
  };
}

/** An address that passed the policy; the request may connect to these and to nothing else. */
export interface CheckedAddress {
  address: string;
  family: 4 | 6;
}

export type OutboundTarget =
  { ok: true; url: URL; addresses: CheckedAddress[] | undefined } | { ok: false; error: string };

/**
 * `net` lookup that answers with the checked addresses instead of asking DNS again. Checking a
 * name and then letting the HTTP client resolve it a second time is a race the owner of the name
 * wins (DNS rebinding): the first answer is public, the second is 127.0.0.1 or the metadata
 * address. With this the connection can only go where the check looked.
 */
export function pinnedLookup(addresses: CheckedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const family = typeof options === 'object' ? options.family : options;
    const wanted = addresses.filter((entry) =>
      family !== 4 && family !== 6 ? true : entry.family === family,
    );
    const list = wanted.length > 0 ? wanted : addresses;
    const first = list[0];
    if (!first) callback(new Error('no checked address to connect to'), []);
    else if (typeof options === 'object' && options.all) callback(null, list);
    else callback(null, first.address, first.family);
  };
}

export interface PinnedPostInit {
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number | undefined;
}
export type PinnedPost = (
  url: URL,
  addresses: CheckedAddress[] | undefined,
  init: PinnedPostInit,
) => Promise<{ status: number }>;

/**
 * One POST over `node:http(s)` whose connection goes to `addresses` (undefined in development,
 * where nothing was checked and the system resolver is used). The TLS name and the Host header
 * stay the URL's host. No connection is reused, the answer's body is not read, and a redirect is
 * only ever a status code here: nothing follows it.
 */
export const postPinned: PinnedPost = (url, addresses, init) =>
  new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: 'POST',
        headers: { ...init.headers, 'content-length': String(Buffer.byteLength(init.body)) },
        // A pooled connection could have been opened to an address nobody checked this time.
        agent: false,
        signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
        ...(addresses ? { lookup: pinnedLookup(addresses) } : {}),
      },
      (response) => {
        response.destroy();
        resolve({ status: response.statusCode ?? 0 });
      },
    );
    request.on('error', reject);
    request.end(init.body);
  });

/**
 * A POST to a URL somebody outside entered (a customer's or a visitor's webhook): the policy is
 * applied, the connection is pinned to the addresses it accepted, and a redirect is a failure.
 */
export async function safePost(
  raw: string,
  init: PinnedPostInit,
  options: UrlPolicyOptions & { post?: PinnedPost | undefined } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const target = await resolveOutboundUrl(raw, options);
  if (!target.ok) return target;
  try {
    const { status } = await (options.post ?? postPinned)(target.url, target.addresses, init);
    if (status >= 300 && status < 400)
      return { ok: false, error: `redirects are not followed (HTTP ${String(status)})` };
    return status >= 200 && status < 300
      ? { ok: true }
      : { ok: false, error: `HTTP ${String(status)}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'delivery failed' };
  }
}

/**
 * Headers of a webhook to a customer or a status subscriber (the scheme of the operator's alert
 * channels, `sha256=<hmac of the body>`, is older and stays as it is).
 *
 * - `x-dirouter-timestamp`: seconds since the epoch when this request was made;
 * - `x-dirouter-delivery`: an id that stays the same when the same event is sent again;
 * - `x-dirouter-signature`: `v1=` and the HMAC-SHA256, in hex, of `<timestamp>.<delivery>.<body>`
 *   with the receiver's secret (left out when there is none).
 *
 * The time and the id are inside the signature, so a captured request cannot be sent again later
 * or relabelled: the receiver refuses an old timestamp and a delivery id it has already seen.
 */
export function signedWebhookHeaders(
  body: string,
  secret: string | null | undefined,
  deliveryId: string,
  nowMs = Date.now(),
): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    'content-type': 'application/json',
    'x-dirouter-timestamp': timestamp,
    'x-dirouter-delivery': deliveryId,
    ...(secret
      ? {
          'x-dirouter-signature': `v1=${createHmac('sha256', secret)
            .update(`${timestamp}.${deliveryId}.${body}`)
            .digest('hex')}`,
        }
      : {}),
  };
}
