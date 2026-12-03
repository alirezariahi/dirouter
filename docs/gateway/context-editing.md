# Provider-side context editing

> Code: `apps/gateway/src/context-editing.ts`, the upstream attempt in `apps/gateway/src/proxy.ts`, `apps/control-api/src/agent-profiles/`, `profileContextEditing` in `apps/control-api/src/snapshot/snapshot.service.ts`, the mock in `apps/mock-provider/src/context-editing.ts` (card 43.2).

Long coding-agent sessions resend every old tool result (files read, test output, search hits) on every turn. Anthropic can clear the oldest of them on its side before the prompt reaches the model: [context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing), the `clear_tool_uses_20250919` strategy of `context_management`, behind the `context-management-2025-06-27` beta. DiRouter can add that configuration for the requests of an agent profile, so a session keeps going with fewer input tokens and does not overflow.

## What the gateway sends

For a key with the option, on every attempt at a **Claude model on an Anthropic provider** (`upstreamModel` starting with `claude-`), the gateway adds:

```json
{
  "context_management": {
    "edits": [
      {
        "type": "clear_tool_uses_20250919",
        "trigger": { "type": "input_tokens", "value": 100000 },
        "keep": { "type": "tool_uses", "value": 3 }
      }
    ]
  }
}
```

and appends `context-management-2025-06-27` to the `anthropic-beta` header (keeping the flags already there). With the optional settings it also sends `clear_at_least`, `exclude_tools` and `clear_tool_inputs`. Anthropic then clears the oldest tool results once the prompt passes the trigger, keeps the last `keep` tool uses, and reports what it did in `context_management.applied_edits`.

Rules:

- **A request that already has `context_management` is left exactly as it is** (an Anthropic-format client's own field, or one set by a model's request policy). The configuration is written as an upstream default, so it can only fill a missing field.
- Nothing is added while the conversation has no more tool results than `keep`: there would be nothing to clear, and the prompt cache stays untouched.
- Other providers and non-Claude models are never changed. An operator can turn it off for one Anthropic provider whose endpoint does not take the field with the provider option `"contextEditing": false`.
- **400 fallback**: if the provider answers 400 to a request the gateway edited and the error is about context editing (it names `context_management`, the `context-management-…` beta flag or the `clear_tool_uses` strategy, as Anthropic's refusals do), the same attempt is sent once more without the configuration (and without the added beta flag), and a `provider refused context editing; retrying without it` line is logged with the provider's message. Any other 400 (a malformed request, an unpaired tool call, a `max_tokens` too high) is the request's own error: it goes to the client at once, without a second call. A 400 to a request the gateway did not edit goes to the client as before.
- It works for every inbound format (Anthropic Messages, OpenAI Chat Completions, Responses, Gemini), because it is added to the outbound Anthropic body.

Clearing changes the prompt prefix, so Anthropic's prompt cache is invalidated from the first cleared result on; `clearAtLeastTokens` makes each clearing worth that cost.

## Turning it on: agent profiles

The option belongs to an agent profile (dashboard: Connect your tools → Agent profiles):

```http
POST /api/v1/orgs/:orgId/agent-profiles
{
  "name": "Long sessions", "tool": "claude-code", "mainModel": "claude-sonnet",
  "options": {
    "contextEditing": {
      "enabled": true,
      "triggerInputTokens": 100000,
      "keepToolUses": 3,
      "clearAtLeastTokens": 20000,
      "excludeTools": ["web_search"],
      "clearToolInputs": false
    }
  }
}
```

| Setting              | Default | Range                                                         |
| -------------------- | ------- | ------------------------------------------------------------- |
| `triggerInputTokens` | 100000  | 1000 to 2000000: clearing starts above this many input tokens |
| `keepToolUses`       | 3       | 0 to 100: the most recent tool uses that are never cleared    |
| `clearAtLeastTokens` | none    | clear only when at least this many tokens would be cleared    |
| `excludeTools`       | none    | tools whose results are never cleared (up to 50 names)        |
| `clearToolInputs`    | false   | also clear the inputs of the cleared tool calls               |

The profile's **Set up with a new key** creates a key linked to the profile (`api_keys.agent_profile_id`). The snapshot gives each linked key the profile's current setting (`contextEditing` on the key), so turning it on or off, or changing the threshold, takes effect on the profile's existing keys with the next snapshot. Keys made by hand, and keys set up before this change, are not linked. Deleting a profile keeps its keys, without the option. The dashboard form has the switch, the threshold and the number kept, and each profile has a button to turn it on or off.

## Measured saving (against the mock, not the real API)

`apps/gateway/src/context-editing.test.ts` replays a deterministic 40-turn Claude Code session (`apps/gateway/src/testing/claude-code-session.ts`: Claude Code's system prompt and tools, then rounds of `Read` on 220-line source files, `Bash` test runs, `Grep` searches and `Edit`s) through a gateway to the mock provider, once with a key without the option and once with a profile key (`triggerInputTokens` 30000, `keepToolUses` 3). The mock applies the clearing as Anthropic documents it and counts input tokens as JSON length / 4 after clearing.

| Measure                        | Without   | With    | Change    |
| ------------------------------ | --------- | ------- | --------- |
| Input tokens over the 40 turns | 1,465,485 | 461,026 | 69% fewer |
| Input tokens of the last turn  | 67,397    | 6,157   | 91% fewer |

These are the mock's numbers: the real API counts tokens with its own tokenizer, the placeholder text of a cleared result differs, and prompt-cache pricing is not modelled. The test asserts these exact values, so they stay in step with the fixture.

## Verification

| Behaviour                                                               | Test                                                                                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A long Claude Code session uses fewer input tokens (numbers above)      | `apps/gateway/src/context-editing.test.ts` › "a long Claude Code session uses fewer input tokens …"                                           |
| A request that already has context management is left unchanged         | `apps/gateway/src/context-editing.test.ts` › "a request that already has context management is left unchanged" (unit and through the gateway) |
| One retry without the configuration after a 400                         | `apps/gateway/src/context-editing.test.ts` › "retries once without the configuration …"                                                       |
| Other 400s are not retried                                              | `apps/gateway/src/context-editing.test.ts` › "a 400 about something else is returned as it is, without a retry", "refusesContextEditing"      |
| OpenAI-format clients get it too                                        | `apps/gateway/src/context-editing.test.ts` › "sends the configuration upstream for an OpenAI-format client too"                               |
| The profile's setting reaches its keys and follows changes              | `apps/control-api/src/agent-profiles/context-editing.integration.test.ts`                                                                     |
| The mock clears like Anthropic (beta, trigger, keep, exclude, at least) | `apps/mock-provider/src/context-editing.test.ts`                                                                                              |
| Dashboard form and switch                                               | `apps/dashboard/src/components/agent-profiles.test.tsx`                                                                                       |
