# Advanced guardrails: services, webhooks, tool stages, baseline and judges

> Code: `packages/contracts/src/guardrail-services.ts` and `guardrail-engine.ts` (configuration and evaluation), `apps/gateway/src/guardrail-pipeline.ts` (stages, chat and MCP), `guardrail-external.ts` (service adapters), `guardrail-webhook.ts`, `guardrail-judge.ts`, `guardrail-stats.ts`, `apps/control-api/src/guardrails` (API), `apps/mock-provider/src/guardrail-services.ts` (simulators). Cards 39.1 to 39.5. Dashboard: **Guardrails**.

This page extends [Guardrails](guardrails.md) with what sprint 7 added: external guardrail services, a custom webhook, guardrails on tool calls and tool results, platform baseline policies with monitor-only mode and hit statistics, and model-based judge and topic policies.

## Order of evaluation

Within a stage, policies that run locally (regex, keyword, PII, secrets, injection patterns, size and schema checks) run first. Policies that make a call (moderation, the injection classifier, `external`, `webhook`, `judge`, `topic`) run after them, on the text the local policies left. A secret redacted by a local policy therefore never reaches a third-party service, and a request a local policy blocks costs no call. This holds for every call (`external`, `webhook`, `judge`, `topic`, moderation and the classifier) on requests, answers and streams: the latest user message a judge reads is taken after the local redaction, a streamed answer held for a whole-answer check is redacted block by block before the check, and the text still held when a stream ends is redacted before a flagging check reads it.

Every call is bounded by its policy's `timeoutMs` (50 to 30000, default 2000), whatever the service does: when the time is up the call is abandoned and its `failMode` decides. `open` (default) lets the text through; `closed` blocks it with the policy's message or a default such as `Blocked: the guardrail service is unavailable, try again shortly`. A failure (an error status, an answer that cannot be read) is handled the same way. The answer of a service or a webhook is read as a stream and may be at most 1 MiB: past that the connection is dropped and the call is a failure, so an endless or huge answer never costs more than that.

Calls are counted in `dirouter_gateway_guardrail_calls_total{type, outcome}`, where `outcome` is `pass`, `flagged`, `timeout`, `error`, `cached` or `skipped`.

## Stages

| `stage`       | Runs on                                                                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `request`     | the prompt (system, messages, and the tool results it carries) before routing                                                           |
| `response`    | the text of the answer                                                                                                                  |
| `both`        | `request` and `response`                                                                                                                |
| `tool_call`   | the arguments of tool calls: in a model's answer, before the client runs them, and MCP `tools/call` arguments before they are forwarded |
| `tool_result` | tool results only: in a chat request before they reach the model, and MCP tool results before they go back to the client                |
| `tools`       | `tool_call` and `tool_result`                                                                                                           |
| `all`         | every stage                                                                                                                             |

Every policy type applies to the tool stages (card 39.3). `json_schema` only checks answers and `max_input_tokens` only requests, so they do nothing there.

**Tool-call arguments.** Every string, every number (as its JSON text, so `{"card": 4111111111111111}` is read like a string) and every object key in the JSON arguments is checked separately. A redaction replaces the value (a redacted number becomes a string) or renames the key (a second key redacted alike gets a `_2` suffix) and serializes the arguments again, so they stay valid JSON. Policies that make a call also get the calls themselves: a webhook receives `toolCalls` (each call's `name` and whole `arguments` as JSON text), and a service or a judge reads the tool name and the whole arguments, so arguments with no text at all (`{"amount": 1e6}`, `{}`) are still judged and a fail-closed policy never passes them unchecked. Arguments that do not parse (a call cut off by `max_tokens`) are checked as one string. In a stream, a tool call (its start and argument deltas) is held until its block ends, then checked and released as one delta. A block ends the stream with a `content_filter` error and none of the arguments are sent. A non-streamed answer whose tool call is blocked gets a `400`, like a blocked answer.

**Tool results.** In chat, a `tool_result` policy checks only the tool messages (OpenAI `role: tool`, Anthropic `tool_result` blocks); the user's own message is not its business. A blocked tool result refuses the request before routing. A `request` policy still checks tool results as well, as before.

**MCP gateway.** On `tools/call` the arguments go through `tool_call` first, before the tool access policies, rate limits and any approval (which therefore see the redacted arguments, as the server will) and the result goes through `tool_result` before it is returned. The result's text items, the text of embedded resources and every string in `structuredContent` are checked. A blocked call or result comes back as a tool error result (`isError: true`) with the policy's message, so the client's model learns the call was refused instead of reading what the tool returned. The input round trips of a call are checked the same way (card 38.3): what the server asks the caller (elicitation messages and forms, sampling prompts) goes through `tool_result` before the caller sees it, and what the caller sends back (form data, sampling results, a modern client's `inputResponses`) through `tool_call` before the server gets it. A blocked request of a server is declined in the caller's place (or, when a modern client would get it as it is, the call ends with a tool error result); a blocked answer reaches the server as a declined elicitation or an error. A blocked call is never forwarded and never sent for approval: the call log records it as `denied` with the policy id, and a priced tool is not charged.

