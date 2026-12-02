/**
 * SMS one-time codes behind one interface (card 36.4), so the service can be swapped without
 * touching the sign-in code. `SMS_PROVIDER` picks the implementation:
 *
 * - `kavenegar`: Kavenegar's verify-lookup API (`SMS_API_KEY`, `SMS_TEMPLATE` = template name).
 * - `smsir`: SMS.ir's verify API (`SMS_API_KEY`, `SMS_TEMPLATE` = numeric template id whose
 *   parameter is called `CODE`).
 * - `webhook`: a JSON POST to `SMS_BASE_URL` with `{ to, code, text }`, for any other service
 *   behind a small adapter of the operator's own.
 *
 * `SMS_BASE_URL` replaces the service's address (tests point it at mock-provider's simulator).
 * A send that the service does not confirm throws; the caller then withdraws the code.
 */
import { DiRouterError } from '@dirouter/shared';

import { nationalPhone } from './phone.js';

export interface SmsSender {
  readonly name: string;
  /** Delivers the code to an E.164 number; rejects when the service did not accept it. */
  sendOtp(to: string, code: string): Promise<void>;
}

export const SMS_PROVIDERS = ['kavenegar', 'smsir', 'webhook'] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

export interface SmsConfig {
  provider: SmsProvider;
  apiKey?: string | undefined;
  template?: string | undefined;
  baseUrl?: string | undefined;
}

const TIMEOUT_MS = 10_000;
const failed = (name: string, reason: string) =>
  new DiRouterError('upstream_error', {
    message: `The SMS service (${name}) did not accept the message: ${reason}`,
  });
const trimSlash = (url: string) => url.replace(/\/+$/, '');

async function post(name: string, url: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw failed(name, error instanceof Error ? error.name : 'network error');
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw failed(name, `HTTP ${String(response.status)}`);
  return body;
}

function kavenegar(config: SmsConfig): SmsSender {
  const base = trimSlash(config.baseUrl ?? 'https://api.kavenegar.com');
  return {
    name: 'kavenegar',
    async sendOtp(to, code) {
      const body = (await post(
        'kavenegar',
        `${base}/v1/${encodeURIComponent(config.apiKey ?? '')}/verify/lookup.json`,
        {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            receptor: nationalPhone(to),
            token: code,
            template: config.template ?? '',
          }),
        },
      )) as { return?: { status?: number; message?: string } } | undefined;
      if (body?.return?.status !== 200)
        throw failed('kavenegar', `status ${String(body?.return?.status ?? 'unknown')}`);
    },
  };
}

function smsir(config: SmsConfig): SmsSender {
  const base = trimSlash(config.baseUrl ?? 'https://api.sms.ir');
  return {
    name: 'smsir',
    async sendOtp(to, code) {
      const body = (await post('smsir', `${base}/v1/send/verify`, {
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-api-key': config.apiKey ?? '',
        },
        body: JSON.stringify({
          mobile: nationalPhone(to),
          templateId: Number(config.template),
          parameters: [{ name: 'CODE', value: code }],
        }),
      })) as { status?: number } | undefined;
      if (body?.status !== 1) throw failed('smsir', `status ${String(body?.status ?? 'unknown')}`);
    },
  };
}

function webhook(config: SmsConfig): SmsSender {
  return {
    name: 'webhook',
    async sendOtp(to, code) {
      await post('webhook', config.baseUrl ?? '', {
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ to, code, text: `DiRouter code: ${code}` }),
      });
    },
  };
}

/** The sender for the configuration, or undefined when SMS is not set up. */
export function createSmsSender(config: SmsConfig | undefined): SmsSender | undefined {
  if (!config) return undefined;
  switch (config.provider) {
    case 'kavenegar':
      return kavenegar(config);
    case 'smsir':
      return smsir(config);
    case 'webhook':
      return webhook(config);
  }
}

/**
 * What the environment configures. A provider without what it needs (key, template or address) is
 * a mistake worth failing the start for, so this returns the missing names for the env schema.
 */
export function smsConfigIssues(config: SmsConfig): string[] {
  const missing: string[] = [];
  if (config.provider === 'webhook') {
    if (!config.baseUrl) missing.push('SMS_BASE_URL');
    return missing;
  }
  if (!config.apiKey) missing.push('SMS_API_KEY');
  if (!config.template) missing.push('SMS_TEMPLATE');
  if (config.provider === 'smsir' && config.template && !/^\d+$/.test(config.template))
    missing.push('SMS_TEMPLATE (a numeric template id)');
  return missing;
}
