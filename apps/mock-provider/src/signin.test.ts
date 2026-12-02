/** The sign-in simulators (card 36.4): SMS inbox, captcha siteverify and GitHub OAuth. */
import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { MockSms } from './signin.js';
import { buildServer } from './server.js';

const app = buildServer();
let base = '';

beforeAll(async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  base = `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`;
});
afterAll(() => app.close());

const form = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body),
  });
const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const inbox = async (to: string) =>
  (
    (await (await fetch(`${base}/__mock/sms?to=${encodeURIComponent(to)}`)).json()) as {
      messages: MockSms[];
    }
  ).messages;

describe('SMS simulators', () => {
  it('keeps a Kavenegar verify lookup in the inbox and refuses a bad key', async () => {
    const sent = await form('/v1/key-1/verify/lookup.json', {
      receptor: '09120000001',
      token: '123456',
      template: 'otp',
    });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ return: { status: 200 } });
    expect(await inbox('09120000001')).toEqual([
      expect.objectContaining({ provider: 'kavenegar', code: '123456', template: 'otp' }),
    ]);
    const refused = await form('/v1/fail-key/verify/lookup.json', {
      receptor: '09120000001',
      token: '1',
      template: 'otp',
    });
    expect(refused.status).toBe(403);
  });

  it('keeps an SMS.ir verify send and a webhook send in the inbox', async () => {
    const smsir = await json(
      '/v1/send/verify',
      { mobile: '09120000002', templateId: 7, parameters: [{ name: 'CODE', value: '654321' }] },
      { 'x-api-key': 'key-2' },
    );
    expect(await smsir.json()).toMatchObject({ status: 1 });
    expect((await json('/v1/send/verify', { mobile: '09120000002' })).status).toBe(401);
    expect((await json('/sms/webhook', { to: '+989120000003', code: '111222' })).status).toBe(200);
    expect(await inbox('09120000002')).toEqual([
      expect.objectContaining({ provider: 'smsir', code: '654321', template: '7' }),
    ]);
    expect(await inbox('+989120000003')).toEqual([
      expect.objectContaining({ provider: 'webhook', code: '111222' }),
    ]);
    expect((await fetch(`${base}/__mock/sms`, { method: 'DELETE' })).status).toBe(204);
    expect(await inbox('09120000002')).toEqual([]);
  });
});

describe('captcha simulator', () => {
  it('accepts only the passing answer with a good secret', async () => {
    const verify = async (secret: string, response: string) =>
      (
        (await (await form('/captcha/siteverify', { secret, response })).json()) as {
          success: boolean;
        }
      ).success;
    expect(await verify('secret', 'mock-pass')).toBe(true);
    expect(await verify('secret', 'wrong')).toBe(false);
    expect(await verify('fail-secret', 'mock-pass')).toBe(false);
  });
});

describe('GitHub OAuth simulator', () => {
  it('redirects with a code and exchanges it only with the matching PKCE verifier', async () => {
    const verifier = 'v'.repeat(43);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = new URL(`${base}/login/oauth/authorize`);
    authorize.search = new URLSearchParams({
      client_id: 'gh-client',
      redirect_uri: 'https://portal.example.test/oauth/callback',
      state: 'st-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();
    const redirect = await fetch(authorize, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    const back = new URL(redirect.headers.get('location') ?? '');
    expect(back.searchParams.get('state')).toBe('st-1');
    const code = back.searchParams.get('code') ?? '';

    const exchange = (codeVerifier: string, useCode: string) =>
      form('/login/oauth/access_token', {
        client_id: 'gh-client',
        client_secret: 'gh-secret',
        code: useCode,
        code_verifier: codeVerifier,
      }).then((res) => res.json() as Promise<{ access_token?: string; error?: string }>);
    // A wrong verifier burns the code, as a real authorization server does.
    expect((await exchange('wrong', code)).error).toBe('bad_verification_code');
    expect((await exchange(verifier, code)).error).toBe('bad_verification_code');

    const fresh = (
      (await (await json('/__mock/github/code', { clientId: 'gh-client', challenge })).json()) as {
        code: string;
      }
    ).code;
    const token = (await exchange(verifier, fresh)).access_token ?? '';
    expect(token).toMatch(/^gho_mock_/);

    await fetch(`${base}/__mock/github`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 42, login: 'octo', email: 'octo@example.com' }),
    });
    const headers = { authorization: `Bearer ${token}` };
    expect(await (await fetch(`${base}/user`, { headers })).json()).toMatchObject({
      id: 42,
      login: 'octo',
    });
    expect(await (await fetch(`${base}/user/emails`, { headers })).json()).toContainEqual({
      email: 'octo@example.com',
      primary: true,
      verified: true,
    });
    expect((await fetch(`${base}/user`)).status).toBe(401);
  });
});
