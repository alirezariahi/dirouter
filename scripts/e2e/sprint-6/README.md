One module per sprint 6 card, named after the card key (`35.1.mjs`, `36.4.mjs`, …), plus `37.1.mjs`
with one customer's journey through the money flows. Each exports `register(ctx)`; `ctx` has
`scenario(name, fn)`, `cleanups`, `api`, `org(method, path, body, expected)` (the platform
organization), `billing(patch)` (billing settings; the runner restores them at the end),
`customer(label)` (a new verified portal customer with `cust(...)`, `key()`, `balance()`),
`adjust`, `pay` (a top-up through a mock gateway), `publicModel` (a public platform model on the
mock provider), `ask`, `logged`, `usageDebit`, `ledgerTransaction`, `walletEntry`, `mockStats`,
`withHealthProbes`, `mailTo` and `skip`. Shared helpers (requests, SQL, Valkey, waiting) come from
`../harness.mjs`. Run one card with `node scripts/e2e/sprint-6.mjs 35.1`.

The runner checks the ledger audit (`GET /orgs/org_dev/billing/ledger/check`) after every
scenario and once more at the end (card 37.1). Every run uses new customers and names, so it can
run again on the same stack.

Portal sign-in with a mobile number and the captcha (36.4, and the first journey step of 37.1)
are skipped unless control-api has these variables, which point them at the mock provider (the
CI job sets them):

```sh
SMS_PROVIDER=kavenegar SMS_API_KEY=dev SMS_TEMPLATE=otp SMS_BASE_URL=http://mock-provider:8090
CAPTCHA_PROVIDER=turnstile CAPTCHA_SITE_KEY=dev CAPTCHA_SECRET=dev CAPTCHA_VERIFY_URL=http://mock-provider:8090/captcha/siteverify
```

Where time has to pass, the scenarios use the hooks that exist instead of waiting: gift credit
that expires seconds later and `POST billing/grants/expire` (35.2), `last_attempt_at` moved back
to skip the auto-recharge back-off (35.1), a subscription period moved 15 days back (35.7), and
an account soft-deleted in PostgreSQL because there is no API to delete one (36.4).
