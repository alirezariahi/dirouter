import { baseEnvSchema, envBoolean, envKeyring, envPort } from '@dirouter/shared';
import { z } from 'zod';

import { smsConfigIssues } from './portal/sms.js';
import { parseTrustProxy } from './trust-proxy.js';

// Compose passes unset variables as empty strings; empty means "not configured".
const optionalString = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().optional(),
);

function trustProxySetting(value: string | undefined, ctx: z.RefinementCtx<string | undefined>) {
  try {
    return parseTrustProxy(value);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message });
    return z.NEVER;
  }
}

const envObject = baseEnvSchema.extend({
  PORT: envPort(3000),
  DATABASE_URL: z.string().min(1),
  VALKEY_URL: z.string().min(1),
  MASTER_KEY: envKeyring(),
  KEY_PEPPER: z.string().min(32),
  JWT_SECRET: z.string().min(32),
  INTERNAL_TOKEN: z.string().min(32),
  /**
   * Token the first-owner setup must carry (see auth/setup-token.ts). Optional: in production it
   * is derived from INTERNAL_TOKEN when unset; elsewhere setup needs no token unless this is set.
   */
  SETUP_TOKEN: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().min(16).optional(),
  ),
  /**
   * Proxies whose X-Forwarded-For is believed (see trust-proxy.ts): a hop count (default 1, the
   * bundled Traefik), a comma list of proxy addresses/CIDRs, or true/false.
   */
  TRUST_PROXY: z.string().optional().transform(trustProxySetting),
  /**
   * Serve the Swagger UI and the OpenAPI document at /api/docs. Unset (or empty) means on only
   * when NODE_ENV is explicitly `development` or `test` (see `apiDocsEnabled` in bootstrap.ts).
   */
  API_DOCS_ENABLED: z.preprocess(
    (value) => (value === '' ? undefined : value),
    envBoolean().optional(),
  ),
  /**
   * Absolute lifetime of a dashboard session in days: refreshing extends the refresh token, never
   * the session (refresh-token family) beyond this many days after its sign-in.
   */
  SESSION_MAX_LIFETIME_DAYS: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().min(1).max(365).default(30),
  ),
  DASHBOARD_ORIGIN: z.string().default('https://app.localhost'),
  PUBLIC_DASHBOARD_URL: z.string().default('https://app.localhost'),
  /** Gateway for testing the connection and discovering provider models (card 3.6). */
  GATEWAY_INTERNAL_URL: z.string().default('http://gateway:8080'),
  /** Public gateway origin written into generated agent configurations (card 20.5). */
  PUBLIC_GATEWAY_URL: z.string().default('https://api.localhost'),
  /** Provider plugins (card 21.2): the same folder and list the gateway loads. */
  PLUGINS_DIR: z.string().default('./plugins'),
  PLUGINS_ENABLED: z.string().default(''),
  /** Public origin of this API, used in payment callback URLs (card 19.2). */
  PUBLIC_API_URL: z.string().default('https://admin.localhost'),
  /** Extra origins a payment may send the payer back to (comma-separated; the dashboard is always allowed). */
  PAYMENT_RETURN_ORIGINS: optionalString,
  /** Self-service portal (card 19.5): its public URL and an optional OIDC sign-in (e.g. Google). */
  PUBLIC_PORTAL_URL: z.string().default('https://portal.localhost'),
  PORTAL_OIDC_ISSUER: optionalString,
  PORTAL_OIDC_CLIENT_ID: optionalString,
  PORTAL_OIDC_CLIENT_SECRET: optionalString,
  PORTAL_OIDC_NAME: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().default('SSO'),
  ),
  /**
   * Ready-made social sign-in of the portal (card 36.4). Each one is offered when its client id
   * and secret (Telegram: bot token and name) are set. The address variables exist for tests and
   * for GitHub Enterprise; their defaults are the public services.
   */
  PORTAL_GOOGLE_CLIENT_ID: optionalString,
  PORTAL_GOOGLE_CLIENT_SECRET: optionalString,
  PORTAL_GOOGLE_ISSUER: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://accounts.google.com'),
  ),
  PORTAL_GITHUB_CLIENT_ID: optionalString,
  PORTAL_GITHUB_CLIENT_SECRET: optionalString,
  PORTAL_GITHUB_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://github.com'),
  ),
  PORTAL_GITHUB_API_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://api.github.com'),
  ),
  PORTAL_TELEGRAM_BOT_TOKEN: optionalString,
  PORTAL_TELEGRAM_BOT_NAME: optionalString,
  /**
   * SMS one-time codes (card 36.4): `kavenegar`, `smsir` or `webhook` (see portal/sms.ts). While a
   * provider is set, the welcome credit needs a verified mobile number.
   */
  SMS_PROVIDER: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.enum(['kavenegar', 'smsir', 'webhook']).optional(),
  ),
  SMS_API_KEY: optionalString,
  SMS_TEMPLATE: optionalString,
  SMS_BASE_URL: z.preprocess((value) => (value === '' ? undefined : value), z.url().optional()),
  /** Captcha on sign-up and sign-in (card 36.4): `turnstile`, `hcaptcha` or `recaptcha`. */
  CAPTCHA_PROVIDER: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.enum(['turnstile', 'hcaptcha', 'recaptcha']).optional(),
  ),
  CAPTCHA_SITE_KEY: optionalString,
  CAPTCHA_SECRET: optionalString,
  CAPTCHA_VERIFY_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().optional(),
  ),
  ZARINPAL_MERCHANT_ID: optionalString,
  ZARINPAL_BASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://payment.zarinpal.com'),
  ),
  /** More Iranian gateways (card 35.4); each is offered only when its key is set. */
  ZIBAL_MERCHANT_ID: optionalString,
  ZIBAL_BASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://gateway.zibal.ir'),
  ),
  NEXTPAY_API_KEY: optionalString,
  NEXTPAY_BASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://nextpay.org'),
  ),
  VANDAR_API_KEY: optionalString,
  VANDAR_BASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://ipg.vandar.io'),
  ),
  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  STRIPE_BASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().default('https://api.stripe.com'),
  ),
  /**
   * Automatic exchange rate (card 35.3): a JSON endpoint, where the number is in its answer and
   * whether it is rials (IRR) or tomans (IRT) per USD. Empty means only the manual rate exists.
   */
  FX_RATE_URL: z.preprocess((value) => (value === '' ? undefined : value), z.url().optional()),
  FX_RATE_JSON_PATH: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().default('rate'),
  ),
  FX_RATE_UNIT: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.enum(['IRR', 'IRT']).default('IRR'),
  ),
  FX_RATE_REFRESH_MS: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().min(10_000).default(600_000),
  ),
  SMTP_URL: z.string().optional(),
  /** Telegram bot of customer notifications (card 36.2); the worker sends, this only reports it. */
  NOTIFY_TELEGRAM_BOT_TOKEN: optionalString,
  SMTP_FROM: z.string().default('DiRouter <noreply@localhost>'),
  /** OpenAI-compatible embeddings endpoint used by the pgvector semantic cache (card 13.2). */
  // Compose passes unset variables as empty strings; empty means "not configured".
  SEMANTIC_CACHE_EMBEDDING_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url().optional(),
  ),
  SEMANTIC_CACHE_EMBEDDING_KEY: z.string().optional(),
  SEMANTIC_CACHE_EMBEDDING_MODEL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().default('text-embedding-3-small'),
  ),
});

/**
 * Half-configured sign-in services (card 36.4) stop the start instead of failing at the first
 * customer: an SMS provider without what it needs, or a captcha without its keys.
 */
export const envSchema = envObject.superRefine((env, ctx) => {
  if (env.SMS_PROVIDER)
    for (const name of smsConfigIssues({
      provider: env.SMS_PROVIDER,
      apiKey: env.SMS_API_KEY,
      template: env.SMS_TEMPLATE,
      baseUrl: env.SMS_BASE_URL,
    }))
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: `SMS_PROVIDER=${env.SMS_PROVIDER} also needs ${name}`,
      });
  if (env.CAPTCHA_PROVIDER && !(env.CAPTCHA_SITE_KEY && env.CAPTCHA_SECRET))
    ctx.addIssue({
      code: 'custom',
      path: ['CAPTCHA_PROVIDER'],
      message: 'CAPTCHA_PROVIDER also needs CAPTCHA_SITE_KEY and CAPTCHA_SECRET',
    });
});

export type Env = z.infer<typeof envSchema>;

/** DI token for the validated env. */
export const ENV = Symbol('ENV');
