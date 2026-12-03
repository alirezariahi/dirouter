# Customer BYOK: bring your own provider key

Code: `apps/gateway/src/byok.ts`, `proxy.ts`, `metered.ts`, `request-cost.ts` · `apps/control-api/src/byok/` · portal `/app/byok` · dashboard `/billing/pricing` · card 35.8

A customer organization can register its own key for a provider the platform offers. Its requests for that provider's models then run on its own key: the customer pays the provider itself for the usage, and the platform charges only a fee.

## For the operator

BYOK is **off by default**. On the dashboard's `/billing/pricing` page, the section **Customer keys (BYOK)** switches it on and sets the fee (`PUT /orgs/:orgId/billing/byok` with `{ "enabled": true, "feePercent": "5" }`, platform organization, `billing:write`).

- `feePercent` (0 to 100, up to 4 decimals, default 5) is the share of the **normal sale price** of a request that is charged when a customer key served it. The normal sale price is what the same usage would have cost that customer otherwise: model price, context tiers or price expression, and the customer group's multiplier ([sale pricing](sale-pricing.md)).
- Customers can bring a key for every enabled platform provider that serves at least one public (marketplace) model. Nothing about the platform's own credentials is shown to them.
- Switching BYOK off takes every customer key out of the gateway with the next config snapshot; the stored keys stay and come back when it is switched on again.
- The settings are one row of `byok_settings`, apart from the other billing settings.

## For the customer

In the portal, **Your own keys** (`/app/byok`) lists the providers on offer and the organization's keys. The same is available over the API with `providers:read` / `providers:write` (owner and admin roles):

| Request                             | Purpose                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| `GET /orgs/:orgId/byok`             | whether BYOK is on, the fee, the providers on offer, the organization's keys |
| `POST /orgs/:orgId/byok/keys`       | register: `{ providerId, secret, name?, baseUrl?, fallback? }`               |
| `PATCH /orgs/:orgId/byok/keys/:id`  | change `secret`, `baseUrl`, `fallback`, `enabled`, `name`                    |
| `DELETE /orgs/:orgId/byok/keys/:id` | delete the key                                                               |

- One key per provider and organization.
- **The secret** is encrypted with `MASTER_KEY` (AES-256-GCM, the key's id as associated data), exactly like a provider credential, and is never returned: the API and the portal show `••••` and the last four characters. It is not written to the audit log. `MASTER_KEY` rotation re-encrypts customer keys together with credentials (`customerKeys` in the rotation result).
- **`baseUrl`** is optional: the customer's own endpoint for that provider type (for example its own Azure OpenAI resource). Without it the platform provider's address is used.
- **`fallback`** is off unless the customer switches it on for the key (below).
- `enabled: false` pauses a key without deleting it.

### SSRF protection of `baseUrl`

A customer's endpoint is an address the gateway will call, so it is checked twice:

1. **When saved** (control-api): it must be an `http(s)` URL without user name, password or fragment. Outside development and test stacks it must be `https` and every address its host resolves to must be public: loopback, private ranges, link-local addresses (cloud metadata) and unresolvable names are refused with `422`.
2. **When called** (gateway): a BYOK target with its own `baseUrl` belongs to the customer organization for the gateway's SSRF guard (card 22.3), which resolves the name again at connect time and refuses non-public addresses, so a name that changes after it was saved (DNS rebinding) does not get through.
   - **Redirects are not followed.** Only the first address is checked, so a `3xx` from a customer's endpoint is returned as that endpoint's (failed) answer instead of being followed to wherever it points. This holds for every guarded endpoint: BYOK endpoints and the providers of customer organizations.
   - **No platform proxy.** A BYOK target with its own `baseUrl` is called directly, never through an outbound proxy of the platform: not the provider's, not a credential's and not the global one (`settings.proxy`). A proxy resolves the name itself, out of the guard's sight and from inside the platform's network.
   - A provider of a customer organization that does leave through a proxy (its own, or the global one) has its target resolved and checked by the gateway before the proxy gets it; a name the gateway cannot resolve is refused.

As for customer providers in general, both checks are **enforced unless `NODE_ENV` is exactly `development` or `test`**. An unset `NODE_ENV`, or any other value, enforces them: a deployment that forgot the variable is protected, and only a stack that says it is a development or test stack (the dev Compose override sets `NODE_ENV=development`, the test suites run with `test`) may point customer endpoints at its local mocks on private addresses. No new environment variable is involved.

## Routing

For a request of an organization that has keys, every target of the resolved route whose provider has a customer key gets a twin: the same upstream model called with the customer's key. The twins run first, in route order (in a combo this means a target on a provider the customer has a key for goes before targets served by the platform).

- **Served by the customer key.** The answer has the header `x-dirouter-byok: true`.
- **The customer key fails, fallback off (the default).** The failure is the answer to the request. No platform credential is called for it.
- **The customer key fails, fallback on.** The request runs on the platform's route as if there were no customer key, at the normal price. With several customer keys on one route, all of them must allow fallback. The platform takes over after rate limits, overload, server errors, timeouts, connection failures, authentication failures and "not found"; a request the provider refused for its content (bad request, content filter, context length), a stream that already started, a client that went away and a passed deadline are not sent again.

Customer-key attempts are kept apart from platform traffic: they do not feed the platform's circuit breakers or credential cooldowns, do not take the provider's concurrency slots and add nothing to the routing statistics (latency, volume, throughput, last success) that latency-based and automatic routing read for every organization, so one customer's broken key cannot take a provider away from everybody else. The cost is that a broken key is tried again on every request until the customer fixes or pauses it.

The separation holds in the other direction too. A customer key is another account at the provider, so the state of the platform's own account says nothing about it: the twins are built from the route's targets before the platform's circuit breakers, credential cooldowns, disabled credentials, provider and credential budgets and quota windows (card 32.6) are applied. When the platform's account at a provider is failing or out of budget, the customer's key for that provider still serves the request for the fee. What still applies to a twin is everything that is about the request or the organization itself: the key's allow-list, disabled models and providers, context windows, the data policy, provider preferences, the automatic routing policy and the organization's own budgets and rate limits on a model or provider.

- **Sticky sessions.** A session pin is per virtual key, so it never crosses organizations. A session a customer key served is pinned to the model only, never to the customer key's id.
- **Fallback off.** No platform candidate is left in the route at all. If the customer's keys cannot serve the request (they fail, or the organization's own budgets leave none of them), the error is the answer.
- **Fallback on.** The platform's candidates follow the customer's keys as long as the platform has a healthy one within budget; when it has none, the customer key's error is the answer.

