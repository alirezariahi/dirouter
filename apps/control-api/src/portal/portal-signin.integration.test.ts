/**
 * Portal sign-in of card 36.4 against real Postgres and Valkey: mobile number with an SMS code,
 * the once-per-number welcome credit, send limits, the captcha, and Google, GitHub and Telegram.
 * The SMS service, the captcha and GitHub are mock-provider's simulators; Google is an in-process
 * OIDC provider. No real service is called.
 */
import { createHash, createHmac } from 'node:crypto';

import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { encrypt, generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { generateTotpSecret, totpCode } from '../auth/totp.js';
import { createApp } from '../bootstrap.js';
import { ENV, type Env, envSchema } from '../env.js';
import { MailService } from '../infra/mail.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import { decodeBody, type SmtpSink, startSmtpSink } from '../infra/smtp-sink.testing.js';
import { ValkeyService } from '../infra/valkey.service.js';
import {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_GAP_SECONDS,
  OTP_SENDS_PER_HOUR,
  OTP_SENDS_PER_IP_PER_HOUR,
  OTP_SENDS_RESERVED,
  phoneHash,
} from './phone.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PW = 'a-long-enough-password';
const PEPPER = 'q'.repeat(32);
const BOT_TOKEN = '4242:telegram-test-token';
const CAPTCHA = 'mock-pass';

interface Problem {
  code: string;
  detail: string;
}
interface SessionBody {
  accessToken: string;
  created?: boolean;
  user: { id: string; email: string };
}
interface Challenge {
  challengeId: string;
  phone: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

// Each test signs several accounts up (a password hash each), so the default 5 seconds is too
// little on a busy machine.
describe.skipIf(!DATABASE_URL || !VALKEY_URL)(
  'portal sign-in over HTTP (card 36.4)',
  { timeout: 60_000 },
  () => {
    let app: NestFastifyApplication;
    const mock = buildMock();
    let mockUrl = '';
    const idp = Fastify();
    let idpUrl = '';
    let nextIdentity: Record<string, unknown> = {};
    const codes = new Map<string, { nonce: string }>();
    let smtp: SmtpSink;
    let operator = '';
    let platform = '';

    const db = () => app.get(PrismaService).client;
    const valkey = () => app.get(ValkeyService).client;

    const inject = (
      method: string,
      url: string,
      opts: { token?: string; body?: unknown; cookie?: string; ip?: string } = {},
    ) =>
      app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: method as 'GET',
          url: `/api/v1/${url}`,
          remoteAddress: opts.ip ?? '10.36.0.1',
          headers: {
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
            ...(opts.cookie ? { cookie: opts.cookie } : {}),
          },
          ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
        });

    /** The newest code the SMS simulator received for a number (as Kavenegar gets it: 09…). */
    const smsCode = async (national: string) => {
      const res = await fetch(`${mockUrl}/__mock/sms?to=${national}`);
      const { messages } = (await res.json()) as { messages: { code: string }[] };
      return messages.at(-1)?.code ?? '';
    };
    const smsCount = async (national: string) => {
      const res = await fetch(`${mockUrl}/__mock/sms?to=${national}`);
      return ((await res.json()) as { messages: unknown[] }).messages.length;
    };
    /** Moves the codes already sent to a number into the past, so the pause between two is over. */
    const waitOutGap = async (e164: string, minutes = 2) => {
      const hash = phoneHash(e164, PEPPER);
      const rows = await db().phoneOtp.findMany({ where: { phoneHash: hash } });
      for (const row of rows)
        await db().phoneOtp.update({
          where: { id: row.id },
          data: { createdAt: new Date(row.createdAt.getTime() - minutes * 60_000) },
        });
      await valkey().del(`portal:otp:gap:${hash}`);
    };
    const start = (phone: string, ip: string, captchaToken: string | undefined = CAPTCHA) =>
      inject('POST', 'portal/phone/start', {
        ip,
        body: { phone, ...(captchaToken ? { captchaToken } : {}) },
      });
    const verify = (challengeId: string, code: string, ip: string, name?: string) =>
      inject('POST', 'portal/phone/verify', {
        ip,
        body: { challengeId, code, ...(name ? { name } : {}) },
      });
    /** Signs up (or in) with a number, start to session. */
    const phoneSession = async (phone: string, national: string, ip: string, name = 'Mobile') => {
      const started = await start(phone, ip);
      expect(started.statusCode, started.body).toBe(200);
      const res = await verify(
        started.json<Challenge>().challengeId,
        await smsCode(national),
        ip,
        name,
      );
      expect(res.statusCode, res.body).toBe(200);
      return res.json<SessionBody>();
    };
    const workspace = async (token: string) => {
      const me = (await inject('GET', 'auth/me', { token })).json<{
        emailVerified: boolean;
        hasEmail: boolean;
        phone: string | null;
        phoneVerified: boolean;
        verified: boolean;
        organizations: { id: string }[];
      }>();
      const org = me.organizations[0]?.id ?? '';
      const balance = async () =>
        (await inject('GET', `orgs/${org}/wallet`, { token })).json<{
          wallet: { balanceUsd: string };
        }>().wallet.balanceUsd;
      const createKey = async () => {
        const project = (await inject('GET', `orgs/${org}/projects`, { token }))
          .json<{ id: string; slug: string }[]>()
          .find((p) => p.slug === 'default');
        return inject('POST', `orgs/${org}/keys`, {
          token,
          body: { name: 'k', projectId: project?.id },
        });
      };
      return { me, org, balance, createKey };
    };
    /** An email sign-up whose address is verified through the emailed link. */
    const emailUser = async (email: string, ip: string) => {
      const res = await inject('POST', 'portal/signup', {
        ip,
        body: { name: 'Mail', email, password: PW, captchaToken: CAPTCHA },
      });
      expect(res.statusCode, res.body).toBe(201);
      const body = decodeBody(smtp.to(email).at(-1)?.raw ?? '');
      const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(body)?.[1] ?? '';
      expect((await inject('POST', 'portal/verify-email', { body: { token } })).statusCode).toBe(
        200,
      );
      return res.json<SessionBody>();
    };
    const linkStart = (token: string, phone: string, ip: string, captchaToken = CAPTCHA) =>
      inject('POST', 'portal/phone/link/start', {
        token,
        ip,
        body: { phone, ...(captchaToken ? { captchaToken } : {}) },
      });
    const linkPhone = async (token: string, phone: string, national: string, ip: string) => {
      const started = await linkStart(token, phone, ip);
      expect(started.statusCode, started.body).toBe(200);
      return inject('POST', 'portal/phone/link/verify', {
        token,
        ip,
        body: { challengeId: started.json<Challenge>().challengeId, code: await smsCode(national) },
      });
    };
    const welcomeGifts = (org: string) =>
      db().walletTransaction.count({ where: { idempotencyKey: `welcome:${org}` } });

    /** A provider sign-in up to the redirect: the authorization URL and the browser's cookie. */
    const oauthStart = async (provider: string) => {
      const res = await inject('POST', 'portal/oauth/start', { body: { provider } });
      expect(res.statusCode, res.body).toBe(200);
      return {
        url: new URL(res.json<{ authorizationUrl: string }>().authorizationUrl),
        cookie: String(res.headers['set-cookie']).split(';')[0] ?? '',
        setCookie: String(res.headers['set-cookie']),
      };
    };
    const oauthFinish = (code: string, state: string, cookie: string, ip = '10.36.5.1') =>
      inject('POST', 'portal/oauth/callback', { body: { code, state }, cookie, ip });

    const signTelegram = (fields: Record<string, string>, botToken = BOT_TOKEN) => {
      const check = Object.keys(fields)
        .sort()
        .map((key) => `${key}=${fields[key] ?? ''}`)
        .join('\n');
      const secret = createHash('sha256').update(botToken).digest();
      return { ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') };
    };

    beforeAll(async () => {
      await mock.listen({ port: 0, host: '127.0.0.1' });
      const ma = mock.server.address();
      mockUrl = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;

      const { publicKey, privateKey } = await generateKeyPair('RS256');
      const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
      idp.get('/.well-known/openid-configuration', () => ({
        issuer: idpUrl,
        authorization_endpoint: `${idpUrl}/authorize`,
        token_endpoint: `${idpUrl}/token`,
        jwks_uri: `${idpUrl}/jwks`,
      }));
      idp.get('/jwks', () => ({ keys: [jwk] }));
      idp.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string' },
        (_req, body, done) => {
          done(null, Object.fromEntries(new URLSearchParams(String(body))));
        },
      );
      idp.post<{ Body: Record<string, string> }>('/token', async (req, reply) => {
        const grant = codes.get(req.body.code ?? '');
        if (!grant || !req.body.code_verifier)
          return reply.status(400).send({ error: 'invalid_grant' });
        codes.delete(req.body.code ?? '');
        const idToken = await new SignJWT({ nonce: grant.nonce, ...nextIdentity })
          .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
          .setIssuer(idpUrl)
          .setAudience('google-client')
          .setSubject(typeof nextIdentity.sub === 'string' ? nextIdentity.sub : 'google-subject-1')
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(privateKey);
        return { id_token: idToken, access_token: 'x', token_type: 'Bearer' };
      });
      await idp.listen({ port: 0, host: '127.0.0.1' });
      const ia = idp.server.address();
      idpUrl = `http://127.0.0.1:${String(typeof ia === 'object' && ia ? ia.port : 0)}`;

      smtp = await startSmtpSink();
      app = await createApp(
        envSchema.parse({
          SMTP_URL: smtp.url,
          SMTP_FROM: 'DiRouter <noreply@portal.example.test>',
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          DATABASE_URL,
          VALKEY_URL,
          MASTER_KEY: generateKey(),
          KEY_PEPPER: PEPPER,
          JWT_SECRET: 'j'.repeat(32),
          INTERNAL_TOKEN: 'i'.repeat(32),
          PUBLIC_PORTAL_URL: 'https://portal.example.test',
          SMS_PROVIDER: 'kavenegar',
          SMS_API_KEY: 'kave-test-key',
          SMS_TEMPLATE: 'dirouter-otp',
          SMS_BASE_URL: mockUrl,
          CAPTCHA_PROVIDER: 'turnstile',
          CAPTCHA_SITE_KEY: 'site-key',
          CAPTCHA_SECRET: 'captcha-secret',
          CAPTCHA_VERIFY_URL: `${mockUrl}/captcha/siteverify`,
          PORTAL_GOOGLE_CLIENT_ID: 'google-client',
          PORTAL_GOOGLE_CLIENT_SECRET: 'google-secret',
          PORTAL_GOOGLE_ISSUER: idpUrl,
          PORTAL_GITHUB_CLIENT_ID: 'gh-client',
          PORTAL_GITHUB_CLIENT_SECRET: 'gh-secret',
          PORTAL_GITHUB_URL: mockUrl,
          PORTAL_GITHUB_API_URL: mockUrl,
          PORTAL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
          PORTAL_TELEGRAM_BOT_NAME: 'dirouter_test_bot',
        }),
      );
      await db().$executeRawUnsafe(
        'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, billing_settings, wallet_transactions, wallets, organizations, phone_otps, phone_welcome_grants CASCADE',
      );
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      const stale = [
        ...(await valkey().keys('portal:signups:*')),
        ...(await valkey().keys('portal:otp:*')),
        ...(await valkey().keys('portal:telegram:*')),
        ...(await valkey().keys('portal:oauth-mfa:*')),
        ...(await valkey().keys('dirouter:login:*')),
      ];
      if (stale.length > 0) await valkey().del(...stale);
      operator = (
        await inject('POST', 'auth/setup', {
          body: {
            organizationName: 'Operator',
            name: 'O',
            email: 'signin-op@example.com',
            password: PW,
          },
        })
      ).json<{ accessToken: string }>().accessToken;
      platform =
        (await inject('GET', 'auth/me', { token: operator })).json<{
          organizations: { id: string }[];
        }>().organizations[0]?.id ?? '';
      const opened = await inject('PUT', `orgs/${platform}/billing/settings`, {
        token: operator,
        body: {
          exchangeRates: {},
          providers: [],
          portal: { signupEnabled: true, welcomeCreditUsd: '1.5' },
        },
      });
      expect(opened.statusCode, opened.body).toBe(200);
    });

    afterAll(async () => {
      await app.close();
      await idp.close();
      await mock.close();
      await smtp.close();
    });

    it('the public configuration lists the sign-in methods and never a secret', async () => {
      const res = await inject('GET', 'portal/config');
      expect(res.json()).toMatchObject({
        signupEnabled: true,
        google: { enabled: true },
        github: { enabled: true },
        telegram: { enabled: true, botName: 'dirouter_test_bot' },
        phone: { enabled: true },
        captcha: { enabled: true, provider: 'turnstile', siteKey: 'site-key' },
        welcomeRequiresPhone: true,
      });
      for (const secret of ['captcha-secret', 'gh-secret', 'google-secret', BOT_TOKEN, 'kave-test'])
        expect(res.body).not.toContain(secret);
      expect((await inject('GET', 'auth/captcha')).json()).toEqual({
        enabled: true,
        provider: 'turnstile',
        siteKey: 'site-key',
      });
    });

    it('sign-up with a mobile number and an SMS code completes against the mock', async () => {
      const ip = '10.36.1.1';
      // The captcha comes first: no answer or a wrong one sends no SMS.
      const noCaptcha = await start('0912 111 0001', ip, '');
      expect(noCaptcha.statusCode).toBe(400);
      expect(noCaptcha.json<Problem>().code).toBe('captcha_failed');
      expect((await start('09121110001', ip, 'wrong-answer')).json<Problem>().code).toBe(
        'captcha_failed',
      );
      expect(await smsCount('09121110001')).toBe(0);
      expect((await start('021-22334455', ip)).statusCode).toBe(422);

      const started = await start('0912 111 0001', ip);
      expect(started.statusCode, started.body).toBe(200);
      const challenge = started.json<Challenge>();
      expect(challenge).toMatchObject({ phone: '+98912***0001', resendAfterSeconds: 60 });
      expect(started.body).not.toContain(await smsCode('09121110001'));
      const code = await smsCode('09121110001');
      expect(code).toMatch(/^\d{6}$/);

      // A new number needs a name; the same code still works once the form sends it.
      const nameless = await verify(challenge.challengeId, code, ip);
      expect(nameless.statusCode).toBe(422);
      const signedUp = await verify(challenge.challengeId, code, ip, 'Sara');
      expect(signedUp.statusCode, signedUp.body).toBe(200);
      expect(signedUp.headers['set-cookie']).toContain('dr_refresh=');
      expect(signedUp.json<SessionBody>().created).toBe(true);

      const account = await workspace(signedUp.json<SessionBody>().accessToken);
      expect(account.me).toMatchObject({
        phone: '+98912***0001',
        phoneVerified: true,
        verified: true,
        hasEmail: false,
        emailVerified: false,
      });
      // A verified number unlocks the welcome credit and API keys without an email address.
      expect(await account.balance()).toBe('1.50000000');
      expect((await account.createKey()).statusCode).toBe(201);
      const stored = await db().user.findUnique({ where: { phone: '+989121110001' } });
      expect(stored?.phoneVerifiedAt).toBeInstanceOf(Date);

      // The same number signs in to the same account afterwards, whatever its spelling.
      await waitOutGap('+989121110001');
      const again = await phoneSession('+98 912 111 0001', '09121110001', ip);
      expect(again.created).toBe(false);
      expect(again.user.id).toBe(signedUp.json<SessionBody>().user.id);
      expect(await account.balance()).toBe('1.50000000');
    });

    it('a code is stored hashed, works once, expires and locks after too many wrong answers', async () => {
      const ip = '10.36.1.2';
      const first = (await start('09121110010', ip)).json<Challenge>();
      const code = await smsCode('09121110010');
      const row = await db().phoneOtp.findUnique({ where: { id: first.challengeId } });
      expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(code);

      // Wrong answers count; after the cap even the right code is refused.
      const wrong = code === '000000' ? '000001' : '000000';
      for (let attempt = 1; attempt <= OTP_MAX_ATTEMPTS; attempt++) {
        const res = await verify(first.challengeId, wrong, ip, 'Lock');
        expect(res.statusCode).toBe(400);
        expect(res.json<Problem>().code).toBe('otp_invalid');
      }
      const locked = await verify(first.challengeId, code, ip, 'Lock');
      expect(locked.statusCode).toBe(400);
      expect(locked.json<Problem>().detail).toContain('Too many wrong attempts');
      expect(await db().user.findUnique({ where: { phone: '+989121110010' } })).toBeNull();

      // An expired code is refused.
      await waitOutGap('+989121110010');
      const second = (await start('09121110010', ip)).json<Challenge>();
      const secondCode = await smsCode('09121110010');
      await db().phoneOtp.update({
        where: { id: second.challengeId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const expired = await verify(second.challengeId, secondCode, ip, 'Late');
      expect(expired.statusCode).toBe(400);
      expect(expired.json<Problem>().detail).toContain('expired');

      // A newer code replaces the older one, and a used code does not work twice.
      await waitOutGap('+989121110010');
      const third = (await start('09121110010', ip)).json<Challenge>();
      const thirdCode = await smsCode('09121110010');
      await waitOutGap('+989121110010');
      const fourth = (await start('09121110010', ip)).json<Challenge>();
      expect((await verify(third.challengeId, thirdCode, ip, 'Old')).statusCode).toBe(400);
      const fourthCode = await smsCode('09121110010');
      expect((await verify(fourth.challengeId, fourthCode, ip, 'New')).statusCode).toBe(200);
      const reused = await verify(fourth.challengeId, fourthCode, ip, 'New');
      expect(reused.statusCode).toBe(400);
      expect(reused.json<Problem>().code).toBe('otp_invalid');
      expect((await verify('otp_unknown', '123456', ip)).statusCode).toBe(400);
    });

    it('sending codes is rate limited per number and per client address', async () => {
      const ip = '10.36.1.3';
      expect((await start('09121110020', ip)).statusCode).toBe(200);
      // A second code inside the pause is refused and says when to try again; no SMS goes out.
      const tooSoon = await start('+989121110020', ip);
      expect(tooSoon.statusCode).toBe(429);
      const retryAfter = Number(tooSoon.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(OTP_RESEND_GAP_SECONDS);
      expect(await smsCount('09121110020')).toBe(1);

      // After the pause more codes go out, up to the hourly cap of the number.
      const statuses: number[] = [];
      for (let i = 1; i < OTP_SENDS_PER_HOUR + 1; i++) {
        await waitOutGap('+989121110020');
        statuses.push((await start('0098 912 111 0020', ip)).statusCode);
      }
      expect(statuses).toEqual([...Array<number>(OTP_SENDS_PER_HOUR - 1).fill(200), 429]);
      expect(await smsCount('09121110020')).toBe(OTP_SENDS_PER_HOUR);
      // The cap is per number: another number from the same address still gets its code.
      expect((await start('09121110021', ip)).statusCode).toBe(200);

      // One address cannot spray codes over many numbers.
      const sprayIp = '10.36.1.4';
      await valkey().set(`portal:otp:ip:${sprayIp}`, String(OTP_SENDS_PER_IP_PER_HOUR), 'EX', 3600);
      const sprayed = await start('09121110022', sprayIp);
      expect(sprayed.statusCode).toBe(429);
      expect(await smsCount('09121110022')).toBe(0);
      // Verifying a number on an account is limited the same way.
      const mail = await emailUser('limits@example.com', '10.36.1.5');
      const link = () => linkStart(mail.accessToken, '09121110023', '10.36.1.5');
      expect((await link()).statusCode).toBe(200);
      expect((await link()).statusCode).toBe(429);
    });

    it('a code somebody else asks for a number neither cancels the owner’s code nor locks them out', async () => {
      const owner = '10.36.10.1';
      const stranger = '10.36.10.2';
      const mine = await start('09121110070', owner);
      expect(mine.statusCode, mine.body).toBe(200);
      const myCode = await smsCode('09121110070');

      // A stranger asks for a code to the same number right away, from elsewhere and from an
      // account: neither is held back by the owner's pause, and the owner's code stays alive.
      expect((await start('+98 912 111 0070', stranger)).statusCode).toBe(200);
      const account = await emailUser('otp-stranger@example.com', '10.36.10.3');
      expect((await linkStart(account.accessToken, '09121110070', '10.36.10.3')).statusCode).toBe(
        200,
      );
      expect(await smsCount('09121110070')).toBe(3);
      const signedIn = await verify(mine.json<Challenge>().challengeId, myCode, owner, 'Owner');
      expect(signedIn.statusCode, signedIn.body).toBe(200);

      // A requester's own new code still replaces its own earlier one.
      const backdate = (e164: string, ip: string) =>
        db()
          .$executeRaw`UPDATE phone_otps SET created_at = created_at - interval '2 minutes' WHERE phone_hash = ${phoneHash(e164, PEPPER)} AND ip = ${ip}`;
      const first = await start('09121110071', owner);
      const firstCode = await smsCode('09121110071');
      await backdate('+989121110071', owner);
      expect((await start('09121110071', owner)).statusCode).toBe(200);
      expect(
        (await verify(first.json<Challenge>().challengeId, firstCode, owner, 'X')).statusCode,
      ).toBe(400);

      // The stranger uses up the hourly cap of another number alone…
      const sent: number[] = [];
      for (let i = 0; i < OTP_SENDS_PER_HOUR + 1; i++) {
        sent.push((await start('09121110073', stranger)).statusCode);
        await backdate('+989121110073', stranger);
      }
      expect(sent).toEqual([...Array<number>(OTP_SENDS_PER_HOUR).fill(200), 429]);
      // …and its owner, who has not asked yet, still gets a code. What is kept back is small:
      // once it is used the number is closed for everyone, so the cap still bounds the SMS.
      for (let i = 0; i < OTP_SENDS_RESERVED; i++) {
        expect((await start('09121110073', owner)).statusCode).toBe(200);
        await backdate('+989121110073', owner);
      }
      expect((await start('09121110073', owner)).statusCode).toBe(429);
      expect((await start('09121110073', '10.36.10.4')).statusCode).toBe(429);
      expect(await smsCount('09121110073')).toBe(OTP_SENDS_PER_HOUR + OTP_SENDS_RESERVED);
    });

    it('verifying a number on an account needs the captcha like signing in with one', async () => {
      const mail = await emailUser('link-captcha@example.com', '10.36.10.5');
      const none = await linkStart(mail.accessToken, '09121110072', '10.36.10.5', '');
      expect(none.statusCode).toBe(400);
      expect(none.json<Problem>().code).toBe('captcha_failed');
      const robot = await linkStart(mail.accessToken, '09121110072', '10.36.10.5', 'robot');
      expect(robot.json<Problem>().code).toBe('captcha_failed');
      expect(await smsCount('09121110072')).toBe(0);
      expect((await linkStart(mail.accessToken, '09121110072', '10.36.10.5')).statusCode).toBe(200);
    });

    it('one number gets the welcome credit once: across accounts, spellings and re-registration', async () => {
      // The first account of the number gets the credit.
      const first = await phoneSession('09121110030', '09121110030', '10.36.2.1', 'First');
      const firstAccount = await workspace(first.accessToken);
      expect(await firstAccount.balance()).toBe('1.50000000');
      expect(await welcomeGifts(firstAccount.org)).toBe(1);

      // An email account waits for a number: a verified address alone gives no credit any more.
      const mail = await emailUser('second@example.com', '10.36.2.2');
      const mailAccount = await workspace(mail.accessToken);
      expect(mailAccount.me).toMatchObject({ emailVerified: true, phoneVerified: false });
      expect(await mailAccount.balance()).toBe('0.00000000');
      // The number of another account cannot be attached, however it is written.
      await waitOutGap('+989121110030');
      const taken = await linkPhone(
        mail.accessToken,
        '0098 912 111 0030',
        '09121110030',
        '10.36.2.2',
      );
      expect(taken.statusCode).toBe(409);
      expect(await mailAccount.balance()).toBe('0.00000000');

      // The first account is deleted and the same person registers again with the same number,
      // typed with Persian digits: a new account, but no second credit.
      await db().user.update({
        where: { id: first.user.id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await waitOutGap('+989121110030');
      const again = await phoneSession('۰۹۱۲۱۱۱۰۰۳۰', '09121110030', '10.36.2.3', 'Again');
      expect(again.created).toBe(true);
      expect(again.user.id).not.toBe(first.user.id);
      const againAccount = await workspace(again.accessToken);
      expect(againAccount.me.phoneVerified).toBe(true);
      expect(await againAccount.balance()).toBe('0.00000000');
      expect(await welcomeGifts(againAccount.org)).toBe(0);
      // Signing in again does not change that.
      await waitOutGap('+989121110030');
      await phoneSession('+989121110030', '09121110030', '10.36.2.3');
      expect(await againAccount.balance()).toBe('0.00000000');

      // A number nobody used before gives the email account its credit, exactly once.
      const linked = await linkPhone(mail.accessToken, '0912 111 0031', '09121110031', '10.36.2.2');
      expect(linked.statusCode, linked.body).toBe(200);
      expect(linked.json()).toEqual({ verified: true, phone: '+98912***0031' });
      expect(await mailAccount.balance()).toBe('1.50000000');
      expect(await welcomeGifts(mailAccount.org)).toBe(1);
      const relink = await linkStart(mail.accessToken, '09121110032', '10.36.2.2');
      expect(relink.statusCode).toBe(409);
      // The registry holds one row per number, keyed by a hash and not by the number itself.
      const grants = await db().phoneWelcomeGrant.findMany({
        where: { organizationId: { in: [firstAccount.org, againAccount.org, mailAccount.org] } },
      });
      expect(grants.map((g) => g.organizationId).sort()).toEqual(
        [firstAccount.org, mailAccount.org].sort(),
      );
      expect(JSON.stringify(grants)).not.toContain('9121110030');
    });

    it('a code of one account cannot verify a number for another account', async () => {
      const a = await emailUser('link-a@example.com', '10.36.2.5');
      const b = await emailUser('link-b@example.com', '10.36.2.6');
      const started = await linkStart(a.accessToken, '09121110040', '10.36.2.5');
      const body = {
        challengeId: started.json<Challenge>().challengeId,
        code: await smsCode('09121110040'),
      };
      const stolen = await inject('POST', 'portal/phone/link/verify', {
        token: b.accessToken,
        body,
      });
      expect(stolen.statusCode).toBe(400);
      // Nor can it be used to sign in: it was issued to verify, not to sign in.
      expect((await verify(body.challengeId, body.code, '10.36.2.6', 'X')).statusCode).toBe(400);
      expect((await inject('POST', 'portal/phone/link/verify', { body })).statusCode).toBe(401);
    });

    it('the captcha guards email sign-up and password sign-in', async () => {
      const signup = (captchaToken?: string) =>
        inject('POST', 'portal/signup', {
          ip: '10.36.3.1',
          body: {
            name: 'Cap',
            email: 'captcha@example.com',
            password: PW,
            ...(captchaToken ? { captchaToken } : {}),
          },
        });
      expect((await signup()).json<Problem>().code).toBe('captcha_failed');
      expect((await signup('robot')).json<Problem>().code).toBe('captcha_failed');
      expect(await db().user.findUnique({ where: { email: 'captcha@example.com' } })).toBeNull();
      expect((await signup(CAPTCHA)).statusCode).toBe(201);

      const login = (captchaToken?: string, password = PW) =>
        inject('POST', 'auth/login', {
          ip: '10.36.3.1',
          body: {
            email: 'captcha@example.com',
            password,
            ...(captchaToken ? { captchaToken } : {}),
          },
        });
      const refused = await login();
      expect(refused.statusCode).toBe(400);
      expect(refused.json<Problem>().code).toBe('captcha_failed');
      // Without a solved captcha the password is not even looked at: no failure is counted.
      expect(await valkey().keys('dirouter:login:ip:10.36.3.1')).toEqual([]);
      expect((await login(CAPTCHA, 'wrong-password')).statusCode).toBe(401);
      expect((await login(CAPTCHA)).statusCode).toBe(200);
    });

    it('Google: state, PKCE and the browser binding; a verified address signs up and in', async () => {
      const begin = async () => {
        const flow = await oauthStart('google');
        const code = `g-${String(Math.random())}`;
        codes.set(code, { nonce: flow.url.searchParams.get('nonce') ?? '' });
        return { ...flow, code, state: flow.url.searchParams.get('state') ?? '' };
      };
      const flow = await begin();
      expect(flow.url.origin).toBe(idpUrl);
      expect(flow.url.searchParams.get('client_id')).toBe('google-client');
      expect(flow.url.searchParams.get('scope')).toBe('openid email profile');
      expect(flow.url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(flow.url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(flow.state.length).toBeGreaterThanOrEqual(32);
      expect(flow.setCookie).toContain('HttpOnly');

      nextIdentity = {
        sub: 'g-100',
        email: 'Gina@Example.com',
        email_verified: true,
        name: 'Gina',
      };
      const first = await oauthFinish(flow.code, flow.state, flow.cookie);
      expect(first.statusCode, first.body).toBe(200);
      const user = first.json<SessionBody>().user;
      expect(user.email).toBe('gina@example.com');
      expect(
        await db().userIdentity.findUnique({
          where: { provider_subject: { provider: 'google', subject: 'g-100' } },
        }),
      ).toMatchObject({ userId: user.id });
      // The state works once, and not from another browser.
      expect((await oauthFinish(flow.code, flow.state, flow.cookie)).statusCode).toBe(400);
      const other = await begin();
      expect((await oauthFinish(other.code, other.state, '')).statusCode).toBe(400);
      const stolen = await begin();
      expect((await oauthFinish(stolen.code, stolen.state, flow.cookie)).statusCode).toBe(400);

      // The identity finds the account again even if the address at the provider changed.
      nextIdentity = { sub: 'g-100', email: 'gina.new@example.com', email_verified: true };
      const again = await begin();
      expect(
        (await oauthFinish(again.code, again.state, again.cookie)).json<SessionBody>().user.id,
      ).toBe(user.id);
      nextIdentity = { sub: 'g-200', email: 'unverified@example.com', email_verified: false };
      const unverified = await begin();
      expect(
        (await oauthFinish(unverified.code, unverified.state, unverified.cookie)).statusCode,
      ).toBe(401);
      // With SMS codes on, a social account still needs a number for the welcome credit.
      const account = await workspace(first.json<SessionBody>().accessToken);
      expect(account.me).toMatchObject({ emailVerified: true, verified: true });
      expect(await account.balance()).toBe('0.00000000');
      expect((await account.createKey()).statusCode).toBe(201);
      // The operator's own account is not reachable through the public portal.
      nextIdentity = { sub: 'g-300', email: 'signin-op@example.com', email_verified: true };
      const op = await begin();
      expect((await oauthFinish(op.code, op.state, op.cookie)).statusCode).toBe(403);
      expect(
        (await inject('POST', 'portal/oauth/start', { body: { provider: 'oidc' } })).statusCode,
      ).toBe(404);
    });

    /** A Google sign-in of `identity`, start to callback. */
    const googleSignIn = async (
      identity: Record<string, unknown>,
      ip: string,
      extra: Record<string, string> = {},
    ) => {
      const flow = await oauthStart('google');
      const code = `g-${String(Math.random())}`;
      codes.set(code, { nonce: flow.url.searchParams.get('nonce') ?? '' });
      nextIdentity = identity;
      const state = flow.url.searchParams.get('state') ?? '';
      const res = await inject('POST', 'portal/oauth/callback', {
        body: { code, state, ...extra },
        cookie: flow.cookie,
        ip,
      });
      return { res, code, state, cookie: flow.cookie };
    };
    const passwordLogin = (email: string, ip: string, mfaCode?: string) =>
      inject('POST', 'auth/login', {
        ip,
        body: { email, password: PW, captchaToken: CAPTCHA, ...(mfaCode ? { mfaCode } : {}) },
      });

    it('an unverified sign-up with somebody else’s address loses the account to the real owner', async () => {
      // The attacker registers the victim's address first and never opens the emailed link.
      const squat = await inject('POST', 'portal/signup', {
        ip: '10.36.8.1',
        body: {
          name: 'Squatter',
          email: 'victim@example.com',
          password: PW,
          captchaToken: CAPTCHA,
        },
      });
      expect(squat.statusCode, squat.body).toBe(201);
      const squatter = squat.json<SessionBody>();
      const refreshCookie = String(squat.headers['set-cookie']).split(';')[0] ?? '';
      expect(refreshCookie).toContain('dr_refresh=');
      const link =
        /verify-email\?token=([A-Za-z0-9_-]+)/.exec(
          decodeBody(smtp.to('victim@example.com').at(-1)?.raw ?? ''),
        )?.[1] ?? '';
      expect(link).not.toBe('');
      await db().userMfa.create({
        data: { id: 'mfa_squatter', userId: squatter.user.id, secretEnc: 'x', enabled: true },
      });

      // The victim arrives with Google, which vouches for the address.
      const { res } = await googleSignIn(
        { sub: 'g-victim', email: 'victim@example.com', email_verified: true, name: 'Victim' },
        '10.36.8.2',
      );
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<SessionBody>().user.id).toBe(squatter.user.id);
      const stored = await db().user.findUnique({
        where: { id: squatter.user.id },
        include: { identities: true, mfa: true },
      });
      expect(stored?.emailVerifiedAt).toBeInstanceOf(Date);
      expect(stored?.identities).toEqual([
        expect.objectContaining({ provider: 'google', subject: 'g-victim' }),
      ]);
      expect(stored?.mfa).toBeNull();

      // Nothing the attacker holds opens the account any more.
      expect((await passwordLogin('victim@example.com', '10.36.8.1')).statusCode).toBe(401);
      expect(
        (await inject('POST', 'auth/refresh', { cookie: refreshCookie, ip: '10.36.8.1' }))
          .statusCode,
      ).toBe(401);
      expect(
        await db().refreshToken.count({ where: { userId: squatter.user.id, revokedAt: null } }),
      ).toBe(1);
      expect(
        (await inject('POST', 'portal/verify-email', { body: { token: link } })).statusCode,
      ).toBe(400);
      expect(
        await db().auditLog.count({
          where: { action: 'portal.unverified_account_claimed', targetId: squatter.user.id },
        }),
      ).toBe(1);
    });

    it('an invited account nobody verified is never handed to whoever proves its address', async () => {
      // A workspace owner invites the victim's address; the email does not go out, so the owner
      // gets the link and accepts it with a password of their own.
      const owner = await emailUser('inviter@example.com', '10.36.8.5');
      const workspace =
        (await inject('GET', 'auth/me', { token: owner.accessToken })).json<{
          organizations: { id: string }[];
        }>().organizations[0]?.id ?? '';
      const send = vi
        .spyOn(app.get(MailService), 'send')
        .mockResolvedValueOnce({ ok: false, error: 'refused' });
      const invite = await inject('POST', `orgs/${workspace}/invitations`, {
        token: owner.accessToken,
        body: { email: 'invited-victim@example.com', role: 'OWNER' },
      });
      send.mockRestore();
      expect(invite.statusCode, invite.body).toBe(201);
      const accepted = await inject('POST', 'auth/invitations/accept', {
        body: { token: invite.json<{ token: string }>().token, name: 'Victim', password: PW },
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const planted = accepted.json<SessionBody>().user.id;
      expect((await db().user.findUniqueOrThrow({ where: { id: planted } })).emailVerifiedAt).toBe(
        null,
      );

      // The victim arrives with Google: the account is not theirs to take, and they do not land
      // in the inviter's workspace.
      const { res } = await googleSignIn(
        { sub: 'g-invited', email: 'invited-victim@example.com', email_verified: true },
        '10.36.8.6',
      );
      expect(res.statusCode, res.body).toBe(403);
      expect(await db().userIdentity.count({ where: { userId: planted } })).toBe(0);
      expect(
        await db().refreshToken.count({ where: { userId: planted, revokedAt: null } }),
      ).toBeGreaterThan(0);
    });

    it('an account that verified its address keeps its password when Google is attached', async () => {
      const mail = await emailUser('kept@example.com', '10.36.8.3');
      const { res } = await googleSignIn(
        { sub: 'g-kept', email: 'kept@example.com', email_verified: true },
        '10.36.8.4',
      );
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<SessionBody>().user.id).toBe(mail.user.id);
      expect((await passwordLogin('kept@example.com', '10.36.8.3')).statusCode).toBe(200);
      expect(
        await db().auditLog.count({
          where: { action: 'portal.unverified_account_claimed', targetId: mail.user.id },
        }),
      ).toBe(0);
    });

    it('Google does not open an account whose organization enforces single sign-on', async () => {
      const mail = await emailUser('sso-only@example.com', '10.36.9.1');
      await db().organization.create({
        data: {
          id: 'org_sso_only_test',
          name: 'Corp',
          slug: 'corp-sso-only-test',
          passwordLoginDisabled: true,
          memberships: {
            create: { id: 'mem_sso_only_test', userId: mail.user.id, role: 'MEMBER' },
          },
          ssoConnections: {
            create: {
              id: 'sso_only_test',
              name: 'Corp IdP',
              issuer: 'https://idp.corp.example.test',
              clientId: 'corp',
              clientSecretEnc: 'x',
            },
          },
        },
      });
      // The password is refused for this account, and so is a provider that is not its IdP.
      const password = await passwordLogin('sso-only@example.com', '10.36.9.1');
      expect(password.json<Problem>().code).toBe('sso_required');
      const sessions = await db().refreshToken.count({ where: { userId: mail.user.id } });
      const { res } = await googleSignIn(
        { sub: 'g-sso-only', email: 'sso-only@example.com', email_verified: true },
        '10.36.9.2',
      );
      expect(res.statusCode, res.body).toBe(401);
      expect(res.json<Problem>().code).toBe('sso_required');
      expect(await db().refreshToken.count({ where: { userId: mail.user.id } })).toBe(sessions);
      expect(await db().userIdentity.count({ where: { userId: mail.user.id } })).toBe(0);
    });

    it('Google asks for the second factor of an account that has one, and attaches nothing before', async () => {
      const ip = '10.36.9.3';
      const mail = await emailUser('mfa-google@example.com', ip);
      const secret = generateTotpSecret();
      await db().userMfa.create({
        data: {
          id: 'mfa_google_test',
          userId: mail.user.id,
          secretEnc: encrypt(app.get<Env>(ENV).MASTER_KEY, secret, mail.user.id),
          enabled: true,
        },
      });
      const sessions = () => db().refreshToken.count({ where: { userId: mail.user.id } });
      const before = await sessions();
      const first = await googleSignIn(
        { sub: 'g-mfa', email: 'mfa-google@example.com', email_verified: true },
        ip,
      );
      expect(first.res.statusCode, first.res.body).toBe(401);
      expect(first.res.json<Problem>().code).toBe('mfa_required');
      // The browser keeps its cookie for the second call; no session and no identity yet.
      expect(first.res.headers['set-cookie']).toBeUndefined();
      expect(await sessions()).toBe(before);
      expect(await db().userIdentity.count({ where: { userId: mail.user.id } })).toBe(0);

      const again = (mfaCode: string | undefined, cookie = first.cookie) =>
        inject('POST', 'portal/oauth/callback', {
          body: { code: first.code, state: first.state, ...(mfaCode ? { mfaCode } : {}) },
          cookie,
          ip,
        });
      expect((await again(undefined)).json<Problem>().code).toBe('mfa_required');
      const code = totpCode(secret);
      const wrong = await again(code === '000000' ? '000001' : '000000');
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json<Problem>().code).toBe('invalid_credentials');
      // Another browser cannot finish it, even with the right code.
      expect((await again(code, '')).statusCode).toBe(400);
      expect(await sessions()).toBe(before);

      const done = await again(code);
      expect(done.statusCode, done.body).toBe(200);
      expect(done.json<SessionBody>().user.id).toBe(mail.user.id);
      expect(await sessions()).toBe(before + 1);
      expect(
        await db().userIdentity.findUnique({
          where: { provider_subject: { provider: 'google', subject: 'g-mfa' } },
        }),
      ).toMatchObject({ userId: mail.user.id });
      // Finished once: the same call does not open a second session.
      expect((await again(code)).statusCode).toBe(400);

      // GitHub goes through the same gate.
      await fetch(`${mockUrl}/__mock/github`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 777, login: 'mfa', email: 'mfa-google@example.com' }),
      });
      const flow = await oauthStart('github');
      const issued = await fetch(`${mockUrl}/__mock/github/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: flow.url.searchParams.get('client_id'),
          challenge: flow.url.searchParams.get('code_challenge'),
        }),
      });
      const github = await oauthFinish(
        ((await issued.json()) as { code: string }).code,
        flow.url.searchParams.get('state') ?? '',
        flow.cookie,
        ip,
      );
      expect(github.statusCode).toBe(401);
      expect(github.json<Problem>().code).toBe('mfa_required');
      expect(await sessions()).toBe(before + 1);
    });

    it('GitHub: PKCE is enforced by the provider and only a verified primary address counts', async () => {
      const setAccount = (account: Record<string, unknown>) =>
        fetch(`${mockUrl}/__mock/github`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(account),
        });
      /** What the browser would bring back: a code bound to the challenge of this sign-in. */
      const begin = async (challenge?: string) => {
        const flow = await oauthStart('github');
        const res = await fetch(`${mockUrl}/__mock/github/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            clientId: flow.url.searchParams.get('client_id'),
            challenge: challenge ?? flow.url.searchParams.get('code_challenge'),
          }),
        });
        const { code } = (await res.json()) as { code: string };
        return { ...flow, code, state: flow.url.searchParams.get('state') ?? '' };
      };
      await setAccount({ id: 501, login: 'octo', name: 'Octo Cat', email: 'Octo@Example.com' });
      const flow = await begin();
      expect(flow.url.pathname).toBe('/login/oauth/authorize');
      expect(flow.url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(flow.url.searchParams.get('redirect_uri')).toBe(
        'https://portal.example.test/oauth/callback',
      );
      const first = await oauthFinish(flow.code, flow.state, flow.cookie, '10.36.5.2');
      expect(first.statusCode, first.body).toBe(200);
      const user = first.json<SessionBody>().user;
      expect(user.email).toBe('octo@example.com');
      const stored = await db().user.findUnique({
        where: { id: user.id },
        include: { identities: true },
      });
      expect(stored?.emailVerifiedAt).toBeInstanceOf(Date);
      expect(stored?.identities).toEqual([
        expect.objectContaining({ provider: 'github', subject: '501' }),
      ]);
      const again = await begin();
      expect(
        (await oauthFinish(again.code, again.state, again.cookie, '10.36.5.2')).json<SessionBody>()
          .user.id,
      ).toBe(user.id);

      // A code that was issued for another challenge fails at the provider: our verifier is sent.
      const mismatch = await begin('challenge-of-somebody-else');
      expect(
        (await oauthFinish(mismatch.code, mismatch.state, mismatch.cookie, '10.36.5.2')).statusCode,
      ).toBe(401);
      const unbound = await begin();
      expect((await oauthFinish(unbound.code, unbound.state, '', '10.36.5.2')).statusCode).toBe(
        400,
      );
      // An unverified address at GitHub creates nothing.
      await setAccount({ id: 502, login: 'ghost', email: 'ghost@example.com', verified: false });
      const ghost = await begin();
      expect(
        (await oauthFinish(ghost.code, ghost.state, ghost.cookie, '10.36.5.2')).statusCode,
      ).toBe(401);
      expect(await db().user.findUnique({ where: { email: 'ghost@example.com' } })).toBeNull();
    });

    it('Telegram: the signature and its age are checked, and a signed set works once', async () => {
      const now = Math.floor(Date.now() / 1000);
      const login = (body: Record<string, unknown>) =>
        inject('POST', 'portal/telegram', { ip: '10.36.6.1', body });
      const fields = { id: '900100', first_name: 'Tara', username: 'tara', auth_date: String(now) };

      expect((await login({ ...signTelegram(fields), id: '900101' })).statusCode).toBe(401);
      expect((await login(signTelegram(fields, 'another-bot-token'))).statusCode).toBe(401);
      expect(
        (await login(signTelegram({ ...fields, auth_date: String(now - 3600) }))).statusCode,
      ).toBe(401);
      expect(await db().userIdentity.count({ where: { provider: 'telegram' } })).toBe(0);

      const signed = signTelegram(fields);
      // The widget hands numbers for id and auth_date; they are signed as their text.
      const first = await login({ ...signed, id: 900100, auth_date: now });
      expect(first.statusCode, first.body).toBe(200);
      const replay = await login(signed);
      expect(replay.statusCode).toBe(401);
      expect(replay.json<Problem>().detail).toContain('already used');
      // The same signed set with its hash in capitals is the same sign-in, not a new one.
      const shouted = await login({ ...signed, hash: signed.hash.toUpperCase() });
      expect(shouted.statusCode).toBe(401);
      expect(shouted.json<Problem>().detail).toContain('already used');

      const account = await workspace(first.json<SessionBody>().accessToken);
      // No address and no number yet: keys are allowed, the welcome credit waits for the number.
      expect(account.me).toMatchObject({ hasEmail: false, emailVerified: false, verified: true });
      expect(await account.balance()).toBe('0.00000000');
      expect((await account.createKey()).statusCode).toBe(201);
      expect(
        (
          await inject('POST', 'portal/verify-email/resend', {
            token: first.json<SessionBody>().accessToken,
          })
        ).statusCode,
      ).toBe(409);
      const linked = await linkPhone(
        first.json<SessionBody>().accessToken,
        '09121110050',
        '09121110050',
        '10.36.6.1',
      );
      expect(linked.statusCode, linked.body).toBe(200);
      expect(await account.balance()).toBe('1.50000000');

      // A later sign-in (a fresh signed set) reaches the same account.
      const later = await login(signTelegram({ ...fields, auth_date: String(now + 1) }));
      expect(later.json<SessionBody>().user.id).toBe(first.json<SessionBody>().user.id);
    });

    it('an account that requires a second factor cannot be entered with an SMS code alone', async () => {
      const user = await phoneSession('09121110060', '09121110060', '10.36.7.1', 'Mfa');
      await db().userMfa.create({
        data: { id: 'mfa_signin_test', userId: user.user.id, secretEnc: 'x', enabled: true },
      });
      await waitOutGap('+989121110060');
      const started = await start('09121110060', '10.36.7.1');
      const res = await verify(
        started.json<Challenge>().challengeId,
        await smsCode('09121110060'),
        '10.36.7.1',
      );
      expect(res.statusCode).toBe(403);
    });
  },
);
