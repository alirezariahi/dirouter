# Auto-recharge and the low-balance alert (card 35.1)

> Code: `apps/control-api/src/billing/payments/auto-recharge.service.ts` (settings and the run), `payments.service.ts` (`chargeStored`, `start`), `providers.ts` (`StoredMethodProvider`), `apps/worker/src/alerts.ts` (`wallet_balance_low`). Portal: **Billing → Auto-recharge and balance alert**.

A prepaid organization stops being served when its wallet is empty. Auto-recharge tops the wallet up before that happens; the low-balance alert tells the customer early.

## What the customer sets

| Setting                 | Meaning                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- |
| On / off                | Auto-recharge of this organization                                               |
| Balance threshold (USD) | Recharge when the ledger balance is **at or below** this                         |
| Amount (USD)            | Credit bought by each recharge; must be inside the operator's top-up limits      |
| Gateway                 | One of the payment gateways the operator offers                                  |
| Most recharges in 24 h  | 1 to 10, default 3; counts every attempt, successful or not, and every link sent |
| Low-balance alert (USD) | Balance at which the alert fires; empty switches it off                          |

`GET` and `PUT /api/v1/orgs/:orgId/wallet/auto-recharge` (`billing:read` / `billing:write`). The answer also carries the state: `mode` (`stored_method` or `payment_link`), `storedMethods`, `attemptsToday`, `consecutiveFailures`, `lastFailureReason`, `pausedAt` and `pendingPayment` (a prepared link that is still payable). Every change is in the audit log as `billing.auto_recharge_changed`.

## How a recharge is paid

- **Stored payment method** (Stripe). A top-up made with **Keep the card for auto-recharge** (`saveMethod: true` on `POST wallet/payments`) creates a Stripe customer and saves the card for off-session use. After the payment is credited DiRouter stores only Stripe's references (`cus_…`, `pm_…`) and a label such as `visa •••• 4242`; never card data. A recharge is then an off-session PaymentIntent with the payment id as idempotency key. `DELETE wallet/stored-methods/:provider` forgets the method.
- **Payment link** (Zarinpal and every other gateway that keeps no payment method, or Stripe without a stored card). The checkout is created exactly like a manual top-up and its link is emailed to the organization's owners and admins; the portal shows it too. While that link is still payable nothing else is attempted.

Either way the payment is an ordinary row in `payments` (`origin` = `auto_recharge` or `auto_recharge_link`) and is credited by the same `settle` as every top-up: one balanced `topup` transaction with idempotency key `payment:<id>`, so the ledger stays zero-sum and a repeated callback or reconcile never credits twice.

## A charge whose outcome is not known

A charge to a stored card can end three ways, and only two of them are answers:

| What the gateway says                                                | Payment     | Auto-recharge                               |
| -------------------------------------------------------------------- | ----------- | ------------------------------------------- |
| Paid                                                                 | `succeeded` | credited, failure count reset               |
| Declined, or the card needs the payer (3-D Secure)                   | `failed`    | a failure: email, back-off, pause (below)   |
| Nothing (timeout, network error, 5xx), or the intent is `processing` | `pending`   | **not a failure**; nothing new is attempted |

In the third case the card may have been charged. The payment therefore stays `pending` (the reason is kept in its `failureReason` until it is settled), the run reports `pending`, no failure email is sent, and no new charge is attempted while that payment is open.

Payment reconciliation (every five minutes, for payments older than two minutes) finds out:

- A payment **with** a gateway reference (a `processing` PaymentIntent) is read back. `succeeded` credits it, a declined or cancelled intent fails it, `processing` leaves it pending.
- A payment **without** a reference never got an answer. Reconciliation sends **the same request again with the same idempotency key** (the payment id). Stripe then returns the result of the first attempt, or, if the first attempt never arrived, carries the charge out now. Either way the card is charged at most once, and a charge that went through is credited exactly once by the ordinary `settle` (`payment:<id>`).

