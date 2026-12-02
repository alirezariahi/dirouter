# Sale pricing: per request, tiered and by expression

Code: `packages/routing/src/sale-price.ts`, `price-expr.ts`, `rules-expr.ts` · `apps/control-api/src/models/models.service.ts`, `billing/pricing.service.ts`, `snapshot/snapshot.service.ts` · dashboard `/billing/pricing` · cards 19.4 and 35.6

What a customer pays for a request (the _charge_) is computed next to what the platform pays the provider (the _cost_, see [cost calculation](cost.md)). Both are written to the same usage event, so the request log, the wallet ledger and the profit report always describe the same request with the same two figures.

## The order of pricing

One function, `chargeUnits`, prices every billed path of the gateway and the dashboard's price preview:

1. **Standard price.** `cost × sale.multiplier`, or `sale.perRequestUsd` when the model has a fixed price per request (the tokens are then ignored).
2. **Context tier.** `sale.contextTiers` is a list of `{ aboveInputTokens, multiplier?, perRequestUsd? }`. When the request's input tokens are _more than_ a threshold, the highest such tier replaces the model's own multiplier or fixed price: its `perRequestUsd` when it has one, otherwise `cost × its multiplier`. A request at exactly the threshold is still priced at the level below.
3. **Price expression.** When `sale.expression` is set, its result (in dollars) replaces the price of steps 1 and 2. The expression can read that price as `price.usd`.
4. **Customer group.** The result is multiplied by the customer group's multiplier, which already contains the customer's monthly volume tier (below).
5. **Cache.** An answer served from DiRouter's own response cache is sold at `sale.cacheMultiplier` times the price (0, the default, makes it free).

Money is fixed-point (1 USD = 10^8 units, rounded half up) in every step except inside an expression, which works in floating point; its result is rounded to 8 decimals once.

Provider-side context tiers (`pricing.tiers`, card 27.5) change the _cost_; sale context tiers change the _charge_. They are independent and may use different thresholds.

### Which paths are priced this way

| Path                                                     | Tiers and expressions                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Chat completions, Responses, Messages, Gemini, legacy    | yes, on the real usage of the request (and on the worst case for wallet reservations) |
| Embeddings, images, speech, transcription, rerank        | yes; `media.*` carries images, characters, seconds and search units                   |
| Batches                                                  | yes, per line; the provider's batch discount is applied to the result                 |
| Videos                                                   | yes, per finished task                                                                |
| Realtime                                                 | yes, per response of the session; `cost.usd` includes the audio tokens                |
| Native pass-through                                      | yes, when the request maps to a priced model                                          |
| Web search and fetch (`/v1/web/*`)                       | no: they have no model and are sold at the search price × the group multiplier only   |
| Shadow copies                                            | no: never charged                                                                     |
| Route planning (`sort: price`, `max_price`, explanation) | the estimate is priced with the same function when a model has tiers or an expression |

## Price expressions

The language is the rule language of [routing policies](routing-policies.md) (card 32.2), with other variables and a numeric result. There are no loops or user functions, so evaluation time is bounded by the expression's length.

| Variable                                                                                | Meaning                                                    |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `usage.input_tokens`, `usage.output_tokens`, `usage.total_tokens`                       | tokens of the request (input includes cached tokens)       |
| `usage.cache_read_tokens`, `usage.cache_write_tokens`, `usage.reasoning_tokens`         | the cached and reasoning parts                             |
| `cost.usd`                                                                              | what the provider is paid for the request                  |
| `price.usd`                                                                             | the standard price (multiplier, fixed price, context tier) |
| `media.images`, `media.characters`, `media.seconds`, `media.requests`, `media.searches` | units of a media request, 0 otherwise                      |

Operators are `+ - * / %`, comparisons, `&& || !`, the conditional `a ? b : c` and parentheses; functions are `min(a, b, …)`, `max(a, b, …)`, `int(x)` and `double(x)`. Examples:

```text
max(cost.usd * 1.3, 0.0005)
usage.input_tokens > 200000 ? price.usd * 1.5 : price.usd
cost.usd + usage.output_tokens * 0.000002 + media.images * 0.01
usage.total_tokens > 0 ? cost.usd * 1.2 : 0
```

