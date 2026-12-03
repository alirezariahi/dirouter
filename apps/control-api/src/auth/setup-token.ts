/**
 * Setup token: proof that whoever creates the first OWNER also controls the deployment.
 *
 * While no user exists, `POST /auth/setup` makes its caller the owner of the platform
 * organization. In production that call must carry this token, so publishing the admin host
 * before finishing setup no longer hands the platform to whoever reaches the form first.
 *
 * The token is `SETUP_TOKEN` when the operator sets one; otherwise, in production, it is derived
 * from `INTERNAL_TOKEN`, so every control-api replica agrees on it without shared state and only
 * someone with access to the deployment's secrets (or a shell in the container, see
 * `setup-token-cli.ts`) can produce it. The token is never written to the logs.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { Env } from '../env.js';

/** The command that prints the token inside the control-api container. */
export const SETUP_TOKEN_COMMAND = 'node dist/auth/setup-token-cli.js';

type TokenEnv = Pick<Env, 'NODE_ENV' | 'INTERNAL_TOKEN' | 'SETUP_TOKEN'>;

/** The token setup requires, or `undefined` when setup is open (development and tests). */
export function setupToken(env: TokenEnv): string | undefined {
  if (env.SETUP_TOKEN) return env.SETUP_TOKEN;
  if (env.NODE_ENV !== 'production') return undefined;
  return createHmac('sha256', env.INTERNAL_TOKEN)
    .update('dirouter:setup-token:v1')
    .digest('base64url')
    .slice(0, 32);
}

/** Constant-time comparison of the given token with the expected one. */
export function setupTokenMatches(expected: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}
