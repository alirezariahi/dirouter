# Refunds, credit notes and plan-change proration

Code: `apps/control-api/src/billing/refunds.*`, `packages/db/src/refunds.ts`, `packages/db/src/subscriptions.ts` (`prorate`, `changeSubscriptionPlan`), `apps/control-api/src/billing/payments/providers.ts` · card 35.7

## What can be refunded

A refund returns money for one wallet top-up (a payment of card 19.2). Only **unspent credit** can go back:

- The wallet's **plain balance** is the first limit: the balance minus what its [credit grants](credit-grants.md) hold and minus the gateway's open reservations. Credit given as a grant (gift credit with an expiry date, a package bonus, a referral reward) is never refundable.
- Of the plain balance, only the customer's own **paid credit** can go back (see below).
- A refund of a payment is also limited to what was paid for it and not yet refunded. Several partial refunds of one payment are possible; together they never exceed the payment.
- A top-up paid with a **coupon** (card 35.5) gives the same share of its discount back to `promo` with every refund; where the discount has been spent, that share of the payment cannot be refunded. See [coupons](coupons-referrals.md#refunding-a-top-up-paid-with-a-coupon).
- A **package purchase** (card 35.2) is refunded only in full and only while its grant is untouched and not expired. The whole grant is taken back: the price returns to the customer, the bonus to the `promo` account.

### Given credit is not refundable

Plain credit that did not come from a payment (a gift code without a validity, a manual credit by the operator) is part of the plain balance, but it never leaves the wallet as money. For refunds, **spending uses up the paid money first**. Across the organization:

```text
paid credit left = paid − refunded − spent from the plain balance
refundable       = max(0, min(plain balance, paid credit left))
```

- **paid**: completed top-ups of plain credit. Package purchases are left out; they are refunded through their grant (above).
- **refunded**: refunds of those top-ups that succeeded or are in progress.
- **spent from the plain balance**: usage the plain balance paid (what credit grants paid does not count), plan fees net of proration credits, and manual debits net of manual credits when the net is a debit.

A single payment is still capped at what was paid for it minus its own refunds. Example: 10 paid and 30 given by the operator; after 25 of usage the balance is 15, all of it given credit, and nothing can be refunded. After only 4 of usage, 6 can be refunded although the balance is 36.

The limit is computed from lifetime totals, so given credit that was spent before a payment was made also counts against that payment. Give credit as a grant (`creditValidDays` on a gift code batch, or a manual grant) to keep it apart: grants are spent first and never enter this calculation.

The rule is checked when the refund is quoted and again inside the refund's transaction, under the wallet's row lock, so usage charged between a request and its approval lowers what the approval can return.

`GET /orgs/{orgId}/wallet/payments/{id}/refund-quote` answers with `paidUsd`, `refundedUsd`, `refundableUsd`, the `method`, whether the customer may still ask (`requestable`), whether a request is carried out at once (`automatic`) and, when nothing can be refunded, why (`blocked`).

## How a refund is carried out

1. **Ledger first.** In one database transaction the payment row is locked, the limits are checked again, and the credit leaves the wallet: a transaction of kind `refund` with the idempotency key `refund:<id>` (wallet −amount, `funding` +amount). The ledger refuses a debit beyond the plain balance, so two refunds at the same moment, or a refund racing a usage charge, cannot return more than is there. The refund becomes `processing`.
2. **Money back.**
   - `gateway`: the payment provider returns the money. Stripe is asked through its Refunds API with the refund id as `Idempotency-Key`, so a repeated call never refunds twice.
   - `manual`: the provider's adapter cannot refund (Zarinpal). The operator pays the customer back and records the payout reference when approving; without a reference nothing is posted.
3. **Result.**
   - Success: the refund becomes `succeeded` and its credit note is issued in the same transaction.
   - The provider refuses: every leg of the debit is posted back (`refund-reversal:<id>`), the credit is in the wallet again and the refund is `failed` with the provider's reason. No credit note is issued.
   - The provider cannot be reached: the refund stays `processing` with the credit out of the wallet. Approving it again repeats the provider call with the same idempotency key. While a package refund is `processing`, the [expiry run](credit-grants.md#expiry) leaves the package's grant alone, so a refusal that arrives after the grant's date still finds a grant to put the credit back into; that grant then expires in the ordinary way.

Step 1 takes its locks in the order every other wallet operation uses: the refund and payment rows, then the wallet, then the wallet's credit grants (a usage charge and the expiry run take the wallet and then the grants). If PostgreSQL still rolls the transaction back as a deadlock victim or for a serialization failure, the step is run again, up to four times. Only a **refusal** (nothing left to refund, the payment not completed, the package used) closes a request as `failed`. A database error says nothing about the refund: nothing was posted, the request stays `pending`, the API answers 503, and approving it again carries it out.

What goes back in the payment's currency is the same share of what was charged, rounded down; the last refund of a payment returns exactly the rest, so partial refunds add up to the payment and never beyond it.

## Who decides

Billing settings, section `refunds` (`PUT /orgs/{platform}/billing/settings`):

| Field               | Default | Meaning                                                                                                |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `requestWindowDays` | `30`    | Days after a payment in which the customer may ask for a refund. `0` turns asking off.                 |
| `autoWindowDays`    | `0`     | Days after a payment in which a request is carried out at once, without the operator. `0` means never. |

A customer's request inside the automatic window is executed immediately when the provider can refund (`automatic: true`). Every other request is `pending` until the operator approves or rejects it. The operator can refund any completed payment at any time.

Saving the settings keeps every top-level section the request does not send, so a page that edits one section does not reset the others.

## Credit notes

Every completed refund gets a **credit note**, the correcting document: number `CN-<year>-<6 digits>` (sequential per year, allocated under an advisory lock in the transaction that completes the refund, so a failed refund uses no number), the amount in USD and in the payment's currency, the reason, the seller's and buyer's legal details as they are that day, the refund's ledger transaction, and the number of the invoice of the month the payment was made in, when that month has been invoiced.

Top-ups are not sales: invoices bill usage and plan fees, and their VAT is computed on those. A refund therefore changes no invoice total and no VAT; it appears on the month's invoice as a wallet movement of kind `refund`, and the credit note is the document that explains it. Credit notes are available as JSON; there is no PDF for them yet.

## API

Customer (members of the organization):

| Endpoint                                              | Permission      |
| ----------------------------------------------------- | --------------- |
| `GET /orgs/{orgId}/wallet/payments/{id}/refund-quote` | `billing:read`  |
| `POST /orgs/{orgId}/wallet/refunds`                   | `billing:write` |
| `GET /orgs/{orgId}/wallet/refunds`                    | `billing:read`  |
| `GET /orgs/{orgId}/wallet/credit-notes`               | `billing:read`  |

Operator (platform organization only):

| Endpoint                                                  | Permission      | Purpose                                                                               |
| --------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------- |
| `GET /orgs/{platform}/billing/refunds?status=`            | `billing:read`  | All refunds                                                                           |
| `GET /orgs/{platform}/billing/payments/{id}/refund-quote` | `billing:read`  | Quote for any customer's payment                                                      |
| `POST /orgs/{platform}/billing/refunds`                   | `billing:write` | Refund a payment now (`paymentId`, optional `amountUsd`, `reason`, `payoutReference`) |
| `POST /orgs/{platform}/billing/refunds/{id}/approve`      | `billing:write` | Carry out a request, or try the provider again (`payoutReference` for manual)         |
| `POST /orgs/{platform}/billing/refunds/{id}/reject`       | `billing:write` | Reject a pending request with a `reason`                                              |
| `GET /orgs/{platform}/billing/credit-notes`               | `billing:read`  | All credit notes                                                                      |

A request without `amountUsd` refunds everything that can be refunded for the payment.

## Changing plan in the middle of a period

`POST /orgs/{orgId}/wallet/subscription` with another plan, while a paid period is running, no longer starts a new period at the full price. The period keeps its dates and the difference is prorated (`prorate` in `packages/db/src/subscriptions.ts`):

- **Credit for the old plan**: `old price × time left / period length`, rounded down, but never more than the share of the old allowance that is still unused (`old price × unused allowance / allowance`). A customer who used the whole allowance on the first day gets nothing back for the remaining days.
- **Charge for the new plan**: `new price × time left / period length`, rounded up.
- **Allowance**: the new plan's allowance for the time left, `new allowance × time left / period length`, rounded down.
- **Net** = charge − credit. A positive net (upgrade) is paid from the plain balance and refused with `insufficient_credit` when it does not cover it; a negative net (downgrade) is credited to the wallet. It is one ledger transaction of kind `plan` between the wallet and `revenue`.

Example: a 30-day period, 15 days left. Basic costs 30, Pro costs 90. Upgrading gives 15 back and charges 45, a net of 30; Pro's allowance of 120 becomes 60 for the rest of the period.

`GET /orgs/{orgId}/wallet/subscription/change-quote?planId=…` returns `creditUsd`, `chargeUsd`, `netUsd` and `allowanceUsd` without changing anything. The answer to the change itself carries the same figures in `proration`. The arithmetic is exact (integers of 10⁻⁸ dollars and milliseconds).

## Where to see it

- Dashboard → Billing → **Refunds**: requests to approve or reject, refunding a payment directly with a quote, the refund windows, and the credit notes.
- Portal → Billing: "Ask for a refund" on each completed payment with the refundable amount, the state of earlier requests with their credit note number, and under each other plan what switching to it costs or gives back now.

## Tests

| Acceptance criterion                                  | Test                                                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A refund larger than the unspent credit is impossible | `apps/control-api/src/billing/refunds.integration.test.ts` (unspent limit, concurrent refunds, grants, packages, provider refusal)            |
| A plan change mid-period computes the right amount    | `packages/db/src/subscriptions.test.ts` (the arithmetic) and the "changing plan in the middle of a period" block of the same integration test |
