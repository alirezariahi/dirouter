/**
 * Where control-api may send a person back to: the origins of DiRouter's own web apps (the
 * dashboard and the customer portal) and, per use, origins an operator configured on top. An
 * address elsewhere would be an open redirect (a payer or a user consenting to an MCP server
 * bounced to a phishing page, or an authorization code delivered to somebody else).
 */
import type { Env } from '../env.js';

/** The allowed origins: dashboard, portal and the comma-separated `extra` list. */
export function appOrigins(
  env: Pick<Env, 'PUBLIC_DASHBOARD_URL' | 'PUBLIC_PORTAL_URL'>,
  extra = '',
): Set<string> {
  return new Set(
    [env.PUBLIC_DASHBOARD_URL, env.PUBLIC_PORTAL_URL, ...extra.split(',')]
      .map((u) => u.trim())
      .filter(Boolean)
      .map((u) => new URL(u).origin),
  );
}

/** Whether `url` is an absolute URL on one of `origins`. */
export function onAppOrigin(url: string, origins: Set<string>): boolean {
  try {
    return origins.has(new URL(url).origin);
  } catch {
    return false;
  }
}
