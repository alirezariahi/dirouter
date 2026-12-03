/**
 * Sign-in routes of the portal added by card 36.4: Google and GitHub (next to the generic OIDC
 * provider), Telegram, mobile number with an SMS code, and a password sign-in behind the captcha.
 */
import { Body, Controller, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { DiRouterError } from '@dirouter/shared';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AccessGuard, CurrentUser } from '../auth/auth.guard.js';
import { type AccessClaims, REFRESH_TTL_SECONDS } from '../auth/crypto.js';
import { REFRESH_COOKIE } from '../auth/auth.controller.js';
import type { Session } from '../auth/auth.service.js';
import { API_PREFIX } from '../bootstrap.js';
import { ApiZodBody, ApiZodOk, ZodPipe } from '../common/zod.js';
import { ENV, type Env } from '../env.js';
import { STATE_TTL_SECONDS } from '../security/sso.service.js';
import { PortalPhoneService } from './portal-phone.service.js';
import { OAUTH_PROVIDERS, PortalService } from './portal.service.js';
import { PORTAL_STATE_COOKIE } from './portal.controller.js';

// Read when a request arrives: bootstrap.ts imports this module, so API_PREFIX is not set at load.
const oauthCookiePath = () => `/${API_PREFIX}/portal/oauth`;

export const OAuthStartBody = z.object({ provider: z.enum(OAUTH_PROVIDERS) });
/**
 * Sent in a POST body, not the query: the code, the state and above all the second factor must
 * not land in access logs, proxies or the browser history.
 */
const CallbackBody = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(512),
  /** Second call only, after the first one answered `mfa_required`: the account's second factor. */
  mfaCode: z.string().min(6).max(16).optional(),
});
const SessionResponse = z.object({
  accessToken: z.string(),
  expiresIn: z.int(),
  user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
});
/** What Telegram's Login Widget hands the page; `id` and `auth_date` also arrive as numbers. */
const TelegramText = z.union([z.string().max(512), z.number()]).transform(String);
export const TelegramBody = z.object({
  id: TelegramText,
  auth_date: TelegramText,
  hash: z.string().length(64),
  first_name: z.string().max(256).optional(),
  last_name: z.string().max(256).optional(),
  username: z.string().max(64).optional(),
  photo_url: z.string().max(1024).optional(),
});
const Captcha = z.string().min(1).max(4096).optional();
export const PhoneStartBody = z.object({ phone: z.string().min(8).max(32), captchaToken: Captcha });
export const PhoneVerifyBody = z.object({
  challengeId: z.string().min(1).max(64),
  code: z.string().min(4).max(12),
  /** Needed only when the number has no account yet. */
  name: z.string().trim().min(1).max(100).optional(),
  organizationName: z.string().trim().min(1).max(100).optional(),
});
export const PhoneLinkBody = PhoneStartBody;
export const PhoneLinkVerifyBody = PhoneVerifyBody.pick({ challengeId: true, code: true });
const Challenge = z.object({
  challengeId: z.string(),
  phone: z.string().describe('The number, partly masked'),
  expiresInSeconds: z.int(),
  resendAfterSeconds: z.int(),
});

const client = (req: FastifyRequest) => ({
  ip: req.ip,
  userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
});

@ApiTags('portal')
@Controller('portal')
export class PortalSigninController {
  constructor(
    @Inject(PortalService) private readonly portal: PortalService,
    @Inject(PortalPhoneService) private readonly phone: PortalPhoneService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  #secure(reply: FastifyReply) {
    return this.env.NODE_ENV === 'production' || reply.request.protocol === 'https';
  }

