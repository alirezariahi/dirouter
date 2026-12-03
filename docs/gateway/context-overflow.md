# Context overflow: truncation and summary

> Code: `apps/gateway/src/context-overflow.ts`, the check before route planning in `apps/gateway/src/proxy.ts`, `summarizeWithModel` in `apps/gateway/src/server.ts`, `apps/control-api/src/context-settings/`, the dashboard's Organization page (card 43.3).

When a request needs more tokens (prompt estimate plus `max_tokens`) than the largest context window of every model it may go to, it fails with `context_length_exceeded`. An organization can choose instead to make such a request fit.

| Mode                  | What happens                                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `error` (the default) | The request fails with 400 `context_length_exceeded`, exactly as before.                                                                     |
| `truncate`            | The oldest messages are removed until the request fits.                                                                                      |
| `summarize`           | The oldest messages are removed and replaced by a summary written by the organization's summary model; if that fails, they are only removed. |

## What is kept

- The system prompt and the tool definitions, always whole.
- The most recent user turn and everything after it. If even that does not fit, the request fails with the same error as in `error` mode.
- Tool pairs: messages are only removed from the front, and only at a point where no tool call is separated from its result. A `tool_use` and its `tool_result` (including parallel calls answered by several results) are removed together or not at all, so providers never see an unpaired call.
- A short user message is put first: `[DiRouter: the N oldest messages of this conversation were removed to fit the model's context window.]`, or, in `summarize` mode, the same notice followed by the summary. The model knows the history is incomplete, and the conversation still starts with a user turn.

The target is the largest window among the models that can actually serve the request, less `max_tokens` and a margin of 2% of the window (at least 256 tokens). Those are the models the route plan keeps for the names the request gives (the model, every target of a combo, and the request's `models` fallbacks), before the context filter: a model that is disabled, whose provider is disabled, whose model or provider breaker is open, that has no usable credential, or that the data policy or the request's provider preferences (`only`, `ignore`, …) exclude does not count. A larger window the request cannot reach would otherwise leave it unshortened and failing. With customer keys (BYOK) their targets count whatever the platform's own health. A model without a known `contextWindow` is never skipped for its context, so nothing is shortened then. Whether a request needs shortening is decided with the same estimate the router uses (about 4 characters per token). The cut itself is chosen by a more cautious count, 3 characters per token, because JSON, code and tool output tokenize that densely: a request cut by the router's estimate alone could still be too long for the provider, after a summary had already been paid for. The `inputTokensBefore`/`inputTokensAfter` figures are the router's estimate.

## Summary model

In `summarize` mode the removed messages are turned into a plain-text transcript (each text, tool call and tool result clipped to 2000 characters, the whole to its most recent 48000 characters) and sent to the organization's summary model through the gateway's own `/v1/chat/completions`, with the caller's key and `x-dirouter-context-overflow: error`. The summary is therefore routed, rate limited, budgeted and billed like any other request of that key, and logged as its own request; the key must be allowed to use the summary model. The call has 30 seconds and up to 1024 output tokens. A failure, a timeout, or a summary too long to fit falls back to `truncate`, with a `context summary failed; dropping the turns instead` warning.

The removed messages are the request's own data, so the summary call carries the request's restrictions and attribution:

- the request body's `provider` object (`only`, `ignore`, `zdr`, `data_collection`, `regions`, `countries`, and the rest of it); the key's own routing and data policy apply to it anyway, since it uses the same key;
- the end user (from `x-dirouter-end-user` or the body's `user`), and the `x-dirouter-tags` and `x-dirouter-cost-center` headers, so it is counted against the same end-user, tag and cost-center limits and reports.

When those restrictions leave the summary model no provider (a `zdr: true` request and a summary model on a provider that keeps data, say), the summary call fails and the turns are dropped instead (`truncate`), exactly as on any other summary failure.

## How it is marked

- Response header: `x-dirouter-context-truncated: truncate; removed=12` (or `summarize; removed=12`).
- Gateway log: `context truncated` with `requestId` and `contextOverflow` (`mode`, `removedMessages`, `inputTokensBefore`, `inputTokensAfter`).
- Request log: the same object under `route_decision.contextOverflow`.

A client that prefers the error for one request sends `x-dirouter-context-overflow: error`.

If the provider still answers that the shortened prompt is too long, the request is not shortened again or resent: that answer (`context_length_exceeded`) goes to the client after the one call, with the `x-dirouter-context-truncated` header, so the client can see the gateway already shortened it. Another candidate of the route may still be tried, as for any context-length error.

## Settings

```http
GET /api/v1/orgs/:orgId/context/settings   → { "overflow": "error", "summaryModel": null }   (config:read)
PUT /api/v1/orgs/:orgId/context/settings   { "overflow": "summarize", "summaryModel": "openai/gpt-4.1-mini" }   (config:write)
```

`summarize` needs a `summaryModel` (422 otherwise). The choice reaches the gateway on every key of the organization with the next config snapshot (`contextOverflow` on the key; absent means `error`). Changes are audited as `context.settings_updated`. In the dashboard: Organization → Context overflow.

## Verification

| Behaviour                                                                 | Test                                                                                                                                                                                             |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A tool_use and its tool_result are never separated                        | `apps/gateway/src/context-overflow.test.ts` › "a tool_use and its tool_result are never separated, whatever the cut", and through the gateway (the mock refuses unpaired calls like Anthropic)   |
| The answer has the `x-dirouter-context-truncated` header and the log mark | `apps/gateway/src/context-overflow.test.ts` › "truncates: the answer says so in a header and the log, and tool pairs stay whole"                                                                 |
| The default is still the current error                                    | `apps/gateway/src/context-overflow.test.ts` › "the default is still the current error"                                                                                                           |
| Summary through the gateway, and the fallback when it fails               | `apps/gateway/src/context-overflow.test.ts` › "summarizes the dropped turns …", "falls back to dropping the turns …"                                                                             |
| A cut request fits at 3 characters per token (JSON and code)              | `apps/gateway/src/context-overflow.test.ts` › "a truncated request fits the window even at 3 characters per token", "so does a summarized one"                                                   |
| A provider that still refuses: one call, its error and the header         | `apps/gateway/src/context-overflow.test.ts` › "a provider that still refuses the shortened prompt …"                                                                                             |
| Only models that can serve count for the window                           | `apps/gateway/src/context-overflow.test.ts` › "the window that counts is the largest of the models that can serve …", "nor a model whose breaker is open", "nor a provider the request excludes" |
| The summary call keeps the request's restrictions and attribution         | `apps/gateway/src/context-overflow.test.ts` › "the summary call keeps the request’s data restrictions …", "… ignore list", "a summarizer that meets the restrictions is used …"                  |
| Settings API and the snapshot                                             | `apps/control-api/src/context-settings/context-settings.integration.test.ts`                                                                                                                     |
| Dashboard form                                                            | `apps/dashboard/src/components/context-overflow-settings.test.tsx`                                                                                                                               |
