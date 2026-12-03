/**
 * Virtual key authentication (card 4.3): HMAC of the key and lookup in the in-memory snapshot, no I/O.
 */
import { BlockList, isIP } from 'node:net';

import type { VirtualKeyConfig } from '@dirouter/contracts';
import {
  AuthenticationError,
  DiRouterError,
  ForbiddenError,
  hashApiKey,
  timingSafeEqualHex,
} from '@dirouter/shared';

import type { LoadedConfig } from './config-store.js';

/** Prefix of the control API's management tokens (control-api/src/auth/management-token.ts). */
export const MANAGEMENT_KEY_PREFIX = 'drm_';

const allowlists = new WeakMap<VirtualKeyConfig, BlockList>();

function allowlistFor(key: VirtualKeyConfig): BlockList {
  let list = allowlists.get(key);
  if (!list) {
    list = new BlockList();
    for (const entry of key.ipAllowlist) {
      const [address = '', prefix] = entry.split('/');
      const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
      if (prefix !== undefined) list.addSubnet(address, Number(prefix), family);
      else list.addAddress(address, family);
    }
    allowlists.set(key, list);
  }
  return list;
}

export function extractApiKey(
  headers: Record<string, string | string[] | undefined>,
  queryKey?: string,
): string | undefined {
  const auth = headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth))
    return auth.replace(/^Bearer\s+/i, '').trim();
  const xKey = headers['x-api-key'];
  if (typeof xKey === 'string') return xKey.trim();
  // Gemini clients (Gemini CLI, Google SDKs) use `x-goog-api-key` or `?key=`.
  const googleKey = headers['x-goog-api-key'];
  if (typeof googleKey === 'string') return googleKey.trim();
  return queryKey?.trim() || undefined;
}

export function authenticate(
  config: LoadedConfig,
  rawKey: string | undefined,
  pepper: string,
  ip: string,
  now = Date.now(),
): VirtualKeyConfig {
  // A revocation reaches a gateway only with a new snapshot: past the operator's bound, a gateway
  // that lost control-api stops trusting the keys it knows (settings.maxConfigAgeSeconds).
  const maxAge = config.snapshot.settings.maxConfigAgeSeconds;
  if (maxAge !== undefined && (config.ageSeconds(now) ?? 0) > maxAge)
    throw new DiRouterError('service_unavailable', {
      message:
        'This gateway has not received configuration from the control plane recently enough to verify API keys; retry shortly',
    });
  if (!rawKey)
    throw new AuthenticationError('unauthenticated', {
      message: 'Missing API key (Authorization: Bearer or x-api-key)',
    });
  // A management key (`drm_…`, cards 23.6 and 36.3) manages keys through the control API; it is
  // not an API key and never sends model requests. Refused by its prefix, before any lookup, so
  // the answer says what is wrong instead of "invalid key".
  if (rawKey.startsWith(MANAGEMENT_KEY_PREFIX))
    throw new ForbiddenError('forbidden', {
      message:
        'A management key cannot send model requests; create an API key (dr-…) with it and use that',
    });
  const hash = hashApiKey(rawKey, pepper);
  const key = config.keysByHash.get(hash);
  // The Map lookup only finds the candidate; final verification is a constant-time comparison.
  if (!key?.enabled || !timingSafeEqualHex(hash, key.hash))
    throw new AuthenticationError('invalid_api_key');
  if (key.expiresAt && Date.parse(key.expiresAt) <= now)
    throw new AuthenticationError('api_key_expired');
  if (key.ipAllowlist.length > 0) {
    const address = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
    if (!allowlistFor(key).check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')) {
      throw new ForbiddenError('forbidden', { message: 'IP address not allowed for this key' });
    }
  }
  return key;
}
