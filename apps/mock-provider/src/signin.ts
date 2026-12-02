/**
 * Simulators for the portal's sign-in services (card 36.4), so sign-up with a mobile number, the
 * captcha and GitHub sign-in can be tested without the real services.
 *
 * SMS (the code is kept in an inbox instead of being sent):
 * - `POST /v1/{apiKey}/verify/lookup.json`: Kavenegar's verify lookup (form: receptor, token,
 *   template).
 * - `POST /v1/send/verify`: SMS.ir's verify send (`x-api-key`; JSON: mobile, templateId,
 *   parameters).
 * - `POST /sms/webhook`: the generic webhook sender (JSON: to, code, text).
 * - An API key that contains `fail` is refused the way each service refuses a bad key.
 * - `GET /__mock/sms` lists the inbox (`?to=` filters by the number as it was sent);
 *   `DELETE /__mock/sms` empties it.
 *
 * Captcha:
 * - `POST /captcha/siteverify`: the "siteverify" protocol of Turnstile, hCaptcha and reCAPTCHA
 *   (form: secret, response, remoteip). The answer `mock-pass` is accepted, anything else is not;
 *   a secret that contains `fail` is refused.
 *
 * GitHub OAuth:
 * - `GET /login/oauth/authorize` redirects back at once with a code (there is nobody to ask).
 * - `POST /login/oauth/access_token` exchanges the code; the PKCE verifier must match the
 *   challenge the authorization carried.
 * - `GET /user` and `GET /user/emails` answer for the account set with
 *   `PUT /__mock/github {"id":1,"login":"dev","name":"Dev","email":"dev@example.com","verified":true}`.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

export interface MockSms {
  provider: 'kavenegar' | 'smsir' | 'webhook';
  to: string;
  code: string;
  template?: string;
  at: string;
}

interface GithubAccount {
  id: number;
  login: string;
  name: string | null;
  email: string;
  verified: boolean;
}

const DEFAULT_ACCOUNT: GithubAccount = {
  id: 1001,
  login: 'mock-dev',
  name: 'Mock Developer',
  email: 'mock-dev@example.com',
  verified: true,
};

export function registerSignin(app: FastifyInstance): void {
  let inbox: MockSms[] = [];
  let account: GithubAccount = { ...DEFAULT_ACCOUNT };
  const codes = new Map<string, { challenge: string; clientId: string }>();
  const tokens = new Set<string>();

  if (!app.hasContentTypeParser('application/x-www-form-urlencoded'))
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );

  const deliver = (sms: Omit<MockSms, 'at'>) => {
    inbox.push({ ...sms, at: new Date().toISOString() });
    if (inbox.length > 1000) inbox = inbox.slice(-1000);
  };

  // ───────────── SMS ─────────────

  app.post<{ Params: { apiKey: string }; Body: Record<string, string> | undefined }>(
    '/v1/:apiKey/verify/lookup.json',
    (req, reply) => {
      const body = req.body ?? {};
      if (req.params.apiKey.includes('fail'))
        return reply.status(403).send({ return: { status: 403, message: 'invalid api key' } });
      if (!body.receptor || !body.token || !body.template)
        return reply.status(400).send({ return: { status: 400, message: 'missing parameters' } });
      deliver({
        provider: 'kavenegar',
        to: body.receptor,
        code: body.token,
        template: body.template,
      });
      return {
        return: { status: 200, message: 'ok' },
        entries: [{ messageid: Date.now(), receptor: body.receptor, status: 5 }],
      };
    },
  );

  app.post<{
    Body:
      | { mobile?: string; templateId?: number; parameters?: { name?: string; value?: string }[] }
      | undefined;
  }>('/v1/send/verify', (req, reply) => {
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !key || key.includes('fail'))
      return reply.status(401).send({ status: 10, message: 'invalid api key' });
    const body = req.body ?? {};
    const code = body.parameters?.find((p) => p.name === 'CODE')?.value;
    if (!body.mobile || typeof body.templateId !== 'number' || !code)
      return reply.status(400).send({ status: 0, message: 'missing parameters' });
    deliver({ provider: 'smsir', to: body.mobile, code, template: String(body.templateId) });
    return { status: 1, message: 'ok', data: { messageId: Date.now(), cost: 1 } };
  });

  app.post<{ Body: { to?: string; code?: string } | undefined }>('/sms/webhook', (req, reply) => {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.includes('fail'))
      return reply.status(401).send({ error: 'invalid key' });
    const body = req.body ?? {};
    if (!body.to || !body.code) return reply.status(400).send({ error: 'to and code' });
    deliver({ provider: 'webhook', to: body.to, code: body.code });
    return { ok: true };
  });

  app.get<{ Querystring: { to?: string } }>('/__mock/sms', (req) => ({
    messages: req.query.to ? inbox.filter((sms) => sms.to === req.query.to) : inbox,
  }));
  app.delete('/__mock/sms', (_req, reply) => {
    inbox = [];
    return reply.status(204).send();
  });

  // ───────────── Captcha ─────────────

  app.post<{ Body: Record<string, string> | undefined }>('/captcha/siteverify', (req) => {
    const body = req.body ?? {};
    if (!body.secret || body.secret.includes('fail'))
      return { success: false, 'error-codes': ['invalid-input-secret'] };
    if (body.response !== 'mock-pass')
      return { success: false, 'error-codes': ['invalid-input-response'] };
    return { success: true, challenge_ts: new Date().toISOString(), hostname: 'mock' };
  });

  // ───────────── GitHub OAuth ─────────────

  app.get<{ Querystring: Record<string, string | undefined> }>(
    '/login/oauth/authorize',
    (req, reply) => {
      const { redirect_uri: redirectUri, state, client_id: clientId } = req.query;
      const challenge = req.query.code_challenge;
      if (!redirectUri || !state || !clientId || !challenge)
        return reply.status(400).send({ error: 'invalid_request' });
      const code = randomBytes(12).toString('hex');
      codes.set(code, { challenge, clientId });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('state', state);
      return reply.redirect(target.toString());
    },
  );

  app.post<{ Body: Record<string, string> | undefined }>(
    '/login/oauth/access_token',
    (req, reply) => {
      const body = req.body ?? {};
      const grant = codes.get(body.code ?? '');
      codes.delete(body.code ?? '');
      const challenge = createHash('sha256')
        .update(body.code_verifier ?? '')
        .digest('base64url');
      if (
        !grant ||
        grant.clientId !== body.client_id ||
        !body.client_secret ||
        body.client_secret.includes('fail') ||
        grant.challenge !== challenge
      )
        // GitHub reports a bad code with HTTP 200 and an error body.
        return reply.send({ error: 'bad_verification_code' });
      const token = `gho_mock_${randomBytes(12).toString('hex')}`;
      tokens.add(token);
      return { access_token: token, token_type: 'bearer', scope: 'read:user,user:email' };
    },
  );

  const authorized = (header: unknown) =>
    typeof header === 'string' && tokens.has(header.replace(/^Bearer\s+/i, ''));

  app.get('/user', (req, reply) => {
    if (!authorized(req.headers.authorization))
      return reply.status(401).send({ message: 'Bad credentials' });
    return { id: account.id, login: account.login, name: account.name };
  });
  app.get('/user/emails', (req, reply) => {
    if (!authorized(req.headers.authorization))
      return reply.status(401).send({ message: 'Bad credentials' });
    return [
      { email: `${account.login}@users.noreply.example`, primary: false, verified: true },
      { email: account.email, primary: true, verified: account.verified },
    ];
  });

  app.put<{ Body: Partial<GithubAccount> | undefined }>('/__mock/github', (req) => {
    account = { ...DEFAULT_ACCOUNT, ...(req.body ?? {}) };
    return account;
  });
  /** A code as the authorization redirect would carry it, for tests without a browser. */
  app.post<{ Body: { clientId?: string; challenge?: string } | undefined }>(
    '/__mock/github/code',
    (req) => {
      const code = randomBytes(12).toString('hex');
      codes.set(code, {
        challenge: req.body?.challenge ?? '',
        clientId: req.body?.clientId ?? '',
      });
      return { code };
    },
  );
}
