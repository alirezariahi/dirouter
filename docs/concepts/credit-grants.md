# Credit that expires and credit packages

Code: `packages/db/src/grants.ts`, `packages/db/src/ledger.ts`, `apps/control-api/src/billing/credits.*`, `apps/worker/src/wallets.ts`, `packages/contracts/src/wallet.ts` · card 35.2

## What a grant is

A **credit grant** is credit inside a customer's prepaid wallet that carries conditions: an expiry date, a list of models it pays for, or both. Its amount is posted to the double-entry ledger like any other credit, so it is part of the wallet balance. The `credit_grants` row only earmarks it: how much is left, until when, and for which models.

A grant comes from one of these sources:

| Source               | How it is created                                                                      | Funded from                            |
| -------------------- | -------------------------------------------------------------------------------------- | -------------------------------------- |
| `package`            | A customer buys a credit package through a payment provider                            | `funding` (price) + `promo` (bonus)    |
| `manual`             | The operator gives gift credit to one customer                                         | `promo`                                |
| `gift`               | A gift or recharge code from a batch with `creditValidDays` is redeemed                | `promo` (gift) or `funding` (recharge) |
| `referral`, `coupon` | Rewards and discounts of card 35.5 (see [coupons and referrals](coupons-referrals.md)) | `promo`                                |

Credit without conditions (a plain top-up, a gift code without a validity) is not a grant; it is the **plain balance**.

## Spending order

When the worker charges a request (`chargeWallet` → `chargeUsageInTransaction`), it pays in this order:

1. the plan allowance of the current period (card 19.4);
2. credit grants, **the one that expires first going first** (grants without an expiry date last);
3. the plain balance.

A grant pays for a request only when both hold:

