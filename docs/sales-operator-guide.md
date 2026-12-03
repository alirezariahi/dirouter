# Sales operator guide

This guide is for the person who sells DiRouter credit to customers: what to set up before the
first sale, and what to do day to day. Everything below is done on the **platform organization**
in the dashboard (**Billing**) or with the operator API under `/api/v1/orgs/{platform}/billing/…`.
The concept pages linked from each section have the exact rules.

All money is kept in USD in a double-entry ledger; tomans and rials are only how amounts are shown
and charged ([ADR-0008](adr/0008-ledger-in-usd-display-currency.md)). Whatever you sell, give away
or refund, the ledger stays zero-sum. The ledger check on **Billing → Customers** (or
`GET /orgs/{platform}/billing/ledger/check`) must answer `ok: true` with a total of `0.00000000`;
the worker repeats that audit every hour.

## Before the first sale

1. **Gateways.** Set the merchant keys of the gateways you have contracts with in the control-api
   environment ([payment gateways](payment-gateways.md), [environment reference](env-reference.md)),
   then switch them on and put them in order under **Billing → Gateways and rates**. A rial or
   toman gateway is offered only while an exchange rate is set.
2. **Exchange rate.** Choose a manual rial rate, or the automatic source with a margin
   ([toman pricing and the exchange rate](exchange-rates.md)). Set the stale limit to how long you
   accept an old rate; past it, top-ups still work and are marked `rateStale`.
3. **Top-up limits.** `topup.minUsd` and `topup.maxUsd` bound a free top-up (packages are not
   bound by them).
4. **Your legal details.** Fill in the platform organization's billing profile: they are printed as
   the seller on every official invoice and credit note ([official invoices](official-invoices.md)).
5. **VAT.** `tax.vatPercent` is applied by monthly invoices and shown on official top-up invoices.
6. **Prices.** Mark the models you sell as public and give them a sale price: a multiplier, a
   fixed price per request, context tiers or a price expression; the preview on
   **Billing → Pricing** shows cost, price and margin before you save
   ([sale pricing](concepts/sale-pricing.md)). Models sold below cost are flagged in the profit
   report.
7. **Sign-up.** Open portal sign-up and decide the welcome credit (`portal.welcomeCreditUsd`). With
   SMS codes on, the welcome credit is given once per mobile number
   ([portal sign-in](control-api/portal-signin.md)).

## Credit packages

A package is a price, a bonus in percent, a validity in days and optionally a list of models
([credit that expires and packages](concepts/credit-grants.md)).

- Create it under **Billing → Packages and gift credit** (`POST billing/packages`). The customer
  pays the price and receives price + bonus as one grant that expires `validityDays` after payment.
- A model list makes the credit usable for those models only. Keep it empty for general credit.
- Changing a package affects only later purchases; switch it off with `active: false` instead of
  deleting it.
- Expired credit leaves the wallet for the `expired` system account at the next minute's run (five
  minutes after the date), or at once with **Settle expired credit now**
  (`POST billing/grants/expire`).
- A package is refundable only in full, and only while its grant is untouched and not expired.

**Gift credit** for one customer is a grant too: give it an expiry date (`validDays` or
`expiresAt`) so it can never be refunded as money, and an idempotency key so a double click does
not give it twice.

## Coupons

A coupon lowers what the customer pays for a top-up; the customer still receives the full credit,
and the discount is paid by the `promo` account as credit that cannot be refunded
([coupons and referrals](concepts/coupons-referrals.md)).

- Percent or fixed amount, with an optional cap for percentages, a minimum top-up, a total number
  of uses, uses per organization and an expiry. Codes are stored in upper case.
- A use is counted only when the payment succeeds, so abandoned checkouts use nothing and the cap
  is never exceeded.
- Coupons do not combine with packages. Switch a coupon off with `active: false`.

## Referral terms

Referrals are off until you turn them on under **Billing → Packages, coupons, referrals**
(`referral` in the billing settings):

| Setting           | What to decide                                                           |
| ----------------- | ------------------------------------------------------------------------ |
| `basis`           | `topup`: a share of what the referred customer pays; `usage`: of its use |
| `rewardPercent`   | the share                                                                |
| `minTopupUsd`     | real money the referred customer must pay before anything is earned      |
| `maxRewardUsd`    | cap per referral (`0` is no cap)                                         |
| `rewardValidDays` | how long a reward stays valid (`0` never expires)                        |

Rewards are credit grants that cannot be withdrawn or refunded. They are derived again from real
payments each time (every five minutes, after each payment and refund, or at once with
**Settle rewards now**): gift credit earns nothing, a refund takes the matching reward back,
self-referral is refused, and nothing is paid while either side has no verified owner.

## Refunds and plan changes

Only unspent credit bought with a payment can be refunded, and never more than that payment brought
in ([refunds, credit notes and proration](concepts/refunds.md)).

- `refunds.requestWindowDays` is how long customers may ask (0 turns asking off);
  `refunds.autoWindowDays` is how long a request is carried out without you (0: never).
- Pending requests are under **Billing → Refunds**. Approve or reject them; you can also refund
  any payment directly, with the quote showing what is refundable.
- Stripe refunds go back through Stripe. The Iranian gateways cannot refund through their API: pay
  the customer yourself and enter the payout reference when approving; nothing is posted without
  it.
- Every completed refund issues a credit note (`CN-<year>-<number>`). A refused provider refund
  puts the credit back in the wallet and issues no note.
- Plan changes in the middle of a period are prorated automatically; customers see the quote
  before they switch.

## Exchange rate in daily work

- Watch **Billing → Gateways and rates → Rial exchange rate**: the rate in force, the last source
  error and the warning when the rate is stale.
- When the source jumps by more than three times, the reading is refused as implausible; if the
  jump is real, accept it with `POST billing/fx-rate/refresh?acceptAnyChange=true`.
- To stop using an old rate, switch to the manual rate.
- Every top-up keeps the rate it was charged at; a later change never touches it, and monthly
  invoices list each top-up with its own rate.

## Gateways in daily work

- If a gateway is down, payments fall back to the next offered gateway of the same currency; the
  failed attempt stays visible under **Billing → Payments**.
- Payments that were paid but never came back are settled by reconciliation every five minutes,
  or at once with **Reconcile with gateways**.
- NextPay and Vandar cannot say "verified before": if a payment shows as expired although the
  gateway's panel shows it paid, credit it by hand (**Billing → Customers → Manual credit**).

## Official invoices

Customers enter their legal details in the portal (the national ID's check digit is verified) and
ask for an official invoice of any successful top-up. Each payment gets one invoice numbered
`TOP-<year>-<number>`, issued with the details of that day; every organization's are listed by
`GET /orgs/{platform}/billing/official-invoices` ([official invoices](official-invoices.md)). They are documents
only and are not filed with the tax authority's system for you.

## BYOK fee

Customers may bring their own provider keys once you switch BYOK on under **Billing → Pricing →
Customer keys (BYOK)** ([customer BYOK](concepts/byok.md)). A request served by a customer key
costs you nothing and is charged `feePercent` of its normal sale price (default 5%). Keys of one
customer are never used for another; a customer chooses per key whether failures may fall back to
your capacity at the normal price. Switching BYOK off takes every customer key out of service at
once and keeps them for later.

## Checking it end to end

`node scripts/e2e/sprint-6.mjs` runs the sprint 6 flows against the development stack: sign-up with
an SMS code, a toman top-up, a package, usage, expiry, a referral, BYOK and a refund, with the
ledger check after each ([CI guide](ci.md#end-to-end-suite-on-the-dev-stack-card-341)).
