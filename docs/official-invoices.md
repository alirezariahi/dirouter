# Legal details and official top-up invoices (card 36.7)

> Code: `apps/control-api/src/billing/national-id.ts` (check digits), `invoices.controller.ts` (`BillingProfileBody`, routes), `topup-invoices.service.ts`, `pdf/topup-invoice-pdf.ts`. Portal: **Invoices** (`apps/portal/src/pages/invoices.tsx`, `official-invoices.tsx`).

A company that tops up its wallet needs an invoice it can hand to its accountant: issued in its legal name, with its national ID and economic code. The customer enters those details once in the portal and can then ask for an official invoice of any successful top-up.

## Legal details

Portal → **Invoices → Details on your invoices**, or `GET` / `PUT /api/v1/orgs/:orgId/billing-profile` (`billing:read` / `billing:write`).

| Field                | Rule                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `partyType`          | `legal` (company) or `natural` (person); the portal picks it from the length of the ID          |
| `legalName`          | 2 to 200 characters                                                                             |
| `nationalId`         | a company's 11-digit national ID or a person's 10-digit national code, **check digit verified** |
| `economicCode`       | 10 to 14 digits                                                                                 |
| `registrationNumber` | up to 50 characters                                                                             |
| `address`            | up to 500 characters                                                                            |
| `postalCode`         | exactly 10 digits                                                                               |
| `phone`              | up to 30 characters                                                                             |

Persian and Arabic digits are accepted everywhere and stored as ASCII digits.

### The check digit

An identifier with a wrong check digit is refused with **422** and a message on `nationalId`; the portal shows the same error while the form is still open and does not send it.

- **National code** (کد ملی, 10 digits): the first nine digits are weighted 10 down to 2 and summed; with `r` the sum modulo 11, the tenth digit must be `r` when `r < 2` and `11 − r` otherwise. Ten equal digits are refused although they satisfy the arithmetic.
- **National ID of a company** (شناسهٔ ملی, 11 digits): add (tenth digit + 2) to each of the first ten digits, weight them 29, 27, 23, 19, 17, 29, 27, 23, 19, 17 and sum; the sum modulo 11 (10 counts as 0) must be the eleventh digit.

The check proves the identifier is well formed, not that it belongs to the customer; that is not looked up anywhere. The economic code has no public check digit and is checked for length only.

Profiles saved before this card are not re-validated; an identifier that fails the check blocks an official invoice until it is corrected.

## Official invoice of a top-up

Portal → **Invoices → Official invoices of top-ups** lists the successful payments. **Request official invoice** issues one; afterwards the row shows its number and **Download PDF**.

| Call                                                            | Purpose                                     |
| --------------------------------------------------------------- | ------------------------------------------- |
| `POST /orgs/:orgId/wallet/payments/:paymentId/official-invoice` | Issue it (or return the one already issued) |
| `GET /orgs/:orgId/official-invoices`                            | The organization's official invoices        |
| `GET /orgs/:orgId/official-invoices/:id/pdf`                    | The PDF                                     |
| `GET /orgs/:platform/billing/official-invoices` and `…/:id/pdf` | Operator: every organization's              |

Rules:

- Only a **successful** payment of the same organization can be invoiced; anything else is 422 (or 404 for someone else's payment).
- The legal details must be complete: name, a valid national ID or code, address and postal code, and for a company the economic code. Otherwise the answer is **422** and names the missing fields (`meta.missing`).
- One invoice per payment. Asking again returns the same invoice, so a double click or a retry never uses a second number.
- Numbers are `TOP-<year>-<6 digits>`, per calendar year of the payment, without gaps (issued under a database advisory lock), and separate from the monthly `INV-` series.
- The invoice **keeps the details it was issued with**: the buyer's and the seller's legal details (the platform organization's billing profile) are copied onto it. Changing the profile later affects only invoices issued afterwards.
- Every issue is in the audit log as `billing.topup_invoice_issued`.

### Refunds

An official invoice states what the customer kept, so [refunds](concepts/refunds.md) of the payment count:

| When the invoice is asked for                               | Answer                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| The payment was refunded in full                            | **422**, no invoice and no number used                                                             |
| Part of it was refunded                                     | Issued for the **net amount** (paid less refunded), in USD, in the payment's currency and in rials |
| A refund of it is still undecided (`pending`, `processing`) | **409**; ask again once the refund has succeeded, failed or been rejected                          |
| A refund failed or was rejected                             | Ignored: nothing was returned                                                                      |

A partly refunded invoice says so: its total row reads "after deducting the refund", and a sentence under it gives the amount paid, the amount refunded before the invoice was issued and the net amount the invoice is for. In the API, `amountUsd` and `amountMinor` are the net amounts, and `paidUsd` / `paidMinor` and `refundedUsd` / `refundedMinor` show what was paid and deducted (`refundedUsd` is `0.00000000` when nothing was).

An invoice that was issued **before** a refund is never changed: the refund's [credit note](concepts/refunds.md) is the document that corrects it. Every view of an official invoice (`GET /orgs/:orgId/official-invoices`, the operator's list and the answer to the request) lists the credit notes of its payment under `creditNotes`: `id`, `number` (`CN-…`), `refundId`, `amountUsd`, `currency`, `amountMinor`, `issuedAt`, and `deducted`. `deducted: true` marks a refund already taken off this invoice's amount; `false` marks a credit note that corrects it. The notes themselves are at `GET /orgs/:orgId/wallet/credit-notes`.

### What it shows

- Seller and buyer: legal name, national ID, economic code, registration number, postal code, phone, address.
- One item, the prepaid credit, with the amount paid (less refunds made before the invoice, see above) split into net and VAT at the VAT rate in force when the invoice is issued (`tax.vatPercent` in the billing settings). The amount paid includes VAT, as everywhere in DiRouter billing.
- The amount in USD and in rials, the total in tomans, and for a rial payment the exchange rate **recorded on the payment** ([exchange rates](exchange-rates.md)). A dollar payment is shown in rials at the rate in force on the day of issue, and says so; without any rial rate it is shown in dollars only.
- The gateway, its tracking number and the payment ID.

### What it does not do

The official invoice is a document. It posts nothing to the ledger: the credit was booked when the payment settled, and VAT is booked by the monthly invoice as the credit is used (card 26.1). So it never changes a balance, and the ledger stays zero-sum.

It is not submitted to the tax authority's system (سامانهٔ مؤدیان) and carries no tax serial from it. Whether the PDF satisfies your tax obligations is a question for your accountant; the operator remains responsible for filing.

## Tests

`apps/control-api/src/billing/national-id.unit.test.ts`, `topup-invoices.integration.test.ts`, `pdf/topup-invoice-pdf.unit.test.ts`, `apps/portal/src/sprint6.test.tsx`.
