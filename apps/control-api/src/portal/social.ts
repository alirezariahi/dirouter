/**
 * Social sign-in of the portal that is not plain OIDC (card 36.4).
 *
 * - GitHub: OAuth 2 authorization code with `state` and PKCE (S256). GitHub issues no id_token,
 *   so the account id comes from `/user` and the address from `/user/emails`, where only the
 *   primary and verified one counts.
 * - Telegram: the Login Widget hands the browser a signed set of fields. The signature is
 *   HMAC-SHA256 over the sorted `key=value` lines, keyed with SHA-256 of the bot token; it is
 *   compared in constant time and the data must be recent, so an old capture cannot be replayed.
 *
 * Google is plain OIDC and reuses the organization SSO code (security/sso.service.ts).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { DiRouterError } from '@dirouter/shared';

const TIMEOUT_MS = 15_000;
const trimSlash = (url: string) => url.replace(/\/+$/, '');
const refused = (message: string) => new DiRouterError('unauthenticated', { message });

export interface GithubConfig {
  clientId: string;
  clientSecret: string;
  /** `https://github.com` (or a GitHub Enterprise address) and its API. */
  url: string;
  apiUrl: string;
}

export function githubAuthorizationUrl(
  config: Pick<GithubConfig, 'clientId' | 'url'>,
  input: { redirectUri: string; state: string; challenge: string },
): string {
  const url = new URL(`${trimSlash(config.url)}/login/oauth/authorize`);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', 'read:user user:email');
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface SocialProfile {
  /** The provider's stable account id. */
  subject: string;
  /** Present only when the provider vouches for the address. */
  email?: string | undefined;
  name: string;
}

async function githubJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw refused(`GitHub sign-in failed (HTTP ${String(response.status)})`);
  return response.json();
}

/** Exchanges the code (with the PKCE verifier) and reads the account and its verified address. */
export async function githubProfile(
  config: GithubConfig,
  input: { code: string; redirectUri: string; verifier: string },
): Promise<SocialProfile> {
  const token = (await githubJson(`${trimSlash(config.url)}/login/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.verifier,
    }),
  })) as { access_token?: unknown };
  if (typeof token.access_token !== 'string' || !token.access_token)
    throw refused('GitHub did not issue an access token');
  const headers = {
    authorization: `Bearer ${token.access_token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'DiRouter',
  };
  const api = trimSlash(config.apiUrl);
  const user = (await githubJson(`${api}/user`, { headers })) as {
    id?: unknown;
    login?: unknown;
    name?: unknown;
  };
  if (typeof user.id !== 'number' && typeof user.id !== 'string')
    throw refused('GitHub did not return an account');
  const emails = await githubJson(`${api}/user/emails`, { headers });
  const primary = (Array.isArray(emails) ? emails : []).find(
    (entry: unknown): entry is { email: string } => {
      const e = entry as { email?: unknown; primary?: unknown; verified?: unknown };
      return typeof e.email === 'string' && e.primary === true && e.verified === true;
    },
  );
  if (!primary) throw refused('The GitHub account has no verified primary email address');
  const login = typeof user.login === 'string' ? user.login : '';
  const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim() : login;
  return {
    subject: String(user.id),
    email: primary.email.toLowerCase(),
    name: (name || primary.email).slice(0, 100),
  };
}

/** How old Telegram login data may be. */
export const TELEGRAM_MAX_AGE_SECONDS = 600;

/** The fields Telegram signs; anything else in the request is not part of the signature. */
const TELEGRAM_FIELDS = [
  'auth_date',
  'first_name',
  'id',
  'last_name',
  'photo_url',
  'username',
] as const;

export type TelegramLogin = Partial<Record<(typeof TELEGRAM_FIELDS)[number], string>> & {
  hash: string;
};

/**
 * Checks the Login Widget's signature and age and returns the Telegram account. Telegram gives no
 * email address, so the profile has none.
 */
export function verifyTelegramLogin(
  data: TelegramLogin,
  botToken: string,
  now = Date.now(),
): SocialProfile {
  const check = TELEGRAM_FIELDS.filter((field) => data[field] !== undefined)
    .map((field) => `${field}=${String(data[field])}`)
    .join('\n');
  const secret = createHash('sha256').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  // One spelling of the hash everywhere: it is also the key that makes a signed set single use.
  const hash = data.hash.toLowerCase();
  const presented = /^[0-9a-f]{64}$/.test(hash) ? Buffer.from(hash, 'hex') : undefined;
  if (!presented || !timingSafeEqual(expected, presented))
    throw refused('The Telegram sign-in data is not signed by this bot');
  const authDate = Number(data.auth_date);
  const age = now / 1000 - authDate;
  if (!data.id || !Number.isFinite(authDate) || age > TELEGRAM_MAX_AGE_SECONDS || age < -60)
    throw refused('The Telegram sign-in data has expired; try again');
  const name = [data.first_name, data.last_name].filter(Boolean).join(' ').trim();
  return { subject: data.id, name: (name || data.username || `Telegram ${data.id}`).slice(0, 100) };
}
