# Payment gateways (cards 19.2 and 35.4)

> Code: `apps/control-api/src/billing/payments` — `providers.ts` (the interface, Zarinpal, Stripe), `iranian-providers.ts` (Zibal, NextPay, Vandar), `payments.service.ts` (checkout, callback, settle, reconcile, fallback). Simulators: `apps/mock-provider/src/payments.ts`.

A wallet top-up goes through one of five gateways. Every one implements the same `PaymentProvider` interface, so the rest of billing (the ledger posting, reconciliation, auto-recharge, invoices) does not know which one took the money.

| Gateway  | Charges        | Environment                                  | Start                          | Confirmation                                                                      |
| -------- | -------------- | -------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------- |
| Zarinpal | rials          | `ZARINPAL_MERCHANT_ID`, `ZARINPAL_BASE_URL`  | `POST pg/v4/payment/request`   | `verify` (100 verified, 101 verified before)                                      |
| Zibal    | rials          | `ZIBAL_MERCHANT_ID`, `ZIBAL_BASE_URL`        | `POST v1/request`              | `v1/verify` (100 verified, 201 verified before); `v1/inquiry` when verify refuses |
| NextPay  | tomans (`IRT`) | `NEXTPAY_API_KEY`, `NEXTPAY_BASE_URL`        | `POST nx/gateway/token` (form) | `nx/gateway/verify` (code 0)                                                      |
| Vandar   | rials          | `VANDAR_API_KEY`, `VANDAR_BASE_URL`          | `POST api/v3/send`             | `api/v3/verify` (status 1)                                                        |
| Stripe   | US cents       | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Checkout Session               | signed webhook, then the session is read back                                     |

A gateway is offered to customers when three things hold: its key is set in the control-api environment, the operator switched it on in **Billing → Gateways and rates**, and (for a gateway that does not charge dollars) an `IRR` exchange rate is set. `GET /orgs/:orgId/wallet/payment-options` lists the offered gateways in the operator's order.

## One payment, step by step

1. `POST /orgs/:orgId/wallet/payments` with `provider` and `amountUsd`. A `payments` row is created `PENDING` with the amount frozen in the gateway's currency: `amountUsd × rate`, rounded **up** to the gateway's unit (a rial; ten rials for NextPay, which counts in tomans), so the payer never pays less than the credit.
2. The customer pays on the gateway's page and is sent back to `GET /api/v1/payments/<gateway>/callback`.
3. The callback parameters only say _which_ payment it is. The gateway itself is asked (verify) before anything is credited, and the amount it reports must equal the frozen amount.
4. `settle` marks the payment `SUCCEEDED` and posts the credit in the same database transaction, with the ledger idempotency key `payment:<id>`.

### A repeated callback never credits twice

The payer can reload the callback page, the gateway can call it again, and reconciliation can reach the same payment at the same moment. Whatever arrives, `settle` only credits a payment that is not `SUCCEEDED` yet (one `UPDATE` claims it under the row lock) and the ledger refuses a second transaction with the same idempotency key. A gateway that refuses to verify a second time (NextPay, Vandar) therefore changes nothing: a failed answer never touches a succeeded payment. A forged "OK" callback for a cancelled payment fails at the verify step.

## Reconciliation

Every five minutes (and on **Reconcile with gateways** in the dashboard) the control-api asks the gateways about payments that have been pending for more than two minutes: a payer who closed the tab before coming back, a callback that hit an outage.

- Paid: credited, exactly as the callback would have.
- The redirect gateways cannot tell "not paid yet" from "failed", so a payment that does not verify stays pending while its session can still be paid (30 minutes; 15 for NextPay, which returns an unverified payment to the payer after 10) and becomes `EXPIRED` after that.
- Gateway unreachable: left pending for the next run.

## The customer's choice and fallback

The portal shows one **Pay** button per offered gateway. If the chosen gateway cannot start the checkout (unreachable, HTTP 5xx, or it refuses the request), the control-api tries the other offered gateways **of the same currency**, in the operator's order, and answers with the one that took it:

```json
{ "paymentId": "pay_…", "redirectUrl": "https://…", "provider": "nextpay", "fallbackFrom": "zibal" }
```

- The failed attempt stays on record as its own `FAILED` payment with the gateway's reason, so the operator sees the outage under **Billing → Payments**.
- A rial gateway never falls back to Stripe (or the reverse): a dollar card payment is not a substitute for a Shetab card payment.
- `"fallback": false` in the request turns it off; the answer is then **503** like before.
- When every candidate fails the answer is **503** and nothing is charged.

## Adding a gateway

Implement `PaymentProvider` (`createCheckout`, `confirm`, `callbackRef`, and `abandonAfterMs` for a verify-only gateway; `minorStep` when it does not count in single minor units), add its name to `PAYMENT_PROVIDERS`, construct it in `PaymentsService` from its environment variables, document those in the [environment reference](env-reference.md), and add a simulator to the mock provider with an integration test like `gateways.integration.test.ts`.

## Simulators

The mock provider (`http://mock-provider:8090` on the dev stack) answers for all five gateways; the dev Compose file points the control-api at it, so top-ups work end to end without merchant accounts. Each payer page takes `?result=OK` (default) or `?result=NOK`:

| Gateway  | Payer page                                     |
| -------- | ---------------------------------------------- |
| Zarinpal | `/zarinpal/pg/StartPay/:authority`             |
| Zibal    | `/zibal/start/:trackId`                        |
| NextPay  | `/nextpay/nx/gateway/payment/:transId`         |
| Vandar   | `/vandar/v3/:token`                            |
| Stripe   | `/stripe/pay/:id` (`?result=paid` or `cancel`) |

`POST /__payments/outage` with `{ "provider": "zibal", "down": true }` makes that gateway answer 503 until it is switched back (`"down": false`), which is how fallback and pending-until-reconciled are exercised. `GET /__payments` shows every simulated payment.

## Before going live

The Zibal, NextPay and Vandar adapters are tested against these simulators only. NextPay's request and response fields were checked against its published documentation; the Zibal and Vandar adapters follow their public API as commonly integrated and **must be run once against each gateway's sandbox** (Zibal's sandbox merchant is `zibal`) before real money goes through them. Two limits are known:

- NextPay and Vandar have no documented "already verified" answer. If the control-api crashes between a successful verify and its own database commit, that payment stays pending and later expires although the gateway holds the money; it then has to be credited by hand (**Billing → Customers → Manual credit**) after checking the gateway's panel. Zarinpal and Zibal answer a repeated verify with "verified before", so they recover on their own.
- NextPay amounts are whole tomans, so its charge can be up to 9 rials above the exact conversion.

## Tests

`apps/control-api/src/billing/payments/gateways.integration.test.ts` (Zibal, NextPay, Vandar, fallback), `payments.integration.test.ts` (Zarinpal, Stripe), `providers.unit.test.ts` (rounding).
