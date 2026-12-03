# Cost of a request: in the answer and by lookup

Code: `apps/gateway/src/request-cost.ts`, `proxy.ts`, `metered.ts`, `server.ts` · `apps/control-api/src/stats/request-lookup.controller.ts` · card 36.5

A client can learn what a call cost without opening the dashboard: the gateway can put the cost in the answer, every answer carries a request id, and one endpoint returns cost, provider and tokens of a request by that id.

The cost is always **what the caller is charged**: the sale price with the customer group's multiplier (`chargeUsd` of the usage event, see [sale pricing](../concepts/sale-pricing.md)). For an organization that uses its own providers this equals the provider cost; for a customer of the platform it is the price it pays, and the platform's purchase cost is never shown.

## Cost in the answer (optional)

Ask for it per request, either way:

- the header `x-dirouter-cost: true` (works on every path below), or
- `"usage": { "include": true }` in the body of a chat completions or Responses request (the OpenRouter convention). The gateway takes this field out before the request goes to the provider.

Without the opt-in, answers are unchanged.

```sh
curl -sS https://gateway.example.com/v1/chat/completions \
  -H "authorization: Bearer $DIROUTER_KEY" -H 'content-type: application/json' \
  -H 'x-dirouter-cost: true' \
  -d '{"model":"gpt-4.1","messages":[{"role":"user","content":"hi"}]}'
```

```json
{
  "id": "chatcmpl-…",
  "usage": {
    "prompt_tokens": 9,
    "completion_tokens": 12,
    "total_tokens": 21,
    "cost": 0.000234,
    "cost_usd": "0.00023400"
  }
}
```

`cost_usd` is the exact amount as a decimal string with 8 decimals; `cost` is the same amount as a number, for clients written against OpenRouter. Use `cost_usd` when the amount is compared or added up.

| Path                                                                                      | Where the cost is                                                                                             |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `/v1/chat/completions`, `/v1/responses`, `/v1/messages` (JSON)                            | `usage.cost` and `usage.cost_usd`                                                                             |
| `/v1/chat/completions` stream                                                             | the last chunk before `[DONE]`: `choices: []` with `usage` (sent even without `stream_options.include_usage`) |
| `/v1/messages` stream                                                                     | `usage` of the final `message_delta`                                                                          |
| `/v1/responses` stream                                                                    | `response.usage` of `response.completed`                                                                      |
| Embeddings, images, speech, transcription, rerank, moderations, native legacy completions | the response header `x-dirouter-cost` (the body is the provider's own shape)                                  |
| Answers from DiRouter's cache                                                             | as above; the amount is the cache share of the price (0 by default)                                           |
| Gemini format (`/v1beta/…`), batches, videos, Realtime, pass-through                      | not in the answer: use the lookup below                                                                       |

A failed request has no cost in its error body; its lookup shows `cost_usd` `0.00000000`.

### Why the figure matches the ledger

The gateway prices a request once per use with one function, `billRequest`: for the answer and for the usage event, from the same usage, model, service tier and multiplier. The worker stores the event's `chargeUsd` unchanged as `request_log.charge_usd` and debits exactly that from a prepaid wallet. When the provider sends no usage, the tokens are estimated once and the same estimate is in the answer, the cost and the event.

## Request id header

Every response of the gateway has two id headers, on errors and streams too:

- **`x-dirouter-request-id`** is the request's id: always created by the gateway (`req_…`), never chosen by the client. It is the id in the request log, in traces and in the wallet ledger, and the key that makes a request billed exactly once.
- **`x-request-id`** is for correlation. A client may send its own `x-request-id` (letters, digits, `.`, `_`, `-`, up to 128 characters) and gets it back; without one, the header carries the gateway's id. The value the client sent is kept with the request (`clientRequestId` on the usage event, `client_request_id` in the request log) and the lookup below accepts it.

A client's id is not a key. Sending the same `x-request-id` twice makes two requests, each with its own id, each billed. (Before, the client's value was the request id itself, and a repeated value made the worker drop the later requests as duplicates of the first: answered, but not charged.) The lookup by a client's id returns the latest request sent with it, and only within the caller's own organization and project.

## Lookup: `GET /v1/requests/:id`

Authenticated with the virtual key, like every `/v1` call. `GET /v1/generation?id=<id>` is the same lookup under the address OpenRouter clients use.

```sh
curl -sS https://gateway.example.com/v1/requests/req_01JABC… -H "authorization: Bearer $DIROUTER_KEY"
```

```json
{
  "id": "req_01JABC…",
  "object": "request",
  "created_at": "2026-12-02T10:15:30.123Z",
  "status": "success",
  "http_status": 200,
  "error_code": null,
  "api": "openai.chat",
  "model": "gpt-4.1",
  "resolved_model": "openai/gpt-4.1",
  "provider": "openai",
  "stream": false,
  "usage": {
    "input_tokens": 9,
    "output_tokens": 12,
    "total_tokens": 21,
    "cache_read_tokens": 0,
    "cache_write_tokens": 0,
    "reasoning_tokens": 0,
    "estimated": false
  },
  "cost_usd": "0.00023400",
  "cost": 0.000234,
  "cache_hit": false,
  "latency_ms": 412,
  "ttft_ms": null,
  "source": "gateway"
}
```

- **Scope.** A key reads the requests of its own organization and project. Any other id answers `404`, whether it exists or not.
- **Freshness.** Usage is recorded just after the answer ends. The replica that served a request answers from memory for its last 5,000 requests of the past 10 minutes (`source: "gateway"`); everything else comes from the request log through control-api (`source: "log"`), where a row appears once the worker has written it, normally well under a second later. A `404` right after a request served by another replica means "not written yet": retry shortly.
- **Without control-api** (a gateway run from a snapshot file only), the lookup covers the replica's recent requests only.
- `provider` and `resolved_model` are slugs, `null` when the request never reached a provider or the model has since been deleted.
- Errors use the OpenAI error shape: `401` bad key, `400` missing id, `404` unknown request, `503` request log unreachable.

### Control plane

`GET /api/v1/orgs/:orgId/requests/:id` returns the same object for a signed-in member or a management token with `usage:read`, over the whole organization. The gateway itself calls `GET /internal/requests/:id?organizationId=…&projectId=…` with the internal token.

## Tests

- `apps/gateway/src/request-cost.test.ts`: the cost in JSON answers and in the last chunk of streams equals `chargeUsd` of the same request's usage event, for chat completions, Messages and Responses; the embeddings header; the request id header; the lookup and its scoping.
- `apps/worker/src/wallets.integration.test.ts`, "the charge of a usage event is its request log row and its wallet debit, digit for digit".
- `apps/control-api/src/stats/request-lookup.integration.test.ts`: the lookup returns `charge_usd` of the row, scoped to organization and project.
