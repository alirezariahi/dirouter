# ADR-0008: The ledger stays in USD; toman and rial are display and payment currencies

- **Status:** Accepted
- **Date:** 2026-12-02
- **Deciders:** DiRouter team

## Context

Iranian customers want to see prices, usage and their balance in tomans and to pay a toman amount (card 35.3). Until now everything a customer sees is in USD and only the gateway charge is converted to rials, at a rate the operator types by hand. The rial loses value against the dollar continuously, and the operator buys model usage from providers in dollars.

The wallet is a double-entry ledger (card 19.1): every posting sums to zero, balances are `Decimal(18,8)` USD, usage is charged per request in USD from USD price lists, and invoices, the profit report and the Valkey wallet mirror the gateway reserves against all read that one unit. A decision is needed on what unit the ledger keeps once customers think in tomans.

### Decision Drivers

- The ledger must stay zero-sum and exactly reproducible: an invoice is recomputed from it and compared to the last unit.
- Cost and price are in USD. Margin must not depend on when a customer happened to top up.
- A customer must be able to check what they paid: the toman amount and the rate used.
- The gateway's hot path (reserve, settle) must not gain a currency conversion.
- The rate source can fail; billing must not stop when it does.

### Considered Options

1. **Ledger in USD; convert only at the edges.** A top-up converts the toman amount to USD credit at the rate of that moment and records the rate; display converts USD figures with the rate in force.
2. **Ledger in rials.** Balances and postings in rials; every usage charge converted from USD at the rate of the request.
3. **One wallet per currency.** A rial wallet beside the USD wallet, each with its own ledger entries, and a rule for which pays a request.

## Decision

Option 1.

- The ledger unit is USD with 8 decimals, for every organization, as before. No ledger table, constraint or posting changes.
- A top-up is the only place money changes currency. The payment row freezes the amount charged (`currency`, `amountMinor`), the rate used (`exchangeRate`, units of the currency per USD, margin included), where the rate came from and when (`rateSource`, `rateFetchedAt`), and whether the source had already stopped answering (`rateStale`). The same figures are copied into the metadata of the ledger transaction, so a statement or an invoice never has to look the rate up again.
- A customer who types a toman or rial amount is charged exactly that amount; the USD credit is `rials ÷ rate` rounded **down** to 8 decimals. A customer who types a USD amount is charged `USD × rate` rounded **up** to the gateway's unit. Either way the credit never exceeds what was paid.
- Display currency (`organizations.display_currency`: `USD`, `IRT`, `IRR`) changes only how the portal renders USD figures, using the rate in force now. It is never stored with an amount.
- The rate in force is resolved in one function (`effectiveIrrRate` in `@dirouter/db`) used by the control-api and the worker: the operator's manual rate, or the newest rate of the automatic source plus the operator's margin. When the source fails, the last valid rate stays in force and is flagged stale.
- Invoices keep their USD figures and VAT split, show rial and toman totals at the rate recorded when the invoice was issued (card 26.1), and list each top-up of the period with the amount paid and its own recorded rate.

## Consequences

### Positive

- Nothing in the ledger, the gateway's reservation, usage charging, the profit report or invoice verification changes; they stay exact and in one unit.
- The operator's margin over provider cost is in USD and does not move with the rial.
- Every top-up is auditable: toman paid, rate, source and time are on the payment and in the ledger.
- The rate source is not on any critical path: a failure degrades to "last valid rate, with a warning".

### Negative

- A toman balance shown in the portal moves with the exchange rate although the customer did nothing; the USD balance is the one that is owed. The portal shows the rate beside converted amounts.
- A customer who tops up in tomans carries no exchange risk after the top-up (their credit is dollars), but the toman price of the same usage rises when the rial falls. That is the intended behaviour, and it must be explained to customers.
- A displayed toman amount is rounded and cannot be used for reconciliation; only the USD figure and the recorded top-up amounts can.

### Follow-up

- If rial-denominated plans or fixed toman prices are ever wanted, they need their own decision; this ADR rules out a second ledger unit, not a toman price list converted at charge time.
- Refunds to the original gateway (sprint 6) should use the rate recorded on the payment, not the rate of the refund day.
