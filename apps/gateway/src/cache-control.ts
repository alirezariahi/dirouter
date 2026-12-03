/**
 * Per-request cache control (card 43.1). Next to the existing bypass, a client can:
 *
 * - `x-dirouter-cache: refresh` (or `x-dirouter-cache-refresh: 1`): skip the lookup, call the
 *   provider, and store the fresh answer in place of the old one;
 * - `x-dirouter-cache-namespace: <name>`: keep its answers apart; two namespaces never read each
 *   other's entries, and a namespace can be purged on its own;
 * - `x-dirouter-cache-ttl: <seconds>`: keep this answer that long instead of the configured TTL
 *   (`0` means do not store it).
 *
 * The organization's TTL cap (`cacheMaxTtlSeconds` of the key) bounds every TTL, configured or
 * asked for.
 */
import type { VirtualKeyConfig } from '@dirouter/contracts';
import { CACHE_NAMESPACE_PATTERN, DiRouterError } from '@dirouter/shared';

/** Longest TTL a client may ask for: 30 days. */
export const MAX_CLIENT_TTL_SECONDS = 30 * 86_400;

export interface CacheDirectives {
  /** `bypass`: neither read nor write; `refresh`: write only; `default`: both. */
  mode: 'default' | 'bypass' | 'refresh';
  /** Empty when the request names none. */
  namespace: string;
  /** The client's TTL for this answer, before the organization's cap. */
  ttlSeconds?: number;
}

type Headers = Record<string, string | string[] | undefined>;

const one = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.trim();

/** The request's cache directives, or a 400 for a malformed namespace or TTL. */
export function cacheDirectivesOf(headers: Headers): CacheDirectives | DiRouterError {
  const cache = (one(headers['x-dirouter-cache']) ?? '').toLowerCase();
  const refreshHeader = (one(headers['x-dirouter-cache-refresh']) ?? '').toLowerCase();
  const bypass =
    cache === 'bypass' || (one(headers['cache-control']) ?? '').toLowerCase().includes('no-cache');
  const refresh = cache === 'refresh' || ['1', 'true', 'yes'].includes(refreshHeader);
  const namespace = one(headers['x-dirouter-cache-namespace']) ?? '';
  if (namespace !== '' && !CACHE_NAMESPACE_PATTERN.test(namespace))
    return new DiRouterError('invalid_request', {
      message:
        'x-dirouter-cache-namespace must be 1-64 characters of letters, digits, dot, underscore or dash',
      param: 'x-dirouter-cache-namespace',
      status: 400,
    });
  const ttlHeader = one(headers['x-dirouter-cache-ttl']);
  let ttlSeconds: number | undefined;
  if (ttlHeader !== undefined && ttlHeader !== '') {
    ttlSeconds = Number(ttlHeader);
    if (!/^\d+$/.test(ttlHeader) || ttlSeconds > MAX_CLIENT_TTL_SECONDS)
      return new DiRouterError('invalid_request', {
        message: `x-dirouter-cache-ttl must be a whole number of seconds between 0 and ${String(MAX_CLIENT_TTL_SECONDS)}`,
        param: 'x-dirouter-cache-ttl',
        status: 400,
      });
  }
  return {
    // Bypass wins over refresh: a client that asked not to touch the cache never writes to it.
    mode: bypass ? 'bypass' : refresh ? 'refresh' : 'default',
    namespace,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
  };
}

/** How long to keep an answer: the client's or the configured TTL, under the organization's cap. */
export function effectiveTtlSeconds(
  configured: number,
  directives: { ttlSeconds?: number | undefined },
  key: Pick<VirtualKeyConfig, 'cacheMaxTtlSeconds'>,
): number {
  const wanted = directives.ttlSeconds ?? configured;
  return key.cacheMaxTtlSeconds !== undefined ? Math.min(wanted, key.cacheMaxTtlSeconds) : wanted;
}

/** Whether the request may read the cache (a refresh only writes, a bypass does neither). */
export const readsCache = (d: CacheDirectives) => d.mode === 'default';
