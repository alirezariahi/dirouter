---
'@dirouter/contracts': minor
'@dirouter/db': minor
'@dirouter/control-api': minor
'@dirouter/portal': minor
'@dirouter/dashboard': minor
'@dirouter/mock-provider': minor
---

Portal sign-in with a mobile number and an SMS code, Google, GitHub and Telegram, and a captcha on
sign-up and sign-in. SMS codes go through one interface with Kavenegar, SMS.ir and a generic
webhook behind it (`SMS_PROVIDER`); codes are stored hashed, expire, tolerate five wrong answers
and are rate limited per number and per address. While SMS codes are on, the welcome credit needs
a verified mobile number and each number receives it once, also after the account is deleted and
the number registers again. Google and GitHub use state and PKCE, Telegram's login signature is
verified. `CAPTCHA_PROVIDER` (Turnstile, hCaptcha or reCAPTCHA) guards portal sign-up, SMS codes
and password sign-in in the portal and the dashboard. mock-provider simulates the SMS services,
the captcha and GitHub. New error codes: `otp_invalid` and `captcha_failed`.
