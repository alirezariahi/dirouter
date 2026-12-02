/**
 * Captcha on sign-up and sign-in (card 36.4), behind one interface so the service can be swapped.
 *
 * `CAPTCHA_PROVIDER` picks Cloudflare Turnstile, hCaptcha or Google reCAPTCHA. All three verify an
 * answer the same way: a form POST of the secret and the browser's token to a "siteverify"
 * address that answers `{ "success": true }`. `CAPTCHA_VERIFY_URL` replaces that address, which
 * also allows any self-hosted service that speaks the same protocol.
 *
 * Without a provider nothing is asked. With one, a missing, wrong or unverifiable answer is
 * refused: when the service cannot be reached the request fails closed.
 */
import { DiRouterError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { ENV, type Env } from '../env.js';

export const CAPTCHA_PROVIDERS = ['turnstile', 'hcaptcha', 'recaptcha'] as const;
export type CaptchaProvider = (typeof CAPTCHA_PROVIDERS)[number];

export interface CaptchaVerifier {
  readonly provider: string;
  /** Whether the service confirms the browser's answer. */
  verify(token: string, ip?: string): Promise<boolean>;
}

const VERIFY_URLS: Record<CaptchaProvider, string> = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  hcaptcha: 'https://api.hcaptcha.com/siteverify',
  recaptcha: 'https://www.google.com/recaptcha/api/siteverify',
};

/** A verifier of the shared "siteverify" protocol. */
export function siteverifyCaptcha(config: {
  provider: CaptchaProvider;
  secret: string;
  verifyUrl?: string | undefined;
}): CaptchaVerifier {
  const url = config.verifyUrl ?? VERIFY_URLS[config.provider];
  return {
    provider: config.provider,
    async verify(token, ip) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          secret: config.secret,
          response: token,
          ...(ip ? { remoteip: ip } : {}),
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return false;
      const body = (await response.json().catch(() => undefined)) as
        { success?: unknown } | undefined;
      return body?.success === true;
    },
  };
}

@Injectable()
export class CaptchaService {
  readonly #verifier: CaptchaVerifier | undefined;
  readonly #siteKey: string | undefined;

  constructor(@Inject(ENV) env: Env) {
    const { CAPTCHA_PROVIDER: provider, CAPTCHA_SECRET: secret } = env;
    this.#siteKey = env.CAPTCHA_SITE_KEY;
    this.#verifier =
      provider && secret
        ? siteverifyCaptcha({ provider, secret, verifyUrl: env.CAPTCHA_VERIFY_URL })
        : undefined;
  }

  get enabled(): boolean {
    return this.#verifier !== undefined;
  }

  /** What the browser needs to show the widget; the secret never leaves the server. */
  publicConfig(): { enabled: false } | { enabled: true; provider: string; siteKey: string } {
    return this.#verifier
      ? { enabled: true, provider: this.#verifier.provider, siteKey: this.#siteKey ?? '' }
      : { enabled: false };
  }

  /** Refuses the request unless the answer is confirmed; a no-op when captcha is off. */
  async assert(token: string | undefined, ip?: string): Promise<void> {
    if (!this.#verifier) return;
    if (!token)
      throw new DiRouterError('captcha_failed', { message: 'Solve the captcha and try again' });
    const ok = await this.#verifier.verify(token, ip).catch(() => false);
    if (!ok)
      throw new DiRouterError('captcha_failed', {
        message: 'The captcha answer was not accepted; try again',
      });
  }
}