  /** Same cookie as the dashboard's sign-in: httpOnly, same-site, only for /auth paths. */
  #session(reply: FastifyReply, session: Session) {
    void reply.setCookie(REFRESH_COOKIE, session.refreshToken, {
      httpOnly: true,
      secure: this.#secure(reply),
      sameSite: 'strict',
      path: `/${API_PREFIX}/auth`,
      maxAge: REFRESH_TTL_SECONDS,
    });
    return { accessToken: session.accessToken, expiresIn: session.expiresIn, user: session.user };
  }

  /** Starts a sign-in with `oidc`, `google` or `github`; the browser then goes to the provider. */
  @Post('oauth/start')
  @HttpCode(200)
  @ApiZodBody(OAuthStartBody)
  @ApiZodOk(z.object({ authorizationUrl: z.string() }))
  async oauthStart(
    @Body(new ZodPipe(OAuthStartBody)) body: z.infer<typeof OAuthStartBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const started = await this.portal.oauthStart(body.provider);
    void reply.setCookie(PORTAL_STATE_COOKIE, started.binding, {
      httpOnly: true,
      secure: this.#secure(reply),
      // Lax: the cookie must survive the top-level redirect back from the provider.
      sameSite: 'lax',
      path: oauthCookiePath(),
      maxAge: STATE_TTL_SECONDS,
    });
    return { authorizationUrl: started.authorizationUrl };
  }

  @Post('oauth/callback')
  @HttpCode(200)
  @ApiZodBody(CallbackBody)
  @ApiZodOk(SessionResponse)
  async oauthCallback(
    @Body(new ZodPipe(CallbackBody)) q: z.infer<typeof CallbackBody>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const binding = req.cookies[PORTAL_STATE_COOKIE];
    const forget = () => void reply.clearCookie(PORTAL_STATE_COOKIE, { path: oauthCookiePath() });
    let session: Session;
    try {
      session = await this.portal.oauthCallback(q.code, q.state, binding, client(req), q.mfaCode);
    } catch (error) {
      // While the second factor is asked for (or was wrong), the same browser must come back.
      const waiting =
        error instanceof DiRouterError &&
        (error.code === 'mfa_required' || (q.mfaCode !== undefined && error.status === 401));
      if (!waiting) forget();
      throw error;
    }
    forget();
    return this.#session(reply, session);
  }

  /** Signs in with the signed data of Telegram's Login Widget. */
  @Post('telegram')
  @HttpCode(200)
  @ApiZodBody(TelegramBody)
  @ApiZodOk(SessionResponse)
  async telegram(
    @Body(new ZodPipe(TelegramBody)) body: z.infer<typeof TelegramBody>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.#session(reply, await this.portal.telegramLogin(body, client(req)));
  }

  /** Sends an SMS code to sign in or sign up with a mobile number (rate limited). */
  @Post('phone/start')
  @HttpCode(200)
  @ApiZodBody(PhoneStartBody)
  @ApiZodOk(Challenge)
  phoneStart(
    @Body(new ZodPipe(PhoneStartBody)) body: z.infer<typeof PhoneStartBody>,
    @Req() req: FastifyRequest,
  ) {
    return this.phone.start(body, client(req));
  }

  /** Answers the code: signs in the number's account, or creates one (then `name` is needed). */
  @Post('phone/verify')
  @HttpCode(200)
  @ApiZodBody(PhoneVerifyBody)
  @ApiZodOk(SessionResponse.extend({ created: z.boolean() }))
  async phoneVerify(
    @Body(new ZodPipe(PhoneVerifyBody)) body: z.infer<typeof PhoneVerifyBody>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const session = await this.phone.verify(body, client(req));
    return { ...this.#session(reply, session), created: session.created };
  }

  /** Sends an SMS code to verify a number on the signed-in account. */
  @Post('phone/link/start')
  @HttpCode(200)
  @UseGuards(AccessGuard)
  @ApiBearerAuth()
  @ApiZodBody(PhoneLinkBody)
  @ApiZodOk(Challenge)
  phoneLinkStart(
    @CurrentUser() user: AccessClaims,
    @Body(new ZodPipe(PhoneLinkBody)) body: z.infer<typeof PhoneLinkBody>,
    @Req() req: FastifyRequest,
  ) {
    return this.phone.linkStart(user.sub, body, client(req));
  }

  /** Verifies the number; the welcome credit waiting for it is added (once per number). */
  @Post('phone/link/verify')
  @HttpCode(200)
  @UseGuards(AccessGuard)
  @ApiBearerAuth()
  @ApiZodBody(PhoneLinkVerifyBody)
  @ApiZodOk(z.object({ verified: z.literal(true), phone: z.string() }))
  phoneLinkVerify(
    @CurrentUser() user: AccessClaims,
    @Body(new ZodPipe(PhoneLinkVerifyBody)) body: z.infer<typeof PhoneLinkVerifyBody>,
  ) {
    return this.phone.linkVerify(user.sub, body);
  }
}
