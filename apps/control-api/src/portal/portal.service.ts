/**
 * Self-service portal backend (card 19.5).
 *
 * - The public model market: the platform's public models at their sale price, and the plans.
 * - Sign-up with email and password, or with the portal's OIDC provider (e.g. Google). Either way
 *   the user gets their own prepaid organization with a wallet, a default project and optionally a
 *   welcome credit, and can then top up, create a key and send requests without an operator.
 *
 * Sign-up is off until the operator turns it on (`billing settings → portal.signupEnabled`) and is
 * rate limited per client address.
 *
 * Email verification (card 23.4): a password sign-up starts unverified and receives a one-time link
 * (24 hours) by email. Until it is opened the account cannot create API keys and gets no welcome
 * credit; the link can be sent again, rate limited per user. An OIDC sign-in whose provider vouches
 * for the address (`email_verified: true`) counts as verified and needs no link.
 *
 * Social sign-in and mobile numbers (card 36.4): Google and GitHub are ready-made next to the
 * generic OIDC provider (state, PKCE and a browser-bound cookie for each), and Telegram signs in
 * with its Login Widget. Accounts without an email address (Telegram, mobile number) carry a
 * placeholder in the reserved `.invalid` domain. While SMS codes are configured, the welcome
 * credit needs a verified mobile number and each number receives it once (portal-phone.service.ts).
 *
 * A provider proves who the person is, not that the account's own rules are met: an account whose
 * organization enforces single sign-on is refused here like a password is, and one with a second
 * factor must give it (the callback answers `mfa_required` and is called again with `mfaCode`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { ensureWallet, fromUnits, postTransaction, SYSTEM_WALLETS, toUnits } from '@dirouter/db';
import { AuthenticationError, DiRouterError, prefixedId, RateLimitError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { CaptchaService } from '../auth/captcha.js';
import { hashPassword } from '../auth/crypto.js';
import { AuthService, type ClientInfo, type Session } from '../auth/auth.service.js';
import { LoginLockedError } from '../auth/login-limiter.js';
import { MfaService } from '../auth/mfa.service.js';
import { slugify } from '../common/ids.js';
import { ENV, type Env } from '../env.js';
import { MailService } from '../infra/mail.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { PaymentsService } from '../billing/payments/payments.service.js';
import { storedSaleRules } from '../models/models.service.js';
import { WalletsService } from '../billing/wallets.service.js';
import {
  buildAuthorizationUrl,
  exchangeCode,
  pkceChallenge,
  SsoService,
  STATE_TTL_SECONDS,
} from '../security/sso.service.js';
import { phoneHash } from './phone.js';
import {
  githubAuthorizationUrl,
  githubProfile,
  type SocialProfile,
  TELEGRAM_MAX_AGE_SECONDS,
  type TelegramLogin,
  verifyTelegramLogin,
} from './social.js';

/** Sign-in providers that redirect the browser: the generic OIDC one and the ready-made two. */
export const OAUTH_PROVIDERS = ['oidc', 'google', 'github'] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

/** Accounts without an email address get one nobody can receive mail at (RFC 2606). */
const PLACEHOLDER_DOMAIN = 'users.invalid';
export const placeholderEmail = (kind: 'phone' | 'telegram', id: string) =>
  `${id}@${kind}.${PLACEHOLDER_DOMAIN}`;
export const isPlaceholderEmail = (email: string) => email.endsWith(`.${PLACEHOLDER_DOMAIN}`);

/** Sign-ups allowed per client address per hour. */
export const SIGNUPS_PER_HOUR = 5;
/** Lifetime of an email verification link. */
export const VERIFY_TTL_MS = 24 * 3600 * 1000;
/** Verification emails a user can ask for per hour, and the pause between two of them. */
export const VERIFY_RESENDS_PER_HOUR = 3;
export const VERIFY_RESEND_GAP_SECONDS = 60;
const OIDC_STATE_PREFIX = 'portal:oidc:';
/** A provider sign-in that waits for the account's second factor, and how long it waits. */
const MFA_PENDING_PREFIX = 'portal:oauth-mfa:';
export const MFA_PENDING_TTL_SECONDS = 300;

