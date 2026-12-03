/**
 * Mobile numbers of portal users (card 36.4): sign-up and sign-in with an SMS code, and verifying
 * a number on an existing account.
 *
 * - A code is sent through the configured SMS service (portal/sms.ts). Only its hash is stored;
 *   it lives a few minutes, tolerates a few wrong answers and works once.
 * - Sending is limited per number (a cap per hour and per day, counted in the database so the
 *   limit holds without Valkey) and per client address, with a pause between two codes of the
 *   same requester.
 * - Anyone can ask for a code to anybody's number, so one requester must not be able to disturb
 *   another: a new code replaces only the requester's own earlier one, the pause is the
 *   requester's own, and a few sends above the caps stay reserved for a requester who has hardly
 *   asked (`OTP_SENDS_RESERVED`). A requester is the client address when signing in and the
 *   account when verifying a number on it. Both start routes sit behind the captcha.
 * - A verified number unlocks the welcome credit, once per number (PortalService.grantWelcome).
 * - One number belongs to one account. The number of a deleted account is released when somebody
 *   registers with it again; the welcome-credit registry still remembers it.
 */
import type { Prisma } from '@dirouter/db';
import { DiRouterError, prefixedId, RateLimitError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';

import { recordAudit } from '../audit/record-audit.js';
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
  OTP_SENDS_RESERVED,
  OTP_TTL_MS,
  otpMatches,
  phoneHash,
} from './phone.js';
import { placeholderEmail, PortalService } from './portal.service.js';
import { createSmsSender, type SmsSender } from './sms.js';

type Purpose = 'signin' | 'link';
/** Who asked for a code: the account that verifies a number, else the client address. */
type Requester = { purpose: 'link'; userId: string } | { purpose: 'signin'; ip: string };
/** Serialises the sends of one number (transaction-scoped advisory lock, keyed by its hash). */
const OTP_LOCK_SPACE = 364_004;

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

  /**
   * Send limits of one number, from the codes already issued to it. The pause counts the
   * requester's own codes only, so nobody can keep another person waiting. The caps count every
   * code, but a requester with fewer than `OTP_SENDS_RESERVED` of them may go that far above.
   */
  async #limitPhone(db: Prisma.TransactionClient, hash: string, now: number, requester: Requester) {
    const rows = await db.phoneOtp.findMany({
      where: { phoneHash: hash, createdAt: { gt: new Date(now - 24 * HOUR_MS) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, purpose: true, userId: true, ip: true },
    });
    const own = rows.filter((row) =>
      requester.purpose === 'link'
        ? row.purpose === 'link' && row.userId === requester.userId
        : row.purpose === 'signin' && row.ip === requester.ip,
    );
    const sinceLast = own[0] ? now - own[0].createdAt.getTime() : Infinity;
    if (sinceLast < OTP_RESEND_GAP_SECONDS * 1000)
      throw new RateLimitError({
        message: 'A code was sent a moment ago; wait before asking for another',
        retryAfterMs: OTP_RESEND_GAP_SECONDS * 1000 - sinceLast,
      });
    const inHour = (row: { createdAt: Date }) => row.createdAt.getTime() > now - HOUR_MS;
    const over = (all: number, mine: number, cap: number) =>
      all >= cap && (mine >= OTP_SENDS_RESERVED || all >= cap + OTP_SENDS_RESERVED);
    const lastHour = rows.filter(inHour);
    const oldestInHour = lastHour.at(-1);
    if (oldestInHour && over(lastHour.length, own.filter(inHour).length, OTP_SENDS_PER_HOUR))
      throw new RateLimitError({
        message: 'Too many codes for this number; try again later',
        retryAfterMs: oldestInHour.createdAt.getTime() + HOUR_MS - now,
      });
    const oldestInDay = rows.at(-1);
    if (oldestInDay && over(rows.length, own.length, OTP_SENDS_PER_DAY))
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

  /**
   * Issues a code for the number and sends it. The requester's own earlier code stops working;
   * a live code somebody else asked for is left alone, or anyone could cancel the code a person
   * is about to type by asking for one to their number.
   */
  async #send(phone: string, requester: Requester, client: ClientInfo) {
    const sender = this.sender;
    if (!sender) throw new DiRouterError('not_found');
    const hash = phoneHash(phone, this.env.KEY_PEPPER);
    const now = Date.now();
    await this.#limitPhone(this.#db, hash, now, requester);
    await this.#limitIp(client.ip);
    const id = prefixedId('otp');
    const code = newOtpCode();
    const own =
      requester.purpose === 'link'
        ? { purpose: 'link', userId: requester.userId }
        : { purpose: 'signin', ip: requester.ip };
    await this.#db.$transaction(async (tx) => {
      // Requests at the same instant all pass the count above; behind the lock they are counted
      // one after another, so the caps and the pause hold exactly.
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${OTP_LOCK_SPACE}::int, hashtext(${hash}))`;
      await this.#limitPhone(tx, hash, now, requester);
      await tx.phoneOtp.updateMany({
        where: { phoneHash: hash, usedAt: null, expiresAt: { gt: new Date(now) }, ...own },
        data: { expiresAt: new Date(now) },
      });
      await tx.phoneOtp.create({
        data: {
          id,
          phone,
          phoneHash: hash,
          purpose: requester.purpose,
          userId: requester.purpose === 'link' ? requester.userId : null,
          codeHash: hashOtp(id, code, this.env.KEY_PEPPER),
          expiresAt: new Date(now + OTP_TTL_MS),
          ip: client.ip,
          createdAt: new Date(now),
        },
      });
    });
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
    return this.#send(phone, { purpose: 'signin', ip: client.ip }, client);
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

  /**
   * Sends a code to verify a number on the signed-in account. Behind the captcha like `start`:
   * an account is free to make, so being signed in must not be a way to send codes unchecked.
   */
  async linkStart(
    userId: string,
    input: { phone: string; captchaToken?: string | undefined },
    client: ClientInfo,
  ) {
    if (!this.sender) throw new DiRouterError('not_found');
    const phone = this.#phone(input.phone);
    await this.captcha.assert(input.captchaToken, client.ip);
    const user = await this.#db.user.findUnique({
      where: { id: userId },
      select: { phone: true, phoneVerifiedAt: true },
    });
    if (!user) throw new DiRouterError('not_found');
    if (user.phoneVerifiedAt)
      throw new DiRouterError('conflict', {
        message: 'This account already has a verified mobile number',
      });
    return this.#send(phone, { purpose: 'link', userId }, client);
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
    const organizationId = await this.portal.portalOrganization(userId);
    await this.#db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { phone: row.phone, phoneVerifiedAt: new Date() },
      });
      if (organizationId)
        await recordAudit(
          tx,
          { organizationId, userId },
          { action: 'portal.phone_verified', targetType: 'user', targetId: userId },
        );
    });
    if (organizationId) await this.portal.grantWelcome(organizationId);
    return { verified: true as const, phone: maskPhone(row.phone) };
  }
}