### Isolation

A twin is built only from keys whose organization is the organization of the virtual key that authenticated the request. The snapshot carries each key with its organization, the gateway indexes them per organization, and there is no lookup of a customer key by provider alone. The control plane publishes a key only for a provider of the platform organization, so a key cannot attach to another customer's provider either. In control-api every key query is filtered by the organization of the route, which the caller must be a member of; another organization's key id answers `404`.

A twin carries nothing of the platform's own credentials either: it gets the customer's key as its only credential, no credential headers, and the platform provider's `options` without any credential-like entry (a session token such as Bedrock's `options.sessionToken`, extra `headers`, API keys, access keys, secrets, passwords, cookies, private keys, `auth…` values other than `authMode`). Options that only say how the provider is reached (region, API version, preset, `authMode`) stay.

### Which paths

| Path                                                                                      | Customer keys                                                                      |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Chat completions, Responses, Messages, Gemini format (JSON and stream)                    | yes                                                                                |
| Embeddings, images, speech, transcription, rerank, moderations, native legacy completions | yes                                                                                |
| Batches, files, videos, Realtime, native pass-through, web search                         | no: these run on the platform's credentials at the normal price                    |
| Answers from DiRouter's response cache                                                    | only when the platform may serve the request (below); priced as any cache hit      |
| Hedged requests                                                                           | the customer keys run first without hedging; hedging applies to the platform route |

## Billing

- A request served by a customer key has `costUsd` 0 (the platform bought nothing) and `chargeUsd` = `feePercent` of the normal sale price, rounded half up at 8 decimals. The usage event carries `byok: { keyId, feePercent }` and the request log row `byok_key_id`.
- **Prepaid wallets.** Only the fee is debited. Before the request the gateway reserves the worst case: the fee on the worst-case price when no fallback is possible, the full worst-case price when fallback is on (the platform price may still apply).
- **Response cache.** A cached answer is sold at the platform's price times `sale.cacheMultiplier`, never at the fee. So the exact and semantic caches answer a BYOK request only when the platform may still serve it (a key with fallback on and a platform candidate left): then the reservation already covers the full price. With fallback off, or no platform candidate, the reservation is the fee only and the cache is not consulted: the customer's own key serves the request, for the fee. Either way the cost returned to the client and the usage event are the same charge.
- A request that fell back to the platform is an ordinary request: full cost, full charge, no `byok` mark. Its attempts in the request log show the customer key first.
- The optional cost in the answer and the lookup endpoint ([request cost](../gateway/request-cost.md)) return the fee for such requests.
- Budgets in dollars count cost, so customer-key requests add nothing to them, on chat and on the metered paths (embeddings, media) alike: the fee is revenue, not spend. Rate limits and token budgets apply as usual.
- **Usage.** `GET /orgs/:orgId/usage` (the portal's usage page) has a `byok` block (`requests`, `inputTokens`, `outputTokens`, `feeUsd`) for the range, and recent requests served by an own key are marked `byok: true`. The fee is part of the totals; the block shows that part on its own.
- In the profit report these requests appear with cost 0 and the fee as revenue.

## Storage

The migration `20261202110000_customer_provider_keys` adds `customer_provider_keys` (unique per organization and provider, deleted with either), `byok_settings` and `request_log.byok_key_id`.

## Limits of this version

- A customer key is not probed when it is saved; a wrong key shows up as failed requests (or fallbacks).
- A customer key has no health state: it is not disabled automatically after authentication failures.
- A provider with no platform credential at all has no targets, so a customer key for it is never used.

## Tests

- `apps/gateway/src/byok.test.ts`: the fee only (usage event, cost in the answer, wallet hold on Valkey), no platform call with fallback off, the platform route with fallback on, isolation across organizations and paths, a private customer endpoint refused at connect, no global proxy for a customer endpoint, no cache answer for a request whose hold is the fee only, execution order, a customer key serving while the platform's breaker is open or its provider budget is used up.
- `apps/gateway/src/ssrf-hops.test.ts`: a redirect of a customer endpoint is not followed, and its target is checked before a proxy gets it.
- `apps/control-api/src/byok/byok.integration.test.ts`: operator switch and fee, encryption and masking, isolation between organizations, endpoint URL checks, the snapshot, usage.
- `apps/portal/src/app.test.tsx` and `apps/dashboard/src/pages/billing/pricing.test.tsx`: the pages.
