# Coupons, referrals and invite rewards

Code: `packages/db/src/coupons.ts`, `packages/db/src/referrals.ts`, `apps/control-api/src/billing/growth.*`, `apps/control-api/src/billing/credits.service.ts` (`creditPayment`, `referralChanged`), `apps/worker/src/wallets.ts` (`settleReferralRewards`) · card 35.5

## Coupons

A coupon lowers what a customer pays for a wallet top-up. The customer still receives the credit asked for; the difference is paid by the `promo` account.

| Field             | Meaning                                                              |
| ----------------- | -------------------------------------------------------------------- |
| `code`            | Letters, digits, dash and underscore; stored in upper case, unique   |
| `kind`            | `percent` (with `percent`, up to 100) or `amount` (with `amountUsd`) |
| `maxDiscountUsd`  | Cap of a percentage discount                                         |
| `minTopupUsd`     | Smallest top-up the coupon applies to                                |
| `maxRedemptions`  | Uses over all customers; without it unlimited                        |
| `perOrganization` | Uses per organization (default 1)                                    |
| `expiresAt`       | The coupon cannot start a payment after this moment                  |
| `active`          | Switch it off without deleting it                                    |

A discount is rounded down and always leaves at least USD 0.50 to pay (payment providers refuse smaller charges).

### Paying with a coupon

```http
POST /api/v1/orgs/{orgId}/wallet/payments
{ "provider": "stripe", "amountUsd": "20", "couponCode": "WELCOME25" }
```