The request is repeated only while the gateway still remembers the key: for 23 hours (Stripe keeps idempotency keys for 24). It also needs the stored card it was first sent with. When it can no longer be repeated (the window has passed, or the customer removed the card), the charge is **looked up instead**: Stripe's PaymentIntent search on `metadata['paymentId']`, which every off-session charge carries. A charge found is followed like any other (its PaymentIntent becomes the payment's reference and is credited once if it succeeded); nothing is charged by the lookup.

A pending payment does not block auto-recharge for ever. A payment without a gateway reference expires once it is **certain that nothing was paid** and it is an hour old (`UNANSWERED_EXPIRE_MS`):

- a stored-card charge the lookup says the gateway never received (the hour lets Stripe's search catch up with recent writes);
- a checkout or payment link that never started at the gateway (the process stopped between creating the row and the gateway's answer): nobody was given a page to pay on.

A charge whose outcome is still unknown (the gateway does not answer the repeat or the lookup) never expires, however old: the card may have been charged. It stays pending, and auto-recharge waits, until the gateway answers.

## The run

The control-api checks every organization with auto-recharge on once a minute (one replica at a time, Valkey lock `dirouter:billing:auto-recharge:run`). The trigger is the ledger balance in PostgreSQL, so a recharge follows the charge that crossed the threshold by at most about a minute. Choose a threshold that covers a minute of your heaviest traffic.

## Failures never loop

1. An attempt is claimed on the settings row before anything is charged, so two replicas cannot both charge.
2. A failed charge (declined card, a payment link that could not be prepared because the gateway is down, gateway no longer offered) is recorded on the row, written to the audit log (`billing.auto_recharge_failed`) and **emailed to the owners and admins** with the gateway's reason.
3. The next attempt waits: 15 minutes after the first failure, 30 after the second.
4. The **third failure in a row pauses** auto-recharge. Nothing is attempted again until the customer saves the settings, which is their "try again".
5. All attempts together are capped by the 24-hour limit. Reaching it is emailed once.

Emails go out through the deployment's SMTP server (`SMTP_URL`, see the [environment reference](env-reference.md)). Without SMTP the state is still visible in the portal and the API.

## Low-balance alert

The threshold typed in the portal is kept as an ordinary [alert rule](alerts.md) of type `wallet_balance_low` named _Low wallet balance_, with a one-day silence window and an email channel _Billing contact_ addressed to the person who first set it. The worker evaluates and delivers it like every other rule, so it can be pointed at Slack, Telegram or a webhook from the dashboard's **Alerts** page, and further `wallet_balance_low` rules can be added there.

## Trying it on the dev stack

The mock provider's Stripe keeps cards and accepts off-session charges (`POST /stripe/v1/payment_intents`). `POST /__payments/stripe/customers/:id/decline` with `{ "declined": true }` makes a customer's card refuse later charges, which is how the failure path is exercised; see [mock-provider.md](mock-provider.md).

The unknown outcomes are exercised with `POST /__payments/stripe/intents/next`: `{ "lostAnswer": 1 }` makes the mock carry out the next off-session charge and answer 503, `{ "processing": 1 }` leaves the next intent `processing`, and `POST /__payments/stripe/intents/:id/settle` with `{ "status": "succeeded" }` or `{ "status": "requires_payment_method" }` is the bank's late answer. `GET /stripe/v1/payment_intents/search?query=metadata['paymentId']:'…'` finds the charge of a payment, and `GET /__payments` lists the off-session charges under `stripeIntents`, with the payment id each one was made for.

## Tests

`apps/control-api/src/billing/payments/auto-recharge.integration.test.ts` (fake Stripe and Zarinpal, real PostgreSQL, Valkey and SMTP), `apps/worker/src/alerts.test.ts` (`wallet_balance_low`), `apps/portal/src/billing.test.tsx`.
