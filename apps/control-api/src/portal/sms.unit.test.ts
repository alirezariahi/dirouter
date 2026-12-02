/** The SMS senders against mock-provider's simulators (card 36.4); no real service is called. */
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { generateKey } from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { envSchema } from '../env.js';
import { CaptchaService, siteverifyCaptcha } from '../auth/captcha.js';
import { createSmsSender, smsConfigIssues } from './sms.js';

const mock = buildMock();
let base = '';

beforeAll(async () => {
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.server.address();
  base = `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`;
});
afterAll(() => mock.close());

const inbox = async (to: string) =>
  (
    (await (await fetch(`${base}/__mock/sms?to=${encodeURIComponent(to)}`)).json()) as {
      messages: { provider: string; code: string; template?: string }[];
    }
  ).messages;

describe('SMS senders', () => {
  it('kavenegar sends the code to the national number with its template', async () => {
    const sender = createSmsSender({
      provider: 'kavenegar',
      apiKey: 'kave-key',
      template: 'dirouter-otp',
      baseUrl: base,
    });
    await sender?.sendOtp('+989121230001', '123456');
    expect(await inbox('09121230001')).toEqual([
      expect.objectContaining({ provider: 'kavenegar', code: '123456', template: 'dirouter-otp' }),
    ]);
  });

  it('smsir sends the code as the CODE parameter of its template', async () => {
    const sender = createSmsSender({
      provider: 'smsir',
      apiKey: 'smsir-key',
      template: '4821',
      baseUrl: base,
    });
    await sender?.sendOtp('+989121230002', '654321');
    expect(await inbox('09121230002')).toEqual([
      expect.objectContaining({ provider: 'smsir', code: '654321', template: '4821' }),
    ]);
  });

  it('webhook posts the number and the code', async () => {
    const sender = createSmsSender({ provider: 'webhook', baseUrl: `${base}/sms/webhook` });
    await sender?.sendOtp('+989121230003', '111222');
    expect(await inbox('+989121230003')).toEqual([
      expect.objectContaining({ provider: 'webhook', code: '111222' }),
    ]);
  });

  it('a refused or unreachable service is an error, never a silent success', async () => {
    const refused = createSmsSender({
      provider: 'kavenegar',
      apiKey: 'fail-key',
      template: 't',
      baseUrl: base,
    });
    await expect(refused?.sendOtp('+989121230004', '1')).rejects.toThrow(/did not accept/);
    const badKey = createSmsSender({
      provider: 'smsir',
      apiKey: 'fail',
      template: '1',
      baseUrl: base,
    });
    await expect(badKey?.sendOtp('+989121230004', '1')).rejects.toThrow(/did not accept/);
    const down = createSmsSender({ provider: 'webhook', baseUrl: 'http://127.0.0.1:1/sms' });
    await expect(down?.sendOtp('+989121230004', '1')).rejects.toThrow(/did not accept/);
    expect(await inbox('09121230004')).toEqual([]);
  });

  it('is absent without configuration, and names what a provider still needs', () => {
    expect(createSmsSender(undefined)).toBeUndefined();
    expect(smsConfigIssues({ provider: 'kavenegar' })).toEqual(['SMS_API_KEY', 'SMS_TEMPLATE']);
    expect(smsConfigIssues({ provider: 'smsir', apiKey: 'k', template: 'name' })).toEqual([
      'SMS_TEMPLATE (a numeric template id)',
    ]);
    expect(smsConfigIssues({ provider: 'webhook' })).toEqual(['SMS_BASE_URL']);
    expect(smsConfigIssues({ provider: 'kavenegar', apiKey: 'k', template: 't' })).toEqual([]);
  });
});

describe('captcha verifier', () => {
  const required = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://x',
    VALKEY_URL: 'redis://x',
    MASTER_KEY: generateKey(),
    KEY_PEPPER: 'q'.repeat(32),
    JWT_SECRET: 'j'.repeat(32),
    INTERNAL_TOKEN: 'i'.repeat(32),
  };

  it('accepts the answer the service confirms and nothing else', async () => {
    const verifier = siteverifyCaptcha({
      provider: 'turnstile',
      secret: 'secret',
      verifyUrl: `${base}/captcha/siteverify`,
    });
    expect(await verifier.verify('mock-pass', '10.0.0.1')).toBe(true);
    expect(await verifier.verify('something-else')).toBe(false);
    const wrongSecret = siteverifyCaptcha({
      provider: 'hcaptcha',
      secret: 'fail-secret',
      verifyUrl: `${base}/captcha/siteverify`,
    });
    expect(await wrongSecret.verify('mock-pass')).toBe(false);
  });

  it('the service asks nothing when off and fails closed when the verifier is unreachable', async () => {
    const off = new CaptchaService(envSchema.parse(required));
    expect(off.enabled).toBe(false);
    expect(off.publicConfig()).toEqual({ enabled: false });
    await expect(off.assert(undefined)).resolves.toBeUndefined();

    const on = new CaptchaService(
      envSchema.parse({
        ...required,
        CAPTCHA_PROVIDER: 'turnstile',
        CAPTCHA_SITE_KEY: 'site-key',
        CAPTCHA_SECRET: 'secret',
        CAPTCHA_VERIFY_URL: 'http://127.0.0.1:1/siteverify',
      }),
    );
    expect(on.publicConfig()).toEqual({
      enabled: true,
      provider: 'turnstile',
      siteKey: 'site-key',
    });
    await expect(on.assert(undefined)).rejects.toMatchObject({ code: 'captcha_failed' });
    await expect(on.assert('mock-pass')).rejects.toMatchObject({ code: 'captcha_failed' });
  });

  it('a half-configured provider stops the start', () => {
    expect(() => envSchema.parse({ ...required, CAPTCHA_PROVIDER: 'turnstile' })).toThrow(
      /CAPTCHA_SITE_KEY/,
    );
    expect(() => envSchema.parse({ ...required, SMS_PROVIDER: 'kavenegar' })).toThrow(
      /SMS_API_KEY/,
    );
  });
});
