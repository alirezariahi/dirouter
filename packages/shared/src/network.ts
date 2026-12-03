/**
 * Addresses a server must not reach on a tenant's behalf (SSRF): private, loopback, link-local
 * (cloud metadata), carrier-grade NAT, benchmarking, multicast and their IPv6 equivalents.
 */
import { BlockList, isIP } from 'node:net';

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  BLOCKED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 127], // unspecified and loopback
  ['64:ff9b::', 96], // NAT64
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const)
  BLOCKED.addSubnet(network, prefix, 'ipv6');

const RELAXED_ENVIRONMENTS = new Set(['development', 'test']);

/**
 * Whether the SSRF checks on addresses a tenant supplies are enforced: always, unless `NODE_ENV`
 * is set to exactly `development` or `test`. A local stack and the test suites run against mocks
 * on private addresses; everything else must hold the guard, including a deployment that forgot
 * to set `NODE_ENV` or set it to a name of its own (`staging`).
 *
 * `parsed` is the value the app's env schema produced and `environment` the process environment
 * with the variable itself: the schema turns an unset variable into `development`, which must not
 * switch the guard off.
 */
export function ssrfGuardEnforced(
  parsed: string | undefined,
  environment: { NODE_ENV?: string | undefined } = process.env,
): boolean {
  const relaxed = (value: string | undefined) =>
    value !== undefined && RELAXED_ENVIRONMENTS.has(value);
  return !(relaxed(parsed) && relaxed(environment.NODE_ENV));
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 4) return BLOCKED.check(address, 'ipv4');
  // IPv4-mapped IPv6 (`::ffff:a.b.c.d` or its hex form `::ffff:7f00:1`) is judged by its IPv4
  // address.
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address);
  if (mapped) {
    if (mapped[1]) return BLOCKED.check(mapped[1], 'ipv4');
    const high = Number.parseInt(mapped[2] ?? '0', 16);
    const low = Number.parseInt(mapped[3] ?? '0', 16);
    return BLOCKED.check(
      `${String(high >> 8)}.${String(high & 255)}.${String(low >> 8)}.${String(low & 255)}`,
      'ipv4',
    );
  }
  return BLOCKED.check(address, 'ipv6');
}
