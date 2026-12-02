/**
 * Mobile numbers of portal users (card 36.4): sign-up and sign-in with an SMS code, and verifying
 * a number on an existing account.
 *
 * - A code is sent through the configured SMS service (portal/sms.ts). Only its hash is stored;
 *   it lives a few minutes, tolerates a few wrong answers and works once.
 * - Sending is limited per number (a pause between two codes, and a cap per hour and per day,
 *   counted in the database so the limit holds without Valkey) and per client address.
 * - A verified number unlocks the welcome credit, once per number (PortalService.grantWelcome).
 * - One number belongs to one account. The number of a deleted account is released when somebody
 *   registers with it again; the welcome-credit registry still remembers it.
 */
import { DiRouterError, prefixedId, RateLimitError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';

import { CaptchaService } from '../auth/captcha.js';
import { AuthService, type ClientInfo } from '../auth/auth.service.js';
import { hashPassword } from '../auth/crypto.js';
import { ENV, type Env } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import {
  hashOtp,
  maskPhone,
  newOtpCode,
  normalizePhone,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_GAP_SECONDS,
  OTP_SENDS_PER_DAY,
  OTP_SENDS_PER_HOUR,
  OTP_SENDS_PER_IP_PER_HOUR,
  OTP_TTL_MS,
  otpMatches,
  phoneHash,
} from './phone.js';
import { placeholderEmail, PortalService } from './portal.service.js';
import { createSmsSender, type SmsSender } from './sms.js';

type Purpose = 'signin' | 'link';

const HOUR_MS = 3_600_000;
const invalid = (message: string) => new DiRouterError('otp_invalid', { message });

@Injectable()
export class PortalPhoneService {
  /** Replaceable in tests; undefined when no SMS service is configured. */
  sender: SmsSender | undefined;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(PortalService) private readonly portal: PortalService,
    @Inject(CaptchaService) private readonly captcha: CaptchaService,
  ) {
    this.sender = createSmsSender(
      env.SMS_PROVIDER
        ? {
            provider: env.SMS_PROVIDER,
            apiKey: env.SMS_API_KEY,
            template: env.SMS_TEMPLATE,
            baseUrl: env.SMS_BASE_URL,
          }
        : undefined,
    );
  }

  get #db() {
    return this.prisma.client;
  }

  #phone(input: string): string {
    const phone = normalizePhone(input);
    if (!phone)
      throw new DiRouterError('validation_failed', {
        message: 'Enter a valid mobile number, for example 09123456789 or +989123456789',
        param: 'phone',
      });
    return phone;
  }

  /** Send limits of one number, from the codes already issued to it. */
  async #limitPhone(hash: string, now: number) {
    const rows = await this.#db.phoneOtp.findMany({
      where: { phoneHash: hash, createdAt: { gt: new Date(now - 24 * HOUR_MS) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const sinceLast = rows[0] ? now - rows[0].createdAt.getTime() : Infinity;
    if (sinceLast < OTP_RESEND_GAP_SECONDS * 1000)
      throw new RateLimitError({
        message: 'A code was sent a moment ago; wait before asking for another',
        retryAfterMs: OTP_RESEND_GAP_SECONDS * 1000 - sinceLast,
      });
    const lastHour = rows.filter((row) => row.createdAt.getTime() > now - HOUR_MS);
    const oldestInHour = lastHour.at(-1);
    if (oldestInHour && lastHour.length >= OTP_SENDS_PER_HOUR)
      throw new RateLimitError({
        message: 'Too many codes for this number; try again later',
        retryAfterMs: oldestInHour.createdAt.getTime() + HOUR_MS - now,
      });
    const oldestInDay = rows.at(-1);
    if (oldestInDay && rows.length >= OTP_SENDS_PER_DAY)
      throw new RateLimitError({
        message: 'Too many codes for this number today; try again tomorrow',
        retryAfterMs: oldestInDay.createdAt.getTime() + 24 * HOUR_MS - now,
      });
  }

  async #limitIp(ip: string) {
    const key = `portal:otp:ip:${ip}`;
    const count = await this.valkey.client.incr(key).catch(() => 0);
    if (count === 1) await this.valkey.client.expire(key, 3_600).catch(() => undefined);
    if (count > OTP_SENDS_PER_IP_PER_HOUR)
      throw new RateLimitError({
        message: 'Too many codes requested from this address; try again later',
        retryAfterMs: HOUR_MS,
      });
  }

  /** Issues a code for the number and sends it; earlier unused codes for it stop working. */
  async #send(phone: string, purpose: Purpose, client: ClientInfo, userId?: string) {
    const sender = this.sender;
    if (!sender) throw new DiRouterError('not_found');
    const hash = phoneHash(phone, this.env.KEY_PEPPER);
    const now = Date.now();
    await this.#limitPhone(hash, now);
    await this.#limitIp(client.ip);
    // Two requests at the same instant both pass the count above; this lets only one continue.
    const slot = await this.valkey.client
      .set(`portal:otp:gap:${hash}`, '1', 'EX', OTP_RESEND_GAP_SECONDS, 'NX')
      .catch(() => 'OK');
    if (slot !== 'OK')
      throw new RateLimitError({
        message: 'A code was sent a moment ago; wait before asking for another',
        retryAfterMs: OTP_RESEND_GAP_SECONDS * 1000,
      });
    const id = prefixedId('otp');
    const code = newOtpCode();
    await this.#db.$transaction([
      this.#db.phoneOtp.updateMany({
        where: { phoneHash: hash, usedAt: null, expiresAt: { gt: new Date(now) } },
        data: { expiresAt: new Date(now) },
      }),
      this.#db.phoneOtp.create({
        data: {
          id,
          phone,
          phoneHash: hash,
          purpose,
          userId: userId ?? null,
          codeHash: hashOtp(id, code, this.env.KEY_PEPPER),
          expiresAt: new Date(now + OTP_TTL_MS),
          ip: client.ip,
          createdAt: new Date(now),
        },
      }),
    ]);
    try {
      await sender.sendOtp(phone, code);
    } catch (error) {
      // The row stays (it counts towards the limits) but the code nobody received is withdrawn.
      await this.#db.phoneOtp.update({ where: { id }, data: { expiresAt: new Date(now) } });
      throw error;
    }
    return {
      challengeId: id,
      phone: maskPhone(phone),
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
      resendAfterSeconds: OTP_RESEND_GAP_SECONDS,
    };
  }

  /**
   * Checks an answer. Every answer is counted before it is compared, so parallel guesses cannot
   * exceed the attempt cap; the comparison is constant-time. The code is not claimed yet.
   */
  async #check(challengeId: string, code: string, purpose: Purpose) {
    const row = await this.#db.phoneOtp.findUnique({ where: { id: challengeId } });
    if (!row || row.purpose !== purpose || row.usedAt || row.expiresAt.getTime() <= Date.now())
      throw invalid('This code has expired or was already used; ask for a new one');
    const counted = await this.#db.phoneOtp.updateMany({
      where: { id: row.id, usedAt: null, attempts: { lt: OTP_MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count !== 1) throw invalid('Too many wrong attempts; ask for a new code');
    if (!otpMatches(row.codeHash, row.id, code, this.env.KEY_PEPPER)) {
      const left = OTP_MAX_ATTEMPTS - row.attempts - 1;
      throw invalid(
        left > 0
          ? `The code is wrong; ${String(left)} attempt${left === 1 ? '' : 's'} left`
          : 'Too many wrong attempts; ask for a new code',
      );
    }
    return row;
  }

  /** Claims a checked code; of two requests with the same code only one gets through. */
  async #claim(id: string) {
    const claimed = await this.#db.phoneOtp.updateMany({
      where: { id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1)
      throw invalid('This code has expired or was already used; ask for a new one');
  }

  /**
   * The account that holds the number. The number of a deleted account is released, so the person
   * can register again; they are then a new account (and get no second welcome credit).
   */
  async #holder(phone: string) {
    const user = await this.#db.user.findUnique({ where: { phone } });
    if (!user?.deletedAt) return user;
    await this.#db.user.update({
      where: { id: user.id },
      data: { phone: null, phoneVerifiedAt: null },
    });
    return null;
  }

  /** Sends a sign-in code to a number, whether it has an account or not (the answer is the same). */
  async start(input: { phone: string; captchaToken?: string | undefined }, client: ClientInfo) {
    if (!this.sender) throw new DiRouterError('not_found');
    const phone = this.#phone(input.phone);
    await this.captcha.assert(input.captchaToken, client.ip);
    return this.#send(phone, 'signin', client);
  }

  /**
   * Signs in the account of the number, or creates one. A new account needs a name: without it
   * the answer is `validation_failed` on `name` and the code stays usable, so the form can ask for
   * the name and send the same code again.
   */
  async verify(
    input: {
      challengeId: string;
      code: string;
      name?: string | undefined;
      organizationName?: string | undefined;
    },
    client: ClientInfo,
  ) {
    const row = await this.#check(input.challengeId, input.code, 'signin');
    const existing = await this.#holder(row.phone);
    if (existing) {
      await this.portal.assertPortalAccount(existing, true);
      await this.#claim(row.id);
      await this.#db.user.update({
        where: { id: existing.id },
        data: { lastLoginAt: new Date(), phoneVerifiedAt: existing.phoneVerifiedAt ?? new Date() },
      });
      const organizationId = await this.portal.portalOrganization(existing.id);
      if (organizationId) await this.portal.grantWelcome(organizationId);
      return { ...(await this.auth.issueSession(existing, client)), created: false };
    }
    await this.portal.requireSignup();
    if (!input.name)
      throw new DiRouterError('validation_failed', {
        message: 'This number has no account yet; enter your name to create one',
        param: 'name',
      });
    await this.portal.limit(client);
    await this.#claim(row.id);
    const userId = randomBytes(8).toString('hex');
    const { user } = await this.portal.provision({
      email: placeholderEmail('phone', `p${userId}`),
      name: input.name,
      // No password: a random hash keeps the column non-null and unusable.
      passwordHash: await hashPassword(randomBytes(32).toString('hex')),
      organizationName: input.organizationName,
      verified: false,
      phone: row.phone,
    });
    return { ...(await this.auth.issueSession(user, client)), created: true };
  }

  /** Sends a code to verify a number on the signed-in account. */
  async linkStart(userId: string, input: { phone: string }, client: ClientInfo) {
    if (!this.sender) throw new DiRouterError('not_found');
    const phone = this.#phone(input.phone);
    const user = await this.#db.user.findUnique({
      where: { id: userId },
      select: { phone: true, phoneVerifiedAt: true },
    });
    if (!user) throw new DiRouterError('not_found');
    if (user.phoneVerifiedAt)
      throw new DiRouterError('conflict', {
        message: 'This account already has a verified mobile number',
      });
    return this.#send(phone, 'link', client, userId);
  }

  /** Attaches the verified number to the account and grants the welcome credit waiting for it. */
  async linkVerify(userId: string, input: { challengeId: string; code: string }) {
    const row = await this.#check(input.challengeId, input.code, 'link');
    if (row.userId !== userId)
      throw invalid('This code has expired or was already used; ask for a new one');
    const holder = await this.#holder(row.phone);
    if (holder && holder.id !== userId)
      throw new DiRouterError('conflict', {
        message: 'This mobile number already belongs to another account',
      });
    await this.#claim(row.id);
    await this.#db.user.update({
      where: { id: userId },
      data: { phone: row.phone, phoneVerifiedAt: new Date() },
    });
    const organizationId = await this.portal.portalOrganization(userId);
    if (organizationId) {
      await this.#db.auditLog.create({
        data: {
          id: prefixedId('aud'),
          organizationId,
          actorUserId: userId,
          action: 'portal.phone_verified',
          targetType: 'user',
          targetId: userId,
        },
      });
      await this.portal.grantWelcome(organizationId);
    }
    return { verified: true as const, phone: maskPhone(row.phone) };
  }
}
