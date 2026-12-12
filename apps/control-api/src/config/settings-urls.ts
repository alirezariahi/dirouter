/**
 * The addresses in the gateway settings that the gateway connects to: the OTLP endpoints of
 * traces, metrics and logs (card 17.2 and 24.3), and the global outbound proxy. Checked whenever
 * the settings are written (PUT settings, or an import or rollback that changes them).
 *
 * - OTLP endpoints follow the shared outbound URL policy (`checkOutboundUrl`): an absolute
 *   http(s) URL without embedded credentials; where the policy is enforced also https only and a
 *   host that resolves to public addresses.
 * - The proxy may be http(s) or socks5 and may carry credentials (that is how proxies
 *   authenticate); where the policy is enforced its host must resolve to public addresses.
 *
 * `production` is the caller's decision. Only the owner of the platform organization can write
 * the settings, and the operator may point them at its own collector or proxy on the private
 * network (as with its own providers), so the service passes `ssrfGuardEnforced(...) && !platform`.
 */
import { checkOutboundUrl, type UrlPolicyOptions } from '@dirouter/shared';

import { assertPublicUrls, type Resolver } from '../providers/public-urls.js';

export interface SettingsUrlIssue {
  path: string;
  message: string;
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

/** Every problem with the settings' addresses; empty when they pass. */
export async function settingsUrlIssues(
  settings: unknown,
  options: { production: boolean; lookup?: UrlPolicyOptions['lookup']; resolve?: Resolver },
): Promise<SettingsUrlIssue[]> {
  const issues: SettingsUrlIssue[] = [];
  const root = isRecord(settings) ? settings : {};
  const tracing = isRecord(root.tracing) ? root.tracing : {};
  const endpoints: [string, unknown][] = [
    ['tracing.endpoint', tracing.endpoint],
    ['tracing.metrics.endpoint', isRecord(tracing.metrics) ? tracing.metrics.endpoint : undefined],
    ['tracing.logs.endpoint', isRecord(tracing.logs) ? tracing.logs.endpoint : undefined],
  ];
  for (const [path, value] of endpoints) {
    if (value === undefined || value === '') continue;
    const check = await checkOutboundUrl(value, {
      production: options.production,
      lookup: options.lookup,
    });
    if (!check.ok) issues.push({ path, message: check.error });
  }

  const proxy = isRecord(root.proxy) ? root.proxy.url : undefined;
  if (proxy !== undefined) {
    let url: URL | undefined;
    try {
      url = typeof proxy === 'string' ? new URL(proxy) : undefined;
    } catch {
      url = undefined;
    }
    if (!url || !url.hostname)
      issues.push({ path: 'proxy.url', message: 'proxy is not a valid absolute URL' });
    else if (!PROXY_PROTOCOLS.has(url.protocol))
      issues.push({ path: 'proxy.url', message: 'proxy must be http(s):// or socks5://' });
    else if (options.production)
      try {
        await assertPublicUrls([proxy as string], options.resolve);
      } catch (error) {
        issues.push({ path: 'proxy.url', message: (error as Error).message });
      }
  }
  return issues;
}
