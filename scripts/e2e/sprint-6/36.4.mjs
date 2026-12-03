/**
 * Card 36.4: portal sign-in with a mobile number and an SMS code, behind a captcha. Sign-up with
 * a number completes against the mock SMS service (its inbox is read with `GET /__mock/sms`); one
 * number gets the welcome credit once, also after its account is gone and the person registers
 * again; the send limit of codes holds. These need control-api's SMS_PROVIDER and
 * CAPTCHA_PROVIDER pointed at the mock (see scripts/e2e/sprint-6/README.md); without them the
 * scenarios are skipped and say so. There is no API to delete an account, so "the account is
 * gone" is the soft delete the integration test uses, done in PostgreSQL.
 */
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';

import { adminClient, request, sleep, sql, urls, waitFor } from '../harness.mjs';

const SMS_ENV =
  'SMS_PROVIDER=kavenegar SMS_API_KEY=dev SMS_TEMPLATE=otp SMS_BASE_URL=http://mock-provider:8090 on control-api';
const CAPTCHA_ENV =
  'CAPTCHA_PROVIDER=turnstile CAPTCHA_SITE_KEY=dev CAPTCHA_SECRET=dev CAPTCHA_VERIFY_URL=http://mock-provider:8090/captcha/siteverify on control-api';

export async function register({ scenario, billing, PORTAL_URL, CAPTCHA, skip }) {
  const portal = (path, body, expected) =>
    request(
      `${urls.admin}/api/v1/portal/${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PORTAL_URL },
        body: JSON.stringify(body),
      },
      expected,
    );
  const config = async () => (await request(`${urls.admin}/api/v1/portal/config`, {}, 200)).body;
  /** A mobile number nobody used before (09 and nine digits). */
  const newNumber = () => `0912${String(randomInt(0, 10_000_000)).padStart(7, '0')}`;
  /** The codes the mock SMS service received for a number, newest last. */
  async function codes(number) {
    const { body } = await request(`${urls.mock}/__mock/sms`, {}, 200);
    return body.messages.filter((m) => m.to.endsWith(number.slice(-10))).map((m) => m.code);
  }
  async function sendCode(number, expected = 200) {
    const before = (await codes(number)).length;
    const started = await portal('phone/start', { phone: number, captchaToken: CAPTCHA }, null);
    if (expected !== 200) return { started, before };
    assert.equal(started.response.status, 200, started.text);
    const code = await waitFor(`the SMS to ${number}`, async () => {
      const all = await codes(number);
      return all.length > before ? all.at(-1) : undefined;
    });
    return { challengeId: started.body.challengeId, code, started };
  }
  async function phoneAccount(number, name) {
    const { challengeId, code } = await sendCode(number);
    const nameless = await portal('phone/verify', { challengeId, code }, null);
    if (nameless.response.status === 422) {
      const created = await portal(
        'phone/verify',
        { challengeId, code, name, organizationName: `${name} workspace` },
        null,
      );
      assert.ok([200, 201].includes(created.response.status), created.text);
      return created.body;
    }
    assert.ok([200, 201].includes(nameless.response.status), nameless.text);
    return nameless.body;
  }
  const workspace = async (token) => {
    const user = adminClient(token);
    const me = (await user('GET', 'auth/me')).body;
    const id = me.organizations[0].id;
    return {
      me,
      id,
      balance: async () => (await user('GET', `orgs/${id}/wallet`)).body.wallet.balanceUsd,
    };
  };

  await scenario(
    '36.4 sign-up with a mobile number and an SMS code completes against the mock; one number gets the welcome credit once; the send limit holds',
    async () => {
      const state = await config();
      if (!state.phone?.enabled) skip(`phone sign-in is off: needs ${SMS_ENV}`);
      await billing({ portal: { signupEnabled: true, welcomeCreditUsd: '1.5' } });
      try {
        assert.equal(state.welcomeRequiresPhone, true);
        const number = newNumber();
        const first = await phoneAccount(number, 'S6 Phone');
        const account = await workspace(first.accessToken);
        assert.equal(account.me.phoneVerified, true);
        assert.equal(account.me.hasEmail, false);
        assert.equal(await account.balance(), '1.50000000', 'the welcome credit');

        // The send limit: a second code to the same number within 60 s is refused, no SMS sent.
        const { started, before } = await sendCode(number, 429);
        assert.equal(started.response.status, 429, started.text);
        assert.ok(started.response.headers.get('retry-after'));
        assert.equal((await codes(number)).length, before);
        // A wrong code is refused.
        const other = await sendCode(newNumber());
        const wrong = await portal(
          'phone/verify',
          { challengeId: other.challengeId, code: other.code === '000000' ? '111111' : '000000' },
          400,
        );
        assert.equal(wrong.body.code, 'otp_invalid');

        // The account is deleted; the same person registers again with the same number, in
        // another spelling: a new account, and no second credit.
        await sql(
          `UPDATE users SET deleted_at = now(), is_active = false WHERE id = '${first.user.id}'`,
        );
        const gap = Number(started.response.headers.get('retry-after') ?? '60');
        await sleep((gap + 1) * 1_000);
        const again = await phoneAccount(`+98${number.slice(1)}`, 'S6 Phone Again');
        const second = await workspace(again.accessToken);
        assert.notEqual(again.user.id, first.user.id);
        assert.equal(second.me.phoneVerified, true);
        assert.equal(await second.balance(), '0.00000000', 'no second welcome credit');
        assert.equal(
          await sql(
            `SELECT count(*) FROM wallet_transactions WHERE idempotency_key = 'welcome:${second.id}'`,
          ),
          '0',
        );
      } finally {
        await billing({ portal: { signupEnabled: true, welcomeCreditUsd: '0' } });
      }
    },
  );

  await scenario(
    '36.4 the captcha guards sign-up, the SMS code and the password sign-in',
    async () => {
      const state = await config();
      if (!state.captcha?.enabled) skip(`the captcha is off: needs ${CAPTCHA_ENV}`);
      const captcha = (await request(`${urls.admin}/api/v1/auth/captcha`, {}, 200)).body;
      assert.equal(captcha.enabled, true);
      assert.ok(captcha.siteKey);
      for (const [path, body] of [
        ['auth/login', { email: 'nobody@example.com', password: 'whatever-password' }],
        [
          'portal/signup',
          { name: 'No Captcha', email: 'no-captcha@example.com', password: 'x'.repeat(16) },
        ],
        ...(state.phone?.enabled ? [['portal/phone/start', { phone: newNumber() }]] : []),
      ]) {
        for (const captchaToken of [undefined, 'mock-fail']) {
          const refused = await request(`${urls.admin}/api/v1/${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: PORTAL_URL },
            body: JSON.stringify({ ...body, ...(captchaToken ? { captchaToken } : {}) }),
          });
          assert.equal(refused.response.status, 400, `${path}: ${refused.text}`);
          assert.equal(refused.body.code, 'captcha_failed');
        }
      }
    },
  );
}