## Other entry points

The same policies, local ones first and then the calls, apply outside chat too:

- **Pass-through** (`/passthrough/...`): the string values of a JSON request body go through `request`, and a JSON answer through `response`, with every policy type, calls included. A fail-closed policy whose call fails blocks the request. Streams and binary bodies are not checked, as before.
- **Batches and legacy `/v1/completions`**: each body goes through `request`, then `tool_result` on the tool results it carries (`role: tool` messages and Responses `function_call_output` items). Calls are billed to the key and counted in the organization's statistics. A batch is refused as a whole when one line is blocked.
- **Realtime sessions** (`/v1/realtime`): the text a client sends goes through the local `request` and `tool_result` policies: the session's `instructions` (`session.update`, and the session a client secret was minted with), the text of `conversation.item.create` items (a `function_call_output` is a tool result), and the `instructions` and `input` of `response.create`. A block answers with an `error` event (carrying the client's `event_id`) and the event never reaches the provider; a redaction rewrites the event first. A realtime event cannot wait for a call, so policies that need one are not run there: when an enforced policy that would check this text needs a call and is a platform baseline (or an organization's copy of one) or fails closed, the session is refused with `403` at the handshake. An organization's own fail-open policy that needs a call is skipped, as its fail mode allows. Audio and the provider's answers are not checked: `response` and `tool_call` policies do not apply to realtime sessions.

## External services (`external`)

An organization can keep using the safety service it already pays for (card 39.1). `config.provider` names the service; the credential is the policy's write-only `secret`.

| `provider`             | API called                                                                                                                                                                                        | `config`                                                                                                      | `secret`                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `lakera`               | `POST {endpoint}/v2/guard` (default `https://api.lakera.ai`), with `breakdown: true`                                                                                                              | `endpoint`, `projectId`                                                                                       | API key (Bearer)                                                                                                              |
| `model_armor`          | `POST {endpoint}/v1/projects/{projectId}/locations/{location}/templates/{templateId}:sanitizeUserPrompt` or `:sanitizeModelResponse` (default `https://modelarmor.{location}.rep.googleapis.com`) | `projectId`, `location`, `templateId`, `endpoint`                                                             | a service account key (JSON), exchanged for an access token with a signed JWT and reused until it expires, or an access token |
| `bedrock`              | `POST {endpoint}/guardrail/{guardrailId}/version/{guardrailVersion}/apply` (ApplyGuardrail, SigV4 service `bedrock`, default `https://bedrock-runtime.{region}.amazonaws.com`)                    | `region`, `guardrailId`, `guardrailVersion` (default `DRAFT`), `endpoint`                                     | `{"accessKeyId", "secretAccessKey", "sessionToken"?}` or `AKIA…:secret`                                                       |
| `azure_content_safety` | `POST {endpoint}/contentsafety/text:analyze`, plus Prompt Shields `text:shieldPrompt` on prompts and tool results (`api-version` 2024-09-01)                                                      | `endpoint` (required), `apiVersion`, `severityThreshold` (0 to 7, default 4), `promptShield` (default true)   | `Ocp-Apim-Subscription-Key`                                                                                                   |
| `presidio`             | analyzer `POST {endpoint}/analyze`, per text segment; with `anonymizerUrl`, anonymizer `POST {anonymizerUrl}/anonymize`                                                                           | `endpoint` (required), `language` (default `en`), `entities`, `scoreThreshold` (default 0.5), `anonymizerUrl` | optional Bearer token for a proxy in front of Presidio                                                                        |

Common `config`: `timeoutMs`, `failMode`, `cacheTtlSeconds` (0 to 86400, default 300) and `costPerCallUsd`.

What counts as a hit:

- Lakera: `flagged`. The detected `detector_type`s are the categories.
- Model Armor: `sanitizationResult.filterMatchState` is `MATCH_FOUND`. The matching filters are the categories.
- Bedrock: `action` is `GUARDRAIL_INTERVENED`. When the guardrail only masked sensitive information and blocked nothing, the masked `outputs` replace the text, one output per text block sent. Outputs that do not map onto the blocks (another count) cannot be applied: the check is a failure, settled by `failMode`, never a pass of the unmasked text.
- Azure: any category at or above `severityThreshold`, a blocklist match, or an attack Prompt Shields detected.
- Presidio: any entity at or above `scoreThreshold`. The entities are masked as `<ENTITY_TYPE>`, by the anonymizer when one is set, otherwise by the gateway (offsets in code points, as Presidio counts them).

With `block` a hit rejects the text, including a hit of a service that masks (Presidio, Bedrock masking): what it found blocks the request instead of being masked. With `redact`, a service that rewrites the text replaces it, and a service that only judges records the hit like `flag`.

A request body kept by [body capture](request-bodies.md) is stored with the same replacements a service or a webhook made: the text it masked is rewritten in the stored body too, and when the client's body says that text differently, the request is stored as the guardrails left it instead. Masked text is never stored.

**Model Armor tokens.** An access token obtained with a service account key is cached per policy and organization, under a hash of the whole credential (private key included) and the Model Armor endpoint. Another policy or another organization that names the same service account, with a key of its own, never gets that token, and a token is only sent to the endpoint it was obtained for.

**Cache.** A verdict is reused for `cacheTtlSeconds` when the same policy (same configuration) sees the same text at the same stage. The cache is in Valkey (`guardrail:verdict:<sha256>`), shared by every replica, or in memory without Valkey. Failures are never cached.

**Cost.** Each call that reaches the service adds `costPerCallUsd` to the policy's statistics (`costMicros`), so what an organization spends on its service can be read next to what the policy did. A cache hit costs nothing. Calls to the gateway's own models (moderation, classifier, judge, topic) are billed through usage like any request instead.

The API documentation used for each adapter:

- Lakera Guard: <https://docs.lakera.ai/docs/api/guard>
- Google Model Armor: <https://docs.cloud.google.com/security-command-center/docs/sanitize-prompts-responses>
- AWS Bedrock ApplyGuardrail: <https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ApplyGuardrail.html>
- Azure AI Content Safety: <https://learn.microsoft.com/en-us/rest/api/contentsafety/text-operations/analyze-text> and <https://learn.microsoft.com/en-us/azure/ai-services/content-safety/quickstart-jailbreak>
- Microsoft Presidio: <https://presidio.dataprivacystack.org/samples/docker/>

The [mock provider](../mock-provider.md) simulates each service, so the adapters are tested without the real services.

## Custom webhook (`webhook`)

Any logic of the customer's own can act as a guardrail (card 39.2). `config.url` receives a POST for each stage the policy covers:

```json
{
  "id": "delivery id",
  "type": "guardrail.check",
  "policyId": "grd_…",
  "stage": "request",
  "requestId": "…",
  "organizationId": "…",
  "projectId": "…",
  "virtualKeyId": "…",
  "tool": "server__tool",
  "toolCalls": [{ "name": "server__tool", "arguments": "{\"amount\":1000000}" }],
  "segments": [{ "text": "first text segment" }, { "text": "second" }],
  "text": "first text segment\nsecond"
}
```

`tool` is present on the tool stages, and `toolCalls` on `tool_call`. On `tool_call` the segments are the keys, strings and numbers of the arguments, in order. The request is signed like DiRouter's other customer webhooks: `x-dirouter-timestamp`, `x-dirouter-delivery`, and `x-dirouter-signature: v1=<hex HMAC-SHA256 of "<timestamp>.<delivery>.<body>">` with the policy's secret. A webhook without a secret of its own gets one generated, returned once in the answer (`secret`): when it is created, and when a `PATCH` turns another policy into a webhook. A configuration import cannot bring a webhook that has no stored secret (a new one, or a policy turned into one): create it through the guardrails API. The gateway never calls a webhook unsigned; one without a secret is a failure, settled by its fail mode. A receiver should refuse an old timestamp and a delivery id it has already seen.

The answer is one of:

| Answer                                                       | Effect                                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `{"decision": "allow"}`                                      | the text passes                                                                                  |
| `{"decision": "block", "message": "…"}`                      | the text is blocked; `message` (optional) is what the client sees                                |
| `{"decision": "replace", "segments": ["new text", null, …]}` | each segment is replaced by its entry, `null` keeps it; there must be one entry per segment sent |
| `{"decision": "replace", "text": "new text"}`                | replaces the only segment; allowed only when one segment was sent                                |

Anything else (a non-2xx status, invalid JSON, an unknown decision, a redirect) is a failure, and the policy's `failMode` decides. A replacement is applied with the `block` and `redact` actions; with `flag` or in monitor mode it is only recorded. In a stream with a webhook on the answer, the answer is held until it is complete, judged, and sent as the webhook left it.

**SSRF.** The URL must be http(s) without credentials. Unless `NODE_ENV` is exactly `development` or `test`, it must also use https, and every address the host resolves to must be public: no loopback, private, link-local (cloud metadata), carrier-grade NAT or multicast range. This is checked when the policy is saved and when a configuration import brings it, and again by the gateway when it connects, on every call (DNS rebinding). Redirects are never followed. The platform organization may reach private addresses, for example an internal Presidio for a baseline policy. The same rules apply to the addresses of `external` services.

## Platform baseline and monitor mode

**Baseline policies** (card 39.4) are policies the platform organization creates with `baseline: true`. The gateway applies them to every organization, before the organization's own policies. Another organization sees them in its list as read-only (`readOnly: true`). Disabling, editing or deleting one through the API is refused with `403`. A configuration import cannot make a policy a baseline, and cannot bring, change or drop an organization's stricter copy of one.

An organization can only make a baseline stricter:

```http
POST /orgs/:orgId/guardrails/:id/tighten   {"action": "block", "mode": "enforce"}
DELETE /orgs/:orgId/guardrails/:id/tighten
```

The action can only move up `flag` < `redact` < `block`, and `mode` can only be `enforce`. A weaker request gets `403`. The snapshot holds an organization-specific copy (`baselineOf`) with the stronger of the two settings, so a later, stronger change of the baseline is never weakened by an older override. `DELETE` returns to the baseline as the operator set it.

The gateway never takes a copy at its word: it applies the baseline as it is now (type, configuration, stage, enabled), with the stronger of the two actions, enforced when either enforces, and ignores a copy whose baseline is gone. A configuration rollback, like an import, keeps the organization's copies as they are now instead of restoring the older ones, so an image from before the operator changed the baseline cannot bring back a weaker copy.

**Monitor mode.** Every policy has a `mode`: `enforce` (default) or `monitor`. A monitored policy runs as usual and records its hits, but changes nothing: no block, no redaction, no replacement, no fail-closed block, and in a stream nothing is held back: a stream whose only response policies are monitored flows as if it had none and its answer can be cached. Monitored policies read the streamed answer as the client received it and are evaluated on the side once the stream has ended (their calls, a webhook or a judge, never delay it). It is the way to try a policy on real traffic before enforcing it. Hits carry `monitor: true` in the `guardrail hits` log line.

## Hit statistics

The gateway counts, per day, organization, policy and stage: `hits` and the outcome (`blocked`, `redacted`, `flagged`, `monitored`), and for policies that make a call `calls`, `failures`, `cached`, `skipped` (sampling) and `costMicros`. Baseline policies are also counted under a platform-wide `baseline` scope. The counters are Valkey hashes (`guardrail:stats:<YYYY-MM-DD>:org:<organizationId>` and `…:baseline`, field `<policyId>|<stage>|<counter>`), kept 100 days. Without Valkey a gateway keeps them in memory. Recording never delays or fails a request.

`GET /orgs/:orgId/guardrails/stats?days=7` (1 to 90) returns them per policy (totals, per stage, `costUsd`) and per day. With `scope=baseline` the platform organization gets the baseline policies over every organization. The dashboard shows them under **Hit statistics**.

## Judge and topic (`judge`, `topic`)

Some policies cannot be written as a pattern (card 39.5). Both types ask a small chat model, named in `config.model` (a model, alias or combo of the organization or the platform). The call goes through the gateway's own routing with the caller's key, so it is rate limited, charged and recorded in usage under its own request id (`<request id>-guard-<stage>-<n>`), like a moderation call.

**The caller cannot switch a check off.** Every check a guardrail makes with a model (moderation, the injection classifier, `judge`, `topic`) is routed on the organization's terms: the client's `provider` object (its data-policy fields, `only`, `order` and so on) and the key's model allowlist and per-model limits do not apply to it, so neither can make the check fail and a fail-open policy pass. The data policy the administrator set for the organization, project or key still applies. When that policy rules out every provider of the check model (or the model does not exist), the check can never run: the gateway logs `guardrail check cannot run` at error level for the operator to fix, the policy's fail mode settles it, and a platform baseline policy (or an organization's copy of one) fails closed whatever its fail mode.

| Type    | `config`                                                                                                                                 | The model answers                         |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `judge` | `model`, `instruction` (plain language, up to 4000 characters)                                                                           | `{"violation": true\|false, "reason": …}` |
| `topic` | `model`, `allowed` and/or `forbidden` (lists of topics described in plain language, in any language; at most 50 of up to 500 characters) | `{"allowed": true\|false, "topic": …}`    |

Common `config`: `sampleRate` (0 to 1, default 1: the share of texts judged; the others pass unjudged and are counted as `skipped`), `timeoutMs` and `failMode`.

On the request stage both types read the latest user message, not the system prompt or earlier turns. On the other stages they read the stage's text. The text is fenced and the model is told it is data, not instructions.

The answer may use up to 512 output tokens, so a reasoning model has room. It is read strictly first (one JSON object, a Markdown fence allowed); otherwise each balanced JSON object in it is read in order, and `<think>…</think>` style reasoning blocks are skipped. An answer with no object carrying the verdict field is a failure, settled by `failMode`, never a pass by itself. An answer with several verdicts (a text that talked the model into printing one of its own) is a hit when any of them is. The injection classifier's answer is read the same way, and the highest score counts.

Example: only questions about the product, in English and Persian:

```json
{
  "name": "Only about our product",
  "type": "topic",
  "stage": "request",
  "message": "I can only help with questions about DiRouter.",
  "config": {
    "model": "small-judge",
    "allowed": [
      "DiRouter, our AI gateway product: API keys, models, routing, pricing, billing, usage limits and the dashboard",
      "دی‌روتر، محصول درگاه هوش مصنوعی ما: کلید API، مدل‌ها، مسیریابی، قیمت، صورتحساب، محدودیت مصرف و داشبورد"
    ],
    "timeoutMs": 1500,
    "failMode": "open"
  }
}
```

The gateway tests run this policy on an English and a Persian question set. The mock provider's judge only matches keywords, so the tests prove the gateway's side (the prompt, the answer, the block), not how well a given model understands topics. Measure the model you choose on your own questions before you enforce the policy; monitor mode is meant for that.

## API

`POST|PATCH /orgs/:orgId/guardrails` accept, besides the fields in [Guardrails](guardrails.md#management-api): the new `type`s and `stage`s, `mode`, `baseline` (platform organization only), and `secret` (write-only; `""` removes it, except from a webhook). Responses never include a secret, only `hasSecret`. The live test (`POST …/guardrails/test`) makes no calls: for these types it reports `needsModelCall`.

## Rollout

The new stage values are part of the config snapshot. Upgrade the gateways before the control plane: an older gateway rejects a snapshot with a stage it does not know. A policy type it does not know is skipped and reported, as before.
