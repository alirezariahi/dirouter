# Toman pricing and the automatic exchange rate (card 35.3)

> Code: `packages/db/src/fx.ts` (the rate in force), `apps/control-api/src/billing/fx` (source, refresh, display currency), `payments.service.ts` (toman top-ups), `packages/db/src/invoices.ts` and `billing/pdf/invoice-pdf.ts` (top-ups on the invoice), `apps/portal/src/lib/money.ts`. Decision: [ADR-0008](adr/0008-ledger-in-usd-display-currency.md).

Customers can see every amount in tomans or rials and pay a toman amount. The wallet itself stays in USD: a rate turns USD into what is shown and into what a rial gateway charges, and the rate used for each top-up is recorded with it.

## The rate in force

`fx` in the billing settings (**Billing → Gateways and rates → Rial exchange rate**) chooses it:

| `fx.source`        | Rate in force                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `manual` (default) | `exchangeRates.IRR`, exactly as the operator typed it                                             |
| `auto`             | the newest rate read from the rate source × (1 + `fx.marginPercent` / 100), rounded to 8 decimals |

- **Manual override**: switch the source to `manual`. The typed IRR rate applies from the next request; switch back to `auto` to follow the source again.
- **Margin** (`fx.marginPercent`, 0 to 99.99) is added to automatic rates only: with a 2% margin and a source rate of 1,050,000 a dollar of credit costs 1,071,000 rials.
- Until the automatic source has answered for the first time, the manual rate carries on.
- The same function (`effectiveIrrRate`) serves top-ups, the portal and the worker's monthly invoices, so they can never disagree.

## The rate source

The source is behind a small interface (`FxRateSource`: a name and `irrPerUsd()`), so it can be replaced in code. The built-in source reads **any JSON endpoint**:

| Variable             | Meaning                                                                  |
| -------------------- | ------------------------------------------------------------------------ |
| `FX_RATE_URL`        | The endpoint. Empty means there is no automatic source.                  |
| `FX_RATE_JSON_PATH`  | Dot path of the number in the answer, e.g. `usd.sell` or `data.0.price`. |
| `FX_RATE_UNIT`       | `IRR` when the number is rials per USD, `IRT` when it is tomans per USD. |
| `FX_RATE_REFRESH_MS` | How often it is read (default 10 minutes).                               |

The number may be a JSON number or a string with thousands separators. One control-api replica reads the source per interval (Valkey lock) while `fx.source` is `auto`, and appends the rate to `fx_rates`. **Read the rate from the source** on the settings page reads it at once.

### When the source fails

Nothing is stored unless the source gives a usable number, so the last valid rate simply stays in force:

- unreachable, an HTTP error, not JSON, or no positive number at the path: refused;
- a rate more than three times above or below the last one: refused as implausible (the usual cause is tomans configured as rials). If the jump is real, `POST billing/fx-rate/refresh?acceptAnyChange=true` accepts it.

The failure is logged by the control-api and shown on the settings page (**Last source error**). Once the rate in force is older than `fx.staleAfterMinutes` (default 120) it is **stale**: top-ups still work at that rate, and

- the operator's settings page and `GET billing/fx-rate` carry a `warning`;
- the portal says the last valid rate is being used;
- every payment made at it is marked `rateStale` (also in its ledger transaction) and the control-api logs a warning for each.

Decide for yourself how long a stale rate is acceptable; to stop using it, switch to the manual rate.

## Display currency

Each organization has a display currency: `USD` (default), `IRT` (toman) or `IRR` (rial), chosen from the selector in the portal header (`GET` / `PUT /orgs/:orgId/wallet/currency`). The portal then shows the model market, the balance, the statement, usage and plan prices converted at the rate in force. A visitor of the public market can choose too; the choice stays in their browser (`GET /portal/fx-rate` gives the rate). The selector is hidden while no rial rate is known.

Converted amounts are for reading. The balance that is owed is the USD one, and a toman balance moves with the rate.

## Topping up in tomans

With a toman or rial display currency the portal's top-up field takes an amount in that currency and shows the dollar credit it buys. The API takes either form:

```json
{ "provider": "zibal", "amount": "535500", "currency": "IRT" }
{ "provider": "zibal", "amountUsd": "5" }
```

- `amount` is whole tomans (`IRT`) or rials (`IRR`). The customer is charged exactly that (rounded up to a whole toman at NextPay). The credit is `rials ÷ rate`, rounded **down** to the ledger's 8 decimals.
- `amountUsd` is charged as `USD × rate`, rounded **up** to the gateway's unit.
- The top-up limits are checked on the USD credit.

The payment keeps what was charged and the rate of that moment (`amountMinor`, `exchangeRate`, `rateSource`, `rateFetchedAt`, `rateStale`). When it is credited, the same figures go into the metadata of the ledger transaction. A later change of the rate never touches an earlier top-up.

## On the invoice

A monthly invoice lists the period's online top-ups (`topups` in the API, **شارژهای این دوره** in the PDF): date, gateway, the amount paid in tomans, the rate recorded when that top-up was made, and the USD amount paid. Every figure on the line describes the payment, so it matches the payment and its [official top-up invoice](official-invoices.md). A coupon's discount or a credit package's bonus, credited together with the payment but not paid, is a separate figure (`extraCreditUsd` and `extraCreditSource` = `coupon` or `package` in the API, its own line under the top-up in the PDF); the wallet received `amountUsd + extraCreditUsd`. Invoices issued before this split have no `extraCreditUsd` and list the whole credit as `amountUsd`. **Verify** compares the list with the ledger like every other figure. The invoice's own rial totals keep using the rate recorded when the invoice was issued (card 26.1), which is now the rate in force described above.

## Operator API

| Call                                                           | Purpose                                                                          |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /orgs/:platform/billing/fx-rate`                          | Rate in force, how it is made up, warning, last source error, the last ten rates |
| `POST /orgs/:platform/billing/fx-rate/refresh`                 | Read the source now                                                              |
| `PUT /orgs/:platform/billing/settings` (`fx`, `exchangeRates`) | Source, margin, stale limit, manual rate                                         |

## Trying it on the dev stack

The dev Compose file points `FX_RATE_URL` at the mock provider (`GET /fx/latest`, path `usd.sell`). `PUT http://mock-provider:8090/__fx` with `{ "rate": 1100000 }` moves the rate, `{ "down": true }` takes the source down and `{ "garbage": true }` makes it answer something that is not a rate.

## Tests

`apps/control-api/src/billing/fx/fx.integration.test.ts`, `packages/db/src/fx.test.ts`, `apps/control-api/src/billing/pdf/invoice-pdf.unit.test.ts`, `apps/portal/src/sprint6.test.tsx`, `apps/dashboard/src/pages/billing/settings.test.tsx`.
