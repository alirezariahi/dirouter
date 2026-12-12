# Portal sign-in: mobile number, social accounts and captcha

Code: `apps/control-api/src/portal` (`portal-phone.service.ts`, `phone.ts`, `sms.ts`, `social.ts`), `apps/control-api/src/auth/captcha.ts`, `apps/portal/src/pages/auth.tsx` · tests: `portal-signin.integration.test.ts`, `phone.unit.test.ts`, `social.unit.test.ts`, `sms.unit.test.ts`, `apps/portal/src/signin.test.tsx` · card 36.4

The self-service portal signs people up and in with an email address and a password ([auth.md](auth.md#portal-sign-up-and-email-verification-card-234)). This page covers the other ways: a mobile number with an SMS code, Google, GitHub and Telegram, and the captcha in front of them. Every one of them is **off until its environment variables are set** ([env-reference.md](../env-reference.md#portal-sign-in-card-364)); `GET /api/v1/portal/config` tells the portal which ones to show and never contains a secret.

## Mobile number and SMS code

| route                            | description                                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /portal/phone/start`       | `{phone, captchaToken?}`: sends a six-digit code by SMS. The answer is the same whether the number has an account or not: `{challengeId, phone (masked), expiresInSeconds, resendAfterSeconds}`.                               |
| `POST /portal/phone/verify`      | `{challengeId, code, name?, organizationName?}`: signs in the account of the number, or creates one. A new account needs `name`; without it the answer is **422** on `name` and the same code can be sent again with the name. |
| `POST /portal/phone/link/start`  | with Bearer, `{phone, captchaToken?}`: sends a code to verify a number on the signed-in account. Behind the captcha like `phone/start`.                                                                                        |
| `POST /portal/phone/link/verify` | with Bearer, `{challengeId, code}`: attaches the number to the account.                                                                                                                                                        |

**Numbers.** A number is stored and compared in E.164 form. Iranian mobile numbers are accepted in every common spelling (`+98912…`, `0098912…`, `98912…`, `0912…`, `912…`, with spaces or dashes, and with Persian or Arabic digits) and all of them are the same number. A number of another country needs its country code; a trunk zero kept after it by mistake (`+44 07911…`) is dropped for the countries that dial one, so both spellings are one number (Italy and the few others whose numbers start with a zero are left as they are). One number belongs to one account; attaching the number of another account is refused with **409**.

**Codes.**

- Only an HMAC-SHA256 of the code (keyed with `KEY_PEPPER` and bound to the challenge id) is stored, and the answer is compared in constant time.
- A code lives 3 minutes, tolerates 5 wrong answers (each answer is counted before it is compared, so parallel guesses cannot exceed the cap) and works once. A newer code replaces the older one **of the same requester** only (the client address when signing in, the account when verifying a number on it): a code somebody else asks for a number does not cancel the one its owner is typing.
- A wrong, expired, used or locked code is refused with **400 `otp_invalid`**.
- A code issued to verify a number cannot sign in, and a code of one account cannot verify a number for another.

**Send limits.** Per number: 5 per hour and 10 per day, counted in the database (behind a per-number lock, so the limit holds even without Valkey and under parallel requests). Per requester and number: 60 seconds between two codes. Per client address: 20 codes per hour. Beyond that the answer is **429** with `Retry-After`, and no SMS is sent. Anyone can ask for a code to anybody's number, so two sends above the hourly and daily caps are kept for a requester who has asked for fewer than two in that window: one stranger who uses up a number's sends does not lock its owner out. The reserve is small on purpose (the caps are what stops SMS flooding), so several addresses working together can still exhaust a number until the window passes.

**Accounts.** An account created with a number has no email address; it carries a placeholder in the reserved `.invalid` domain and `GET /auth/me` reports `hasEmail: false`. A verified number counts like a verified email address: the account may create API keys. An SMS code proves possession of a phone, not who the person is, so it never opens an operator account, and never an account that requires a second factor or single sign-on.

### SMS services

The sender is one interface (`SmsSender` in `sms.ts`) with three implementations, picked by `SMS_PROVIDER`:

| `SMS_PROVIDER` | service                         | `SMS_API_KEY` | `SMS_TEMPLATE`                                             |
| -------------- | ------------------------------- | ------------- | ---------------------------------------------------------- |
| `kavenegar`    | Kavenegar verify lookup         | API key       | name of the verify template                                |
| `smsir`        | SMS.ir verify send              | API key       | numeric template id; its parameter must be called `CODE`   |
| `webhook`      | a JSON `POST` to `SMS_BASE_URL` | optional      | not used; the body is `{to, code, text}` with a Bearer key |

`webhook` connects any other service through a small adapter of your own. `SMS_BASE_URL` replaces the address of Kavenegar or SMS.ir, which is how tests and the dev stack point at the simulator in [mock-provider](../mock-provider.md#sign-in-simulators-card-364). A provider without its key or template stops control-api at start with a message that names what is missing. If the service does not accept a message, the code is withdrawn and the request fails with **502**.

## Welcome credit needs a verified number

While `SMS_PROVIDER` is set, the welcome credit (`portal.welcomeCreditUsd`) is granted when the owner's mobile number is verified, not when the email address is. **Each number receives it once**:

- The number is claimed in the table `phone_welcome_grants`, keyed by an HMAC of the normalised number. The first workspace that claims it gets the credit; any later one does not.
- The row is not removed when the account is deleted. If the person registers again with the same number (in any spelling), they get a new account and no second credit.
- The grant itself keeps its idempotency key `welcome:<organization>`, so one workspace is never credited twice either.

Without `SMS_PROVIDER` nothing changes: the credit follows the verified email address as before. `GET /portal/config` reports the rule as `welcomeRequiresPhone`, and the portal shows a notice with the verification form until the number is verified.

## Google, GitHub and the generic OIDC provider

| route                         | description                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /portal/oauth/start`    | `{provider}`: `google`, `github` or `oidc`. Returns `{authorizationUrl}` and sets the HttpOnly cookie `dr_portal_state`.                                               |
| `POST /portal/oauth/callback` | Body `{code, state, mfaCode?}`: finishes the sign-in and opens the session. A body, not a query, so the code and the second factor never reach access logs or proxies. |

The redirect address to register at the provider is `<PUBLIC_PORTAL_URL>/oauth/callback`. The older routes `/portal/oidc/start` and `/portal/oidc/callback` still work for the generic provider.

- **State.** A random single-use `state` is kept in Valkey for ten minutes with the PKCE verifier and the nonce. The cookie binds it to the browser that started the sign-in, so a link prepared by somebody else is refused (login CSRF).
- **PKCE.** Every provider gets an S256 `code_challenge`; the verifier is sent with the code.
- **Google** is OpenID Connect: the ID token's signature, issuer, audience and nonce are verified, and `email_verified` must be `true`.
- **GitHub** has no ID token. The account id comes from `/user` and the address from `/user/emails`; only the **primary and verified** address is accepted.
- The provider's account id is remembered (`user_identities`). The next sign-in finds the account by it, even if the address at the provider changed; a first sign-in with a verified address that already has an account is attached to that account.
- **An account that never verified its address changes hands.** Anyone can sign up with somebody else's address and never open the emailed link. When the person the provider vouches for arrives, that account is found by its address, and everything its earlier owner could get in with is removed before the identity is attached: the password, every session, pending verification links, the second factor, passkeys, other identities, the mobile number and the API keys that user created (audit action `portal.unverified_account_claimed`). Access tokens already issued run out within their 15 minutes. An account that did verify its address keeps its password: both ways in belong to the same person.
- **An unverified account that shares an organization is never handed over.** If the unverified account is a member of an organization that has any other member (typically an account made by accepting an invitation whose link the inviter also had), the provider sign-in is refused with 403 and nothing changes: handing it over would put the person in a workspace its earlier owner, or the inviter, still controls. The person signs in with the account's password and confirms the address, or asks the operator. Accepting an invitation never verifies an address (see [auth.md](auth.md#portal-sign-up-and-email-verification-card-234)).
- **Enforced single sign-on.** A member of an organization that turned password login off and has an enabled SSO connection is refused with **401 `sso_required`**, as the password is: only that organization's identity provider opens the account.
- **Second factor.** An account with TOTP answers **401 `mfa_required`** and nothing is attached or issued. The provider part is remembered for five minutes; the same callback is called again from the same browser with `mfaCode` (a TOTP or backup code). A wrong code is **401 `invalid_credentials`** and counts towards the login lockout; a code works once. The portal's callback page shows the code field.

## Telegram

`POST /portal/telegram` takes the fields Telegram's Login Widget hands the page (`id`, `first_name`, `last_name`, `username`, `photo_url`, `auth_date`, `hash`). The signature is HMAC-SHA256 over the sorted `key=value` lines keyed with SHA-256 of the bot token; it is compared in constant time. The data must be at most ten minutes old, and each signed set is accepted once (the hash is taken in lower case, so the same set in capitals is the same set). Set the bot's domain to the portal's host with `/setdomain` in BotFather.

Telegram gives no email address, so the account is like one created with a mobile number: it may create API keys, and the welcome credit waits for a verified number when SMS codes are on.

## Captcha

`CAPTCHA_PROVIDER` turns on Cloudflare Turnstile (`turnstile`), hCaptcha (`hcaptcha`) or Google reCAPTCHA (`recaptcha`). The verifier is one interface (`CaptchaVerifier` in `captcha.ts`); all three use the same "siteverify" protocol, and `CAPTCHA_VERIFY_URL` replaces the address for a self-hosted service that speaks it.

While a provider is set, the browser's answer is required as `captchaToken` on:

- `POST /portal/signup` (email sign-up),
- `POST /portal/phone/start` (before an SMS is sent),
- `POST /auth/login` (password sign-in, for the portal and the dashboard alike; checked before the password is looked at).

A missing or rejected answer is refused with **400 `captcha_failed`**. If the captcha service cannot be reached, the request is refused as well. `GET /auth/captcha` returns `{enabled, provider, siteKey}` for the sign-in forms.

The portal and the dashboard are served with a strict Content-Security-Policy. List the origins of the widgets in `DIROUTER_CSP_EXTRA_SRC` on both web containers, for example `https://challenges.cloudflare.com` for Turnstile and `https://telegram.org https://oauth.telegram.org` for Telegram.

## Try it locally

The dev stack's mock-provider simulates Kavenegar, SMS.ir, the captcha "siteverify" endpoint and GitHub's OAuth endpoints. Point control-api at it:

```bash
SMS_PROVIDER=kavenegar SMS_API_KEY=dev SMS_TEMPLATE=otp SMS_BASE_URL=http://mock-provider:8090
CAPTCHA_PROVIDER=turnstile CAPTCHA_SITE_KEY=dev CAPTCHA_SECRET=dev CAPTCHA_VERIFY_URL=http://mock-provider:8090/captcha/siteverify
```

Then request a code and read it from the simulator's inbox (the captcha answer the simulator accepts is `mock-pass`):

```bash
curl -s https://admin.localhost/api/v1/portal/phone/start \
  -H 'content-type: application/json' \
  -d '{"phone":"09123456789","captchaToken":"mock-pass"}'
curl -s 'http://localhost:8090/__mock/sms?to=09123456789'
```