/** What is kept of a provider sign-in while the second factor is asked for. */
interface PendingSecondFactor {
  userId: string;
  identity: { provider: string; subject: string };
  /** The identity is new to the account and is attached once the second factor is given. */
  attach: boolean;
  bindingHash: string;
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
const secondFactorRequired = () =>
  new DiRouterError('mfa_required', {
    message: 'This account has a second factor; enter the code from your authenticator app',
  });

/** Price of `perMTok` USD per million tokens scaled by a multiplier, as a decimal string. */
function scaled(perMTok: string, multiplier: string): string {
  return fromUnits((toUnits(perMTok) * toUnits(multiplier) + 50_000_000n) / 100_000_000n);
}

@Injectable()
export class PortalService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SsoService) private readonly sso: SsoService,
    @Inject(WalletsService) private readonly wallets: WalletsService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(CaptchaService) private readonly captcha: CaptchaService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  get #oidc() {
    const { PORTAL_OIDC_ISSUER: issuer, PORTAL_OIDC_CLIENT_ID: clientId } = this.env;
    const secret = this.env.PORTAL_OIDC_CLIENT_SECRET;
    return issuer && clientId && secret ? { issuer, clientId, secret } : undefined;
  }

  get #google() {
    const { PORTAL_GOOGLE_CLIENT_ID: clientId, PORTAL_GOOGLE_CLIENT_SECRET: secret } = this.env;
    return clientId && secret
      ? { issuer: this.env.PORTAL_GOOGLE_ISSUER, clientId, secret }
      : undefined;
  }

  get #github() {
    const { PORTAL_GITHUB_CLIENT_ID: clientId, PORTAL_GITHUB_CLIENT_SECRET: clientSecret } =
      this.env;
    return clientId && clientSecret
      ? {
          clientId,
          clientSecret,
          url: this.env.PORTAL_GITHUB_URL,
          apiUrl: this.env.PORTAL_GITHUB_API_URL,
        }
      : undefined;
  }

  get #telegram() {
    const { PORTAL_TELEGRAM_BOT_TOKEN: token, PORTAL_TELEGRAM_BOT_NAME: botName } = this.env;
    return token && botName ? { token, botName } : undefined;
  }

  /** SMS codes are configured, so numbers can be verified and the welcome credit asks for one. */
  get smsEnabled(): boolean {
    return this.env.SMS_PROVIDER !== undefined;
  }

  async config() {
    const settings = await this.payments.settings();
    const telegram = this.#telegram;
    return {
      signupEnabled: settings.portal.signupEnabled,
      // A password sign-up must be verified by email, so it needs a working SMTP setup.
      passwordSignup: this.mail.enabled,
      oidc: this.#oidc ? { enabled: true, name: this.env.PORTAL_OIDC_NAME } : { enabled: false },
      google: { enabled: this.#google !== undefined },
      github: { enabled: this.#github !== undefined },
      telegram: telegram ? { enabled: true, botName: telegram.botName } : { enabled: false },
      /** Sign-in and sign-up with a mobile number and an SMS code. */
      phone: { enabled: this.smsEnabled },
      captcha: this.captcha.publicConfig(),
      welcomeCreditUsd: settings.portal.welcomeCreditUsd,
      /** The welcome credit is added once the mobile number is verified (once per number). */
      welcomeRequiresPhone: this.smsEnabled,
    };
  }

  /** The public offer: platform models marked public, at list price, and the active plans. */
  async market() {
    const platform = await this.db.organization.findFirst({
      where: { isPlatform: true, deletedAt: null },
      select: { id: true },
    });
    if (!platform) return { models: [], plans: [] };
    const [models, plans] = await Promise.all([
      this.db.model.findMany({
        where: { organizationId: platform.id, isPublic: true, enabled: true, deletedAt: null },
        orderBy: { slug: 'asc' },
      }),
      this.db.plan.findMany({ where: { active: true }, orderBy: { priceUsd: 'asc' } }),
    ]);
    return {
      models: models.map((m) => {
        const multiplier = m.saleMultiplier.toFixed(8);
        const caps = m.capabilities as Record<string, boolean>;
        // Card 35.6: the listed price is the base; long prompts or a price expression change it.
        const rules = storedSaleRules(m.saleRules);
        const varies = {
          ...(rules.contextTiers ? { tiered: true } : {}),
          ...(rules.expression !== undefined ? { custom: true } : {}),
        };
        return {
          slug: m.slug,
          name: m.displayName ?? m.slug,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          capabilities: Object.keys(caps).filter((k) => caps[k]),
          price: m.salePerRequestUsd
            ? { perRequestUsd: m.salePerRequestUsd.toFixed(8), ...varies }
            : {
                ...varies,
                inputPerMTok: scaled(m.inputPrice.toFixed(8), multiplier),
                outputPerMTok: scaled(m.outputPrice.toFixed(8), multiplier),
                ...(m.cacheReadPrice
                  ? { cacheReadPerMTok: scaled(m.cacheReadPrice.toFixed(8), multiplier) }
                  : {}),
              },
        };
      }),
      plans: plans.map((p) => ({
        id: p.id,
        name: p.name,
        priceUsd: p.priceUsd.toFixed(8),
        includedUsd: p.includedUsd.toFixed(8),
      })),
    };
  }

  async limit(client: ClientInfo) {
    const key = `portal:signups:${client.ip}`;
    const count = await this.valkey.client.incr(key).catch(() => 0);
    if (count === 1) await this.valkey.client.expire(key, 3_600).catch(() => undefined);
    if (count > SIGNUPS_PER_HOUR)
      throw new RateLimitError({
        message: 'Too many sign-ups from this address; try again later',
        retryAfterMs: 3_600_000,
      });
  }

  async requireSignup() {
    if (!(await this.payments.settings()).portal.signupEnabled)
      throw new DiRouterError('forbidden', { message: 'Sign-up is closed' });
  }

  /**
   * Creates the user's own organization: prepaid wallet and default project, in one transaction
   * with the user so a failure leaves nothing behind. The welcome credit is only granted to a
   * verified address: here for OIDC, after the link for a password sign-up. `phone` is a number
   * the caller has just verified with an SMS code; `identity` the social account that signed up.
   */
  async provision(input: {
    email: string;
    name: string;
    passwordHash: string;
    organizationName?: string | undefined;
    verified: boolean;
    phone?: string | undefined;
    identity?: { provider: string; subject: string } | undefined;
  }) {
    const slugBase = (slugify(input.organizationName ?? input.name) || 'workspace').slice(0, 40);
    const result = await this.db.$transaction(async (tx) => {
      if (await tx.user.findUnique({ where: { email: input.email }, select: { id: true } }))
        throw new DiRouterError('conflict', {
          message: 'An account with this email already exists; sign in instead',
        });
      if (
        input.phone &&
        (await tx.user.findUnique({ where: { phone: input.phone }, select: { id: true } }))
      )
        throw new DiRouterError('conflict', {
          message: 'An account with this mobile number already exists; sign in instead',
        });
      const now = new Date();
      const user = await tx.user.create({
        data: {
          id: prefixedId('usr'),
          email: input.email,
          name: input.name,
          passwordHash: input.passwordHash,
          emailVerifiedAt: input.verified ? now : null,
          ...(input.phone ? { phone: input.phone, phoneVerifiedAt: now } : {}),
          ...(input.identity
            ? { identities: { create: { id: prefixedId('uid'), ...input.identity } } }
            : {}),
        },
      });
      const org = await tx.organization.create({
        data: {
          id: prefixedId('org'),
          name: input.organizationName ?? `${input.name}'s workspace`,
          slug: `${slugBase}-${randomBytes(3).toString('hex')}`,
          prepaid: true,
          memberships: { create: { id: prefixedId('mem'), userId: user.id, role: 'OWNER' } },
          projects: { create: { id: prefixedId('prj'), name: 'Default', slug: 'default' } },
        },
      });
      await tx.auditLog.create({
        data: {
          id: prefixedId('aud'),
          organizationId: org.id,
          actorUserId: user.id,
          action: 'portal.signed_up',
          targetType: 'organization',
          targetId: org.id,
        },
      });
      return { user, org };
    });
    const wallet = await ensureWallet(this.db, result.org.id);
    await this.wallets.mirror([{ walletId: wallet.id, balanceUsd: '0.00000000', version: 0 }]);
    if (input.verified || input.phone) await this.grantWelcome(result.org.id);
    return result;
  }

  /**
   * Whether the workspace may receive the welcome credit under the mobile-number rule (card 36.4).
   * Without SMS codes there is no such rule. With them, the owner must have a verified number, and
   * the number is claimed in a registry keyed by its hash: the first workspace to claim it gets
   * the credit, every later one (another account, or the same person registering again after the
   * account was deleted) does not. The registry row is never deleted with the account.
   */
  async #welcomeAllowed(organizationId: string): Promise<boolean> {
    if (!this.smsEnabled) return true;
    const owner = await this.db.membership.findFirst({
      where: {
        organizationId,
        role: 'OWNER',
        user: { phone: { not: null }, phoneVerifiedAt: { not: null }, deletedAt: null },
      },
      orderBy: { createdAt: 'asc' },
      select: { user: { select: { phone: true } } },
    });
    const phone = owner?.user.phone;
    if (!phone) return false;
    const hash = phoneHash(phone, this.env.KEY_PEPPER);
    // The primary key decides a race between two workspaces: only one insert lands.
    await this.db.phoneWelcomeGrant.createMany({
      data: [{ phoneHash: hash, organizationId }],
      skipDuplicates: true,
    });
    const claim = await this.db.phoneWelcomeGrant.findUnique({ where: { phoneHash: hash } });
    return claim?.organizationId === organizationId;
  }

  /**
   * The welcome credit of a portal workspace. The idempotency key makes it once per organization,
   * however many times verification or an OIDC sign-in reaches this point.
   */
  async grantWelcome(organizationId: string) {
    const welcome = (await this.payments.settings()).portal.welcomeCreditUsd;
    if (toUnits(welcome) <= 0n) return;
    if (!(await this.#welcomeAllowed(organizationId))) return;
    const wallet = await ensureWallet(this.db, organizationId);
    const posted = await postTransaction(this.db, {
      kind: 'gift',
      idempotencyKey: `welcome:${organizationId}`,
      description: 'Welcome credit',
      legs: [
        { walletId: wallet.id, amountUsd: welcome },
        { walletId: SYSTEM_WALLETS.promo, amountUsd: `-${welcome}` },
      ],
    });
    await this.wallets.mirror(posted.wallets);
  }

  /** The prepaid workspace the portal created for this user (they own it). */
  async portalOrganization(userId: string) {
    const membership = await this.db.membership.findFirst({
      where: {
        userId,
        role: 'OWNER',
        organization: { prepaid: true, isPlatform: false, deletedAt: null },
      },
      orderBy: { createdAt: 'asc' },
      select: { organizationId: true },
    });
    return membership?.organizationId;
  }

  /** Marks the address verified and grants the welcome credit the account was waiting for. */
  async markVerified(userId: string) {
    const changed = await this.db.user.updateMany({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: new Date() },
    });
    const organizationId = await this.portalOrganization(userId);
    if (organizationId) {
      if (changed.count === 1)
        await this.db.auditLog.create({
          data: {
            id: prefixedId('aud'),
            organizationId,
            actorUserId: userId,
            action: 'portal.email_verified',
            targetType: 'user',
            targetId: userId,
          },
        });
      await this.grantWelcome(organizationId);
    }
  }

  /**
   * Issues a new one-time link (older unused links stop working) and emails it. Only the token's
   * hash is stored; the token itself exists in the email alone.
   */
  async #sendVerification(user: { id: string; email: string; name: string }): Promise<boolean> {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    await this.db.$transaction([
      this.db.emailVerification.updateMany({
        where: { userId: user.id, usedAt: null, expiresAt: { gt: now } },
        data: { expiresAt: now },
      }),
      this.db.emailVerification.create({
        data: {
          id: prefixedId('evf'),
          userId: user.id,
          tokenHash: sha256(token),
          expiresAt: new Date(now.getTime() + VERIFY_TTL_MS),
        },
      }),
    ]);
    const link = `${this.env.PUBLIC_PORTAL_URL.replace(/\/+$/, '')}/verify-email?token=${token}`;
    const sent = await this.mail.send({
      to: user.email,
      subject: 'Confirm your email address for DiRouter',
      text: [
        `Hello ${user.name},`,
        '',
        'Open this link to confirm your email address and activate your account:',
        link,
        '',
        'The link works once and expires in 24 hours. Until then you cannot create API keys,',
        'and the welcome credit is added once the address is confirmed.',
        '',
        'If you did not sign up for DiRouter, you can ignore this email.',
      ].join('\n'),
    });
    return sent.ok;
  }

  async signup(
    input: {
      email: string;
      name: string;
      password: string;
      organizationName?: string | undefined;
      captchaToken?: string | undefined;
    },
    client: ClientInfo,
  ): Promise<Session & { emailVerified: boolean; verificationEmailSent: boolean }> {
    await this.requireSignup();
    await this.captcha.assert(input.captchaToken, client.ip);
    // Without SMTP the verification link could never arrive and the account would be stuck.
    if (!this.mail.enabled)
      throw new DiRouterError('forbidden', {
        message: 'Email sign-up is unavailable because the server cannot send email',
      });
    await this.limit(client);
    const { user } = await this.provision({
      email: input.email.toLowerCase(),
      name: input.name,
      passwordHash: await hashPassword(input.password),
      organizationName: input.organizationName,
      verified: false,
    });
    const verificationEmailSent = await this.#sendVerification(user);
    return {
      ...(await this.auth.issueSession(user, client)),
      emailVerified: false,
      verificationEmailSent,
    };
  }

  /**
   * Opens a verification link. Unknown, used and expired links are refused with a reason; the
   * link is claimed with a conditional update, so two clicks at once verify only once.
   */
  async verifyEmail(token: string): Promise<{ verified: true; email: string }> {
    const row = await this.db.emailVerification.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: { select: { id: true, email: true, isActive: true, deletedAt: true } } },
    });
    const refuse = (reason: string) =>
      new DiRouterError('verification_link_invalid', { message: reason });
    if (!row || !row.user.isActive || row.user.deletedAt)
      throw refuse('This verification link is not valid');
    if (row.usedAt) throw refuse('This verification link has already been used');
    const now = new Date();
    if (row.expiresAt.getTime() <= now.getTime())
      throw refuse('This verification link has expired; ask for a new one');
    const claimed = await this.db.emailVerification.updateMany({
      where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw refuse('This verification link has already been used');
    await this.markVerified(row.userId);
    return { verified: true, email: row.user.email };
  }

  /** Sends a fresh link to a signed-in, unverified user; rate limited per user. */
  async resendVerification(userId: string): Promise<{ sent: boolean }> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, emailVerifiedAt: true },
    });
    if (!user) throw new DiRouterError('not_found');
    if (user.emailVerifiedAt)
      throw new DiRouterError('conflict', { message: 'This email address is already verified' });
    if (isPlaceholderEmail(user.email))
      throw new DiRouterError('conflict', { message: 'This account has no email address' });
    if (!this.mail.enabled)
      throw new DiRouterError('forbidden', {
        message: 'The server cannot send email; contact the operator',
      });
    const valkey = this.valkey.client;
    const gap = await valkey
      .set(`portal:verify-gap:${userId}`, '1', 'EX', VERIFY_RESEND_GAP_SECONDS, 'NX')
      .catch(() => 'OK');
    if (gap !== 'OK')
      throw new RateLimitError({
        message: 'A verification email was sent a moment ago; wait a minute',
        retryAfterMs: VERIFY_RESEND_GAP_SECONDS * 1000,
      });
    const key = `portal:verify-resends:${userId}`;
    const count = await valkey.incr(key).catch(() => 0);
    if (count === 1) await valkey.expire(key, 3_600).catch(() => undefined);
    if (count > VERIFY_RESENDS_PER_HOUR)
      throw new RateLimitError({
        message: 'Too many verification emails; try again later',
        retryAfterMs: 3_600_000,
      });
    return { sent: await this.#sendVerification(user) };
  }

  // ───────────── Sign-in through a provider (OIDC, Google, GitHub) ─────────────

  #redirectUri() {
    return `${this.env.PUBLIC_PORTAL_URL.replace(/\/+$/, '')}/oauth/callback`;
  }

  /** Google is plain OIDC with a fixed issuer; like the generic provider it is found by discovery. */
  #oidcFor(provider: OAuthProvider) {
    return provider === 'google' ? this.#google : provider === 'oidc' ? this.#oidc : undefined;
  }

  /**
   * Starts a sign-in: a single-use `state` kept in Valkey with the PKCE verifier and the nonce.
   * `binding` goes into an HttpOnly cookie; the callback needs it (login CSRF protection).
   */
  async oauthStart(provider: OAuthProvider) {
    const oidc = this.#oidcFor(provider);
    const github = provider === 'github' ? this.#github : undefined;
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const binding = randomBytes(32).toString('base64url');
    const challenge = pkceChallenge(verifier);
    let authorizationUrl: string;
    if (github) {
      authorizationUrl = githubAuthorizationUrl(github, {
        redirectUri: this.#redirectUri(),
        state,
        challenge,
      });
    } else if (oidc) {
      const url = new URL(
        buildAuthorizationUrl(await this.sso.discover(oidc.issuer), {
          clientId: oidc.clientId,
          redirectUri: this.#redirectUri(),
          state,
          nonce,
          challenge,
        }),
      );
      // Google refuses scopes it does not know (`groups`).
      if (provider === 'google') url.searchParams.set('scope', 'openid email profile');
      authorizationUrl = url.toString();
    } else throw new DiRouterError('not_found');
    await this.valkey.client.set(
      `${OIDC_STATE_PREFIX}${state}`,
      JSON.stringify({ provider, verifier, nonce, bindingHash: sha256(binding) }),
      'EX',
      STATE_TTL_SECONDS,
      'NX',
    );
    return { binding, authorizationUrl };
  }

  /**
   * Finishes a sign-in: the state is claimed once, must have been started in this browser, and the
   * code is exchanged with the PKCE verifier. Signs in (or signs up) the user the provider vouches
   * for, with a verified email only.
   */
  async oauthCallback(
    code: string,
    state: string,
    binding: string | undefined,
    client: ClientInfo,
    mfaCode?: string,
  ): Promise<Session> {
    // The second call of a sign-in that stopped at `mfa_required`: same state, now with the code.
    const pendingKey = `${MFA_PENDING_PREFIX}${sha256(state)}`;
    const pending = await this.valkey.client.get(pendingKey);
    if (pending)
      return this.#finishSecondFactor(
        pendingKey,
        JSON.parse(pending) as PendingSecondFactor,
        binding,
        mfaCode,
        client,
      );
    const key = `${OIDC_STATE_PREFIX}${state}`;
    const raw = await this.valkey.client.get(key);
    const claimed = await this.valkey.client.del(key);
    if (!raw || claimed !== 1)
      throw new DiRouterError('invalid_request', { message: 'invalid sign-in state' });
    const record = JSON.parse(raw) as {
      provider?: OAuthProvider;
      verifier: string;
      nonce: string;
      bindingHash: string;
    };
    this.#assertBinding(binding, record.bindingHash);
    const step = { key: pendingKey, bindingHash: record.bindingHash };
    const provider = record.provider ?? 'oidc';
    const github = provider === 'github' ? this.#github : undefined;
    if (github) {
      const profile = await githubProfile(github, {
        code,
        redirectUri: this.#redirectUri(),
        verifier: record.verifier,
      });
      return this.#signInSocial('github', profile, client, step);
    }
    const oidc = this.#oidcFor(provider);
    if (!oidc) throw new DiRouterError('not_found');
    const payload = await exchangeCode(await this.sso.discover(oidc.issuer), {
      code,
      redirectUri: this.#redirectUri(),
      clientId: oidc.clientId,
      clientSecret: oidc.secret,
      verifier: record.verifier,
      nonce: record.nonce,
    });
    if (typeof payload.email !== 'string' || payload.email_verified !== true)
      throw new DiRouterError('unauthenticated', {
        message: 'The provider did not return a verified email address',
      });
    const email = payload.email.toLowerCase();
    const name =
      typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim().slice(0, 100)
        : (email.split('@')[0] ?? email);
    return this.#signInSocial(
      provider,
      { subject: payload.sub ?? email, email, name },
      client,
      step,
    );
  }

  /** The sign-in must end in the browser that started it (login CSRF protection). */
  #assertBinding(binding: string | undefined, bindingHash: string) {
    const presented = Buffer.from(sha256(binding ?? ''));
    const expected = Buffer.from(bindingHash);
    if (!binding || presented.length !== expected.length || !timingSafeEqual(presented, expected))
      throw new DiRouterError('invalid_request', {
        message: 'Sign-in was not started in this browser',
      });
  }

  /**
   * Second half of a provider sign-in into an account with a second factor. The provider part is
   * done and remembered for a few minutes; this checks the code like a password sign-in does: a
   * wrong one counts towards the login lockout, and a TOTP step or backup code works once.
   */
  async #finishSecondFactor(
    key: string,
    pending: PendingSecondFactor,
    binding: string | undefined,
    mfaCode: string | undefined,
    client: ClientInfo,
  ): Promise<Session> {
    this.#assertBinding(binding, pending.bindingHash);
    if (!mfaCode) throw secondFactorRequired();
    const user = await this.db.user.findUnique({ where: { id: pending.userId } });
    if (!user) throw new AuthenticationError('unauthenticated');
    await this.assertPortalAccount(user, false);
    const limiter = this.auth.limiter;
    const locked = await limiter.lockedFor(user.email, client.ip);
    if (locked !== undefined) throw new LoginLockedError(locked);
    if (!(await this.mfa.check(user.id, mfaCode))) {
      await limiter.failure(user.email, client.ip);
      const now = await limiter.lockedFor(user.email, client.ip);
      if (now !== undefined) throw new LoginLockedError(now);
      throw new AuthenticationError('invalid_credentials', { message: 'Invalid second factor' });
    }
    // Claimed once: of two answers with a valid code only one opens a session.
    if ((await this.valkey.client.del(key)) !== 1)
      throw new DiRouterError('invalid_request', { message: 'invalid sign-in state' });
    return this.#completeSignIn(user, pending.attach ? pending.identity : undefined, client);
  }

  /** The generic OIDC provider under its original routes (card 19.5). */
  oidcStart() {
    return this.oauthStart('oidc');
  }

  oidcCallback(
    code: string,
    state: string,
    binding: string | undefined,
    client: ClientInfo,
    mfaCode?: string,
  ) {
    return this.oauthCallback(code, state, binding, client, mfaCode);
  }

  // ───────────── Telegram ─────────────

  /**
   * Signs in with the data of Telegram's Login Widget. The signature proves it comes from this
   * bot; each signed set is accepted once, so a captured one cannot be replayed while still fresh.
   */
  async telegramLogin(data: TelegramLogin, client: ClientInfo): Promise<Session> {
    const telegram = this.#telegram;
    if (!telegram) throw new DiRouterError('not_found');
    const profile = verifyTelegramLogin(data, telegram.token);
    // Hex compares equal in either case, so the single-use key is taken from one spelling:
    // otherwise the same signed set would be accepted again with its hash in capitals.
    const first = await this.valkey.client.set(
      `portal:telegram:${sha256(data.hash.toLowerCase())}`,
      '1',
      'EX',
      TELEGRAM_MAX_AGE_SECONDS + 60,
      'NX',
    );
    if (first !== 'OK')
      throw new DiRouterError('unauthenticated', {
        message: 'This Telegram sign-in was already used; try again',
      });
    return this.#signInSocial('telegram', profile, client);
  }

  // ───────────── Accounts behind a sign-in ─────────────

  /**
   * An account that may sign in through the public portal without its password: active, not an
   * operator (who must never be reachable from here), and not a member of an organization that
   * enforces single sign-on, whose identity provider is the only way in. With `strict` (a mobile
   * number or Telegram, which prove possession of a device, not who the person is) an account
   * with a second factor is refused as well; a provider sign-in asks for the factor instead
   * (`#signInSocial`), so neither rule can be walked around.
   */
  async assertPortalAccount(
    user: { id: string; isActive: boolean; deletedAt: Date | null; isServiceAccount: boolean },
    strict: boolean,
  ) {
    if (!user.isActive || user.deletedAt || user.isServiceAccount)
      throw new DiRouterError('unauthenticated', { message: 'This account is disabled' });
    const operator = await this.db.membership.findFirst({
      where: { userId: user.id, organization: { isPlatform: true } },
      select: { id: true },
    });
    if (operator)
      throw new DiRouterError('forbidden', {
        message: 'Operator accounts sign in through the dashboard',
      });
    const ssoOnly = await this.db.membership.findFirst({
      where: {
        userId: user.id,
        organization: {
          deletedAt: null,
          passwordLoginDisabled: true,
          ssoConnections: { some: { enabled: true } },
        },
      },
      select: { id: true },
    });
    if (ssoOnly && !strict)
      throw new DiRouterError('sso_required', {
        message: 'Your organization requires single sign-on; sign in through it',
      });
    if (ssoOnly || (strict && (await this.mfa.required(user.id))))
      throw new DiRouterError('forbidden', {
        message: 'This account signs in with its password and second factor, or single sign-on',
      });
  }

  /**
   * Opens the session of an existing account once every check has passed, attaching the identity
   * when it is new to the account.
   */
  async #completeSignIn(
    user: { id: string; email: string; name: string; emailVerifiedAt: Date | null },
    attach: { provider: string; subject: string } | undefined,
    client: ClientInfo,
  ): Promise<Session> {
    await this.db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    if (attach) {
      await this.db.userIdentity.createMany({
        data: [{ id: prefixedId('uid'), userId: user.id, ...attach }],
        skipDuplicates: true,
      });
      // Attached by address, so the provider vouches for it: a password sign-up that never opened
      // its link is verified now, without another email (card 23.4).
      if (!user.emailVerifiedAt && !isPlaceholderEmail(user.email))
        await this.markVerified(user.id);
    }
    return this.auth.issueSession(user, client);
  }

  /**
   * Takes an account away from whoever created it without proving its email address (card 36.4).
   * Anyone can sign up with somebody else's address and wait for the real owner to arrive through
   * Google or GitHub; the account would then be shared with a stranger who knows its password.
   * So before the provider's identity is attached, everything the earlier owner could sign in or
   * call the API with is removed: the password, every session, the pending verification links,
   * the second factor, passkeys, other identities, the mobile number and the API keys they made.
   * Access tokens already issued run out by themselves within minutes.
   */
  async #evictEarlierOwner(userId: string, client: ClientInfo) {
    const now = new Date();
    const unusable = await hashPassword(randomBytes(32).toString('hex'));
    const organizationId = await this.portalOrganization(userId);
    await this.db.$transaction([
      this.db.user.update({
        where: { id: userId },
        data: { passwordHash: unusable, phone: null, phoneVerifiedAt: null },
      }),
      this.db.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.db.emailVerification.updateMany({
        where: { userId, usedAt: null, expiresAt: { gt: now } },
        data: { expiresAt: now },
      }),
      this.db.userMfa.deleteMany({ where: { userId } }),
      this.db.webAuthnCredential.deleteMany({ where: { userId } }),
      this.db.userIdentity.deleteMany({ where: { userId } }),
      this.db.apiKey.updateMany({
        where: { createdById: userId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: now },
      }),
      ...(organizationId
        ? [
            this.db.auditLog.create({
              data: {
                id: prefixedId('aud'),
                organizationId,
                actorUserId: userId,
                action: 'portal.unverified_account_claimed',
                targetType: 'user',
                targetId: userId,
                ip: client.ip,
              },
            }),
          ]
        : []),
    ]);
  }

  /**
   * Signs in the account of a social identity, or signs it up. An identity that was used before
   * finds its account directly; otherwise a verified address finds the account with that address
   * and the identity is attached to it. Telegram has no address, so it only ever matches itself.
   * An account found by address that never verified it changes hands (`#evictEarlierOwner`); one
   * that did verify it keeps its password, since both ways in belong to the same person.
   */
  async #signInSocial(
    provider: OAuthProvider | 'telegram',
    profile: SocialProfile,
    client: ClientInfo,
    /** Where a provider sign-in waits for the second factor; Telegram never does (it is strict). */
    step?: { key: string; bindingHash: string },
  ): Promise<Session> {
    const identity = { provider, subject: profile.subject };
    const linked = await this.db.userIdentity.findUnique({
      where: { provider_subject: identity },
      include: { user: true },
    });
    const existing =
      linked?.user ??
      (profile.email ? await this.db.user.findUnique({ where: { email: profile.email } }) : null);
    if (existing) {
      // A verified email from a provider identifies the person; Telegram proves a device only.
      await this.assertPortalAccount(existing, provider === 'telegram');
      // Found by its address alone, and nobody ever proved that address: whoever made the account
      // is not known to be the person the provider vouches for, and must not keep a way in.
      if (!linked && !existing.emailVerifiedAt) await this.#evictEarlierOwner(existing.id, client);
      // The provider is the first factor; an account with a second one still has to give it.
      // Nothing is attached or issued before that, and the answer comes on a second call.
      if (await this.mfa.required(existing.id)) {
        if (!step) throw new DiRouterError('forbidden', { message: 'A second factor is required' });
        const pending: PendingSecondFactor = {
          userId: existing.id,
          identity,
          attach: !linked,
          bindingHash: step.bindingHash,
        };
        await this.valkey.client.set(
          step.key,
          JSON.stringify(pending),
          'EX',
          MFA_PENDING_TTL_SECONDS,
        );
        throw secondFactorRequired();
      }
      return this.#completeSignIn(existing, linked ? undefined : identity, client);
    }
    await this.requireSignup();
    await this.limit(client);
    // No password: a random hash keeps the column non-null and unusable.
    const { user } = await this.provision({
      email: profile.email ?? placeholderEmail('telegram', `tg${profile.subject}`),
      name: profile.name,
      passwordHash: await hashPassword(randomBytes(32).toString('hex')),
      verified: profile.email !== undefined,
      identity,
    });
    return this.auth.issueSession(user, client);
  }
}
