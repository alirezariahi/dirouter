# Data retention on DiRouter itself

What DiRouter keeps of prompts and answers, and how to switch each store off. Provider-side
retention is a separate question: see the data policy of routing policies (card 32.5).

| Store                                     | What it holds                                        | How long                      | Kept unless                                                                                       |
| ----------------------------------------- | ---------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------- |
| Request body capture (card 24.1)          | Redacted request and answer, capped in size          | The body retention of the org | The level is `none` (the default) **or** zero data retention applies                              |
| Exact response cache (card 13.1)          | The answer, keyed by key, model and prompt           | The cache TTL                 | The cache is off, the client sends `x-dirouter-cache: bypass`, **or** zero data retention applies |
| Semantic cache (card 13.2)                | Prompt text, its embedding and the answer            | The semantic cache TTL        | As for the exact cache                                                                            |
| `/v1/responses` conversation state (11.2) | Every message of the turn and the assistant's answer | 7 days in Valkey              | The request sends `store: false` **or** zero data retention applies                               |

**Zero data retention** applies when the effective data policy requires it: `requireZdr` in a
routing policy of the organization, project or key, or `provider: { "zdr": true }` in the request
(a request can only add the requirement, never lift it). It then binds DiRouter as well as the
provider: no body is captured, no cache entry is read or written, and no conversation state is
kept. The cost is that `previous_response_id` cannot continue a conversation of such a project, and
that its requests never hit the cache; tell a customer this before turning it on for them. Usage
events (tokens, cost, model, status) contain no content and are always kept for billing.

`store: false` follows OpenAI's meaning: the turn is answered but not kept, so a later
`previous_response_id` pointing at it gets `400`.