### Validation

An expression is checked when the model is saved (`POST`/`PATCH /orgs/:orgId/models`) and when it is previewed. It is refused with `422 validation_failed` and a message that names the problem when:

- it does not compile, reads a variable that does not exist, or is not a number;
- it could give a **negative price** or **no value** (a division by zero). This is tested by evaluating it over a grid of sample requests: every variable it reads is set to zero, to small values and to very large ones, in every combination (a fixed pseudo-random sample of 5,000 when there are too many). The message shows the sample that failed, for example `the price would be negative (-0.01) for cost.usd=0`.

The grid treats variables as independent, so `price.usd - cost.usd` is refused even where the multiplier makes it positive in practice; write `max(0, price.usd - cost.usd)`. Two context tiers with the same threshold and a tier with neither a multiplier nor a fixed price are refused the same way.

A sampled check cannot prove that an arbitrary expression is never negative. As a second line of defence the gateway never charges a negative amount: when an expression gives no finite, non-negative number for a request, that request is charged the standard price of steps 1 and 2.

## Monthly volume tiers

A customer group may carry `volumeTiers`: a list of `{ aboveMonthlyUsd, multiplier }`. For every member of the group, control-api sums what the organization was charged since the start of the current UTC month (from the `usage_daily` rollup) and, when the sum exceeds a threshold, multiplies the group multiplier by the highest such tier's multiplier. The product is the key's `priceMultiplier` in the config snapshot, so the gateway hot path does not change.

- A customer moves to a tier with the next snapshot after its usage has been rolled up. The snapshot is rebuilt on every configuration change and at least every 30 seconds, so the delay is the worker's rollup time plus up to 30 seconds. Requests already running keep the multiplier they started with.
- Tiers reset at the start of each UTC month.
- Only members of a group have volume tiers. To give them to customers at list price, put those customers in a group with multiplier `1`.

## API

| Request                                                                     | Purpose                                                                                                                  |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `PATCH /orgs/:orgId/models/:id` with `sale.contextTiers`, `sale.expression` | save tiers and the expression; `null` (or `[]`) clears a part; other `sale` fields are left as they are                  |
| `POST /orgs/:orgId/models/:id/sale-preview`                                 | price a sample: `{ usage: { inputTokens, outputTokens, … }, sale?: draft, groupMultiplier?, cacheHit? }`                 |
| `POST`/`PATCH /orgs/:orgId/billing/groups` with `volumeTiers`               | save a group's monthly volume tiers                                                                                      |
| `GET /orgs/:orgId/billing/reports/profit`                                   | each model row has `belowCost`, and `belowCostModels` lists the models whose sales did not cover their cost in the range |

The preview answers `{ costUsd, listUsd, chargeUsd, profitUsd, marginPercent, contextTier, expressionApplied, belowCost }`. It runs `chargeUnits` on the draft, so it is the amount the gateway would write for that usage.

Storage: `models.sale_rules` (JSON: `contextTiers`, `expression`) and `customer_groups.volume_tiers`, added by the migration `20261202100000_sale_tiers_expressions`.

## Dashboard

On `/billing/pricing` every model row has a **Tiered price and price expression** panel: the tiers, the expression, and a preview that prices a sample of input and output tokens with the draft before it is saved, showing cost, price, profit and which rule set the price. A price below the purchase cost is marked. Each customer group has a **Monthly volume tiers** field written as `1000=0.95, 10000=0.9`.

The profit report marks models sold below cost. Cost and revenue of a row are sums over the same requests, each priced on both sides by the gateway at the time it was served; changing a price later does not rewrite earlier rows.

## Tests

- `packages/routing/src/sale-price.test.ts`: tiers, expressions, validation, volume tiers.
- `apps/gateway/src/sale-pricing.test.ts`: the charge in the usage event of real requests above and below a threshold, on chat, a stream and embeddings.
- `apps/control-api/src/billing/sale-pricing.integration.test.ts`: refusal at save time, the snapshot, the preview, volume tiers and the profit flag.
- `apps/dashboard/src/pages/billing/pricing.test.tsx`: the panel and the group field.