- it had not expired when the request happened (the usage event's `occurredAt` is compared with `expiresAt`, so an event that is charged late is still judged by the time of the request);
- its model list is empty, or contains the model that served the request (`resolvedModelId`).

Credit held by grants that do not qualify is never touched. If the qualifying grants and the plain balance cannot cover the charge, the rest is written off (the same rule as for an empty wallet), and the gateway refuses the next request.

Every other debit (a plan fee, a refund, a manual debit by the operator) may spend the plain balance only. `postInTransaction` refuses a debit that would leave the wallet with less than its grants hold, and a plan fee above the plain balance leaves the subscription past due.

The ledger transaction of a usage charge records which grants paid, in `metadata.grants` (`[{ "id": "grt_…", "amountUsd": "…" }]`).

A request is charged once. The charge takes the wallet's row lock first and then looks for the request's posting (`usage:<requestId>`), so a usage event that is delivered again, also while the first delivery is still being charged, posts nothing and takes nothing from any grant.

## At the gateway

The gateway reserves credit in Valkey before it calls a provider (see `packages/contracts/src/wallet.ts`). The wallet hash carries a `grants` field next to `balance`: a JSON array of `[units, expiresAtMs or 0, [modelId, …]]`, one entry per grant with a condition. For the reservation:

- a grant whose expiry time has passed pays nobody, even if the worker has not posted the expiry yet. Batches and video tasks are charged when they end, so for them a grant that expires before their hold runs out (the batch's completion window plus an hour, six hours for a video) does not count either: the worker would no longer let it pay;
- a grant with a model list pays a request only when the list contains **all** models the request may land on (its routing candidates). A request with fallbacks to a model outside the list cannot count on that credit;
- everything else (plain credit, the allowance, grants limited only by a date) pays any request.

Each hold remembers the models it was reserved for (`<units>:<expiresAtMs>:<modelIds>`). A request is reserved only when all holds, its own included, can be paid at once: their total stays within the spendable credit, and, when the wallet has conditional grants, a max-flow over the holds and the credit pools they may draw on covers every hold. So with 10 for model A, 10 for model C and nothing plain, a hold of 10 on model A leaves the 10 for model C to a request on C, and the holds together never exceed what the wallet can pay.

The chat, Responses and Messages pipeline, the shared metered pipeline, batches, video tasks and Realtime sessions pass their candidate models. Web search and web fetch have no model and pass none, so model-limited credit never pays them; credit limited only by an expiry date counts everywhere.

The field is written by the same scripts that copy the balance (after every posting, by the worker's `wallet-sync` every minute, and after an expiry run), so a gateway that has not been upgraded simply ignores it.

## Expiry

The worker job `credit-expiry` runs every minute. For every grant past its date it posts one balanced transaction of kind `expiry` (idempotency key `expiry:<grantId>`):

| Account            | Amount            |
| ------------------ | ----------------- |
| customer wallet    | −unused remainder |
| `expired` (system) | +unused remainder |

and closes the grant (`remainingUsd = 0`, `expiredAt`, `expiryTransactionId`). `expired` (`wal_system_expired`) is a system wallet like `revenue` and `promo`. Because the posting is balanced, the ledger audit (`GET /orgs/{platform}/billing/ledger/check`, and the worker's hourly `ledger-audit`) stays at a total of exactly zero after any number of expiries.

The job waits five minutes after the expiry date before it posts, so a request made just before the date is still charged to the grant when its usage event arrives. The grant stops paying at its expiry date regardless: both the charge and the gateway compare against the time of the request. The operator can post expired grants at once with `POST /orgs/{platform}/billing/grants/expire`.

A grant whose payment has a [refund](refunds.md) **in progress** is skipped until the refund is decided. The refund has taken credit out of the grant and puts it back if the provider refuses; closing the grant in between would leave that credit in the wallet with no grant to expire it. After a refused refund the grant holds its credit again and the next run expires it; after a successful one the emptied grant is closed. Should credit ever come back to a grant that is already closed, the reversal posts it to `expired` in the same transaction (`refund-reversal-expiry:<refundId>`), so the wallet never holds granted credit without a live grant.

The expiry shows on the customer's statement and on the monthly invoice as its own kind (`expiry`).

## Packages

A package has a price, a bonus in percent of the price, a validity in days and a model list (empty means every model). The customer pays the price and receives `price + price × bonus / 100` (rounded down to 8 decimals) as one grant that expires `validityDays` after the payment succeeds.

Buying one uses the ordinary payment flow (card 19.2) with `packageId` instead of `amountUsd`:

```http
POST /api/v1/orgs/{orgId}/wallet/payments
{ "provider": "stripe", "packageId": "pkg_…" }
```

The amount charged is the package price at that moment; the top-up limits do not apply to packages. When the provider confirms the payment, one ledger transaction (`payment:<id>`, kind `topup`) credits the wallet with the whole grant, debits `funding` by the price and `promo` by the bonus. The bonus, validity and model list are read from the package when the money arrives; grants already given keep their terms when a package changes later.

## API

Customer routes (members of the organization):

| Endpoint                            | Permission     | Purpose                                            |
| ----------------------------------- | -------------- | -------------------------------------------------- |
| `GET /orgs/{orgId}/wallet/grants`   | `billing:read` | Grants that still hold credit; `?all=true` for all |
| `GET /orgs/{orgId}/wallet/packages` | `billing:read` | Packages on sale                                   |
| `GET /orgs/{orgId}/wallet`          | `billing:read` | The summary now includes `grantedUsd`              |

Operator routes (platform organization only; any other organization gets 404):

| Endpoint                                                       | Permission      | Purpose                                                                                                    |
| -------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /orgs/{platform}/billing/packages`                        | `billing:read`  | All packages                                                                                               |
| `POST /orgs/{platform}/billing/packages`                       | `billing:write` | Define a package                                                                                           |
| `PATCH /orgs/{platform}/billing/packages/{id}`                 | `billing:write` | Change it or take it off sale (`active`)                                                                   |
| `GET /orgs/{platform}/billing/wallets/{customerOrgId}/grants`  | `billing:read`  | A customer's grants                                                                                        |
| `POST /orgs/{platform}/billing/wallets/{customerOrgId}/grants` | `billing:write` | Gift credit: `amountUsd`, `reason`, `idempotencyKey`, `validDays` or `expiresAt`, optional `allowedModels` |
| `POST /orgs/{platform}/billing/grants/expire`                  | `billing:write` | Post expired grants now                                                                                    |

Model lists hold model ids; an unknown id is refused. Responses also carry `allowedModelSlugs` for display. Gift code batches accept `creditValidDays` (`POST /orgs/{platform}/billing/gift-batches`); without it the redeemed credit never expires, as before.

## Where to see it

- Dashboard → Billing → **Packages and gift credit**: packages, gift credit for a customer, the customer's grants and a button to settle expired credit.
- Portal → Billing: the customer's grants (what is left, until when, for which models) and the packages on sale with a buy button per payment provider.

## Tests

| What                                                                                         | Test                                                       |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Spending order, model limits, expiry postings, the audit after expiry                        | `apps/worker/src/credit-grants.integration.test.ts`        |
| The gateway does not reserve against expired or model-limited credit                         | `apps/gateway/src/wallet-guard.test.ts`                    |
| One model's hold does not use up another model's credit; holds never exceed spendable credit | `apps/gateway/src/wallet-guard.test.ts`                    |
| Packages, gift credit, gift codes with a validity, the expiry route                          | `apps/control-api/src/billing/credits.integration.test.ts` |