With a 25% coupon the customer is charged 15 (`amountUsd` of the payment, in the provider's currency) and `discountUsd` is 5. When the provider confirms the payment, one ledger transaction (`payment:<id>`) credits the wallet with 20, debits `funding` by 15 and `promo` by 5. The 15 is plain balance; the 5 is a [credit grant](credit-grants.md) with source `coupon`: it is spent before the paid credit and can never be [refunded](refunds.md) as money. A refund of the payment is limited to the 15 that was paid.

### Refunding a top-up paid with a coupon

The discount does not survive a refund. A refund takes **the same share of the discount** back as of the payment, out of the coupon's grant, and returns it to `promo` in the refund's own ledger transaction (`refund:<id>`: wallet −(refund + share), `funding` +refund, `promo` +share). Refunding 6 of the 15 takes 2 of the 5 with it; refunding all 15 takes all 5, and the wallet is back where it was before the top-up. The last refund of a payment takes whatever the grant still holds, so rounding leaves nothing behind.

A part of the discount that has **already been spent** cannot be taken back, so the matching share of the payment cannot be refunded: with 2 of the 5 spent, at most `3 × 15 / 5 = 9` goes back, and the 6 that stay in the wallet keep the discount they were bought with. When the whole discount is spent the payment cannot be refunded at all (`blocked` in the refund quote says so). The limit is checked again inside the refund's transaction, so a discount spent between a request and its approval refuses the approval.

If the provider refuses the refund, the reversal puts the money and the share of the discount back.

The **use of the coupon stays counted** after a refund, also a full one: `redemptions` is not lowered and the same organization cannot use the code again beyond `perOrganization`. There is no operator setting to release it.

A coupon cannot be combined with a credit package. The top-up limits apply to the credit asked for.

`GET /orgs/{orgId}/wallet/coupons/check?code=…&amountUsd=…` returns `discountUsd` and `payUsd` without starting a payment. Unknown, switched-off, expired and used-up codes get the same answer, so codes cannot be probed.

### When a use is counted

A use is counted when the payment **succeeds**, in the payment's own database transaction and under a row lock on the coupon. A checkout that is abandoned uses nothing. Several customers may start a checkout while one use is left; the first payment to succeed takes it, and a payment that succeeds after the last use is gone is credited with exactly what was paid, without the discount. The cap is therefore never exceeded.

## Referrals

Every customer organization has a referral code and a sign-up link (`{PUBLIC_PORTAL_URL}/signup?ref=CODE`), created the first time it is asked for. A new organization names the code that brought it in with `POST /orgs/{orgId}/wallet/referral/claim`: once, and before its first completed payment. The portal remembers the `ref` of the link a visitor arrived with and claims it after sign-in.

### Terms

Billing settings, section `referral` (`PUT /orgs/{platform}/billing/settings`):

| Field             | Default | Meaning                                                                                                |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `enabled`         | `false` | Referrals are off until the operator turns them on                                                     |
| `basis`           | `topup` | `topup`: a share of what the referred organization pays. `usage`: a share of the paid credit it spends |
| `rewardPercent`   | `10`    | The share, in percent                                                                                  |
| `minTopupUsd`     | `5`     | Real money the referred organization must have paid before anything is rewarded                        |
| `maxRewardUsd`    | `0`     | Most one referral can earn; `0` means no cap                                                           |
| `rewardValidDays` | `0`     | Days a reward stays valid; `0` means it never expires                                                  |

### How the reward is computed

The reward is never taken from a promise; it is derived again from the books every time (`settleReferral`):

1. **Paid** is the sum of the referred organization's completed payments through a payment provider, minus its refunds. Gift codes, welcome credit, gift credit and manual credit are not payments and count for nothing.
2. While **paid** is below `minTopupUsd` the reward base is zero. Once it reaches the threshold, the base is everything paid so far (`topup`), or the usage paid from plain credit, never more than was paid (`usage`; usage paid by credit grants is left out).
3. If the base grew since the last settlement, the referrer receives `rewardPercent` of the difference, within `maxRewardUsd`. If it shrank (a refund), the same share of the reward is taken back from what the referrer has not spent yet.
4. What a refund calls back but the referrer has **already spent** is not forgotten: it stays on the referral as a debt (`rewardDebtUsd`). The next reward the referral earns covers the debt first, and only what is left of it is granted.

Each referral keeps a lifetime record next to the current figures: `grantedTotalUsd` (everything ever granted), `takenBackTotalUsd` (everything really taken back) and `rewardDebtUsd`. The reward the referrer holds or has spent is always `grantedTotalUsd − takenBackTotalUsd`, which equals `rewardedUsd + rewardDebtUsd` and never exceeds `maxRewardUsd`. The individual postings are the rows of `referral_rewards`.

The reward is **credit that cannot be withdrawn**: a credit grant with source `referral`, funded by `promo` (ledger kind `gift`, key `referral:<id>:<n>`). It pays for usage only; it cannot be refunded and cannot pay a plan fee. Taking a reward back is a balanced posting too (`referral-clawback:<id>:<n>`, wallet to `promo`).

Settlement runs right after each payment is credited and each refund completes, and the worker job `referral-rewards` runs it for every referral every five minutes (the only trigger on the `usage` basis). The operator can run it at once with `POST /orgs/{platform}/billing/referrals/settle`. Running it with nothing new changes nothing.

### Abuse

- **Self-referral.** Claiming one's own code is refused, and so is claiming the code of an organization that shares a member with the claimer. Every refusal has the same answer and is written to the audit log (`billing.referral_refused`). If a person joins both organizations later, the referral is found at the next settlement and marked `blocked`; a blocked referral earns nothing.
- **Unverified accounts.** Nothing is granted while the referred organization or the referrer has no owner with a verified email (card 23.4). The base stays unrewarded, so the reward arrives once both are verified.
- **Paying and refunding.** A refund lowers what was paid, so the reward shrinks with it; a refund that takes the total below the threshold takes the whole reward back, as far as it is unspent. The spent part becomes the referral's debt, so paying again after a refund earns nothing until the new reward exceeds that debt. Paying, spending the reward and refunding in a loop therefore earns one reward, not one per round, and the cap is a cap over the referral's whole life.
- **Free credit.** Only provider payments count. On the `usage` basis the base can never exceed what was paid, and usage paid by grants is ignored, so gift or welcome credit cannot be turned into a reward.

Not covered: two unrelated-looking accounts of one person with different verified emails that really pay. The threshold and the cap bound what that can earn.

## API

Customer:

| Endpoint                                   | Permission      | Purpose                                         |
| ------------------------------------------ | --------------- | ----------------------------------------------- |
| `GET /orgs/{orgId}/wallet/coupons/check`   | `billing:read`  | What a coupon takes off a top-up                |
| `GET /orgs/{orgId}/wallet/referral`        | `billing:read`  | Code, link, terms, own referrals and rewards    |
| `POST /orgs/{orgId}/wallet/referral/claim` | `billing:write` | Name the code that brought this organization in |

The referral summary shows when each referral happened, its state and its reward, not who was referred.

Operator (platform organization only):

| Endpoint                                         | Permission      | Purpose                                  |
| ------------------------------------------------ | --------------- | ---------------------------------------- |
| `GET /orgs/{platform}/billing/coupons`           | `billing:read`  | All coupons with their uses              |
| `POST /orgs/{platform}/billing/coupons`          | `billing:write` | Define a coupon                          |
| `PATCH /orgs/{platform}/billing/coupons/{id}`    | `billing:write` | `active`, `maxRedemptions`, `expiresAt`  |
| `GET /orgs/{platform}/billing/referrals`         | `billing:read`  | Every referral, both sides, base, reward |
| `POST /orgs/{platform}/billing/referrals/settle` | `billing:write` | Settle every referral now                |

## Where to see it

- Dashboard → Billing → **Packages, coupons, referrals**: coupons with uses and a switch, the referral terms, a button to settle rewards and the list of referrals with the reason a blocked one was blocked.
- Portal → Billing: a coupon field in the top-up form with a check that shows the amount to pay, and the "Invite friends" card with the link and the rewards earned.

## Tests

| Acceptance criterion                                                            | Test                                                                                                                                               |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| The referral reward is paid only after the referred organization really tops up | `growth.integration.test.ts` › "the referral reward is paid only after the referred organization really tops up"; `packages/db/src/growth.test.ts` |
| Abuse: self-referral earns nothing                                              | `growth.integration.test.ts` › "abuse: self-referral earns nothing"                                                                                |
| Abuse: an unverified account earns nothing                                      | `growth.integration.test.ts` › "abuse: an unverified account earns nothing until its email is verified"                                            |
| Abuse: a pay, spend, refund loop earns one reward                               | `growth.integration.test.ts` › "abuse: paying, spending the reward and refunding again and again earns one reward"                                 |
| Coupon limits and expiry                                                        | `growth.integration.test.ts` › the `coupons` block                                                                                                 |

The integration test is `apps/control-api/src/billing/growth.integration.test.ts`.
