/**
 * Sale price of a request (cards 19.4 and 35.6), next to its cost. The arithmetic lives in
 * `@dirouter/routing` (sale-price.ts) so the control plane's price preview and the gateway's
 * billing are one function; see there for the order of multipliers, tiers and expressions.
 */
export {
  chargeUnits,
  chargeUsd,
  listPriceUnits,
  type ChargeOptions,
  type PricedModel,
} from '@dirouter/routing';
