# Governing agents with DiRouter

Card 39.6 · for operators and organization administrators

An agent is a model that calls tools: a coding tool such as Claude Code, a support bot that opens
tickets, a workflow that reads and writes business systems. DiRouter governs two things an agent
does through it: the **model requests** (`/v1/...`) and the **MCP tool calls** (`/mcp` and
`/mcp/v/<slug>`). This guide puts the controls of the gateway in the order an operator usually
needs them. Each step links to the page with the details.

What DiRouter does not see: tools an agent runs on its own machine (a coding tool's shell and file
edits), and MCP servers the agent reaches directly instead of through the gateway. Point agents at
the gateway for both models and tools, and do not hand out the servers' own credentials.

## 1. One entry point: the MCP gateway

Register every MCP server the organization uses once ([MCP gateway](mcp/gateway.md)): Streamable
HTTP or HTTP+SSE, with fixed headers, a shared OAuth credential, or per-user OAuth. Agents then use
a single endpoint with their virtual key:

```bash
claude mcp add --transport http dirouter https://api.example.com/mcp \
  --header "Authorization: Bearer dr-…"
```

- Tools appear as `<server>__<tool>`. Clients on every MCP revision from 2024-11-05 to 2026-07-28
  connect, and elicitation and sampling requests of a server reach the client
  ([protocol versions](mcp/protocol-versions.md)).
- The gateway never starts stdio servers; run them behind the
  [stdio bridge](mcp/gateway.md#decision-stdio-servers) in a sidecar you control.

## 2. One key per agent, with the least it needs

Create a [virtual key](control-api/keys.md) per agent or per deployment, in the project whose
budget it spends:

- a model allowlist and the key's `mcpTools` allowlist (`server__tool`, `server__*`);
- an expiry, and rotation through the key API;
- for coding tools, an agent profile (dashboard: Connect your tools) that writes the tool's
  configuration and creates a linked key, and can turn on
  [context editing](gateway/context-editing.md#turning-it-on-agent-profiles).

A key belongs to the member who created it; that member's role is what tool policies see as
`identity.role`.

## 3. Act with the user's own account: per-user connections

When a tool reads or changes a person's data (mail, tickets, documents), set the server to
**per-user OAuth** ([per-user connections](mcp/user-connections.md)). Each member connects once on
"My connections"; the gateway calls the server with that member's token from the encrypted vault,
renews it on its own, and binds it to the issuing authorization server. A user without a
connection is sent to "My connections" by a URL elicitation; revoking deletes the token and revokes
it at the authorization server. An application that serves several signed-in members with one key
names the member with `X-DiRouter-User-Token`.

## 4. Give each agent a toolset, not every tool

A [virtual server](mcp/tool-controls.md#virtual-servers) is a curated list of tools from several
servers at `/mcp/v/<slug>`, with an alias and a rewritten description per tool, assigned to teams,
projects or keys. Anything outside the set is neither listed nor callable there. A support agent
gets `open_ticket` and `read_order`, not the whole GitHub and database servers.

## 5. Decide who may call what: tool access policies

[Tool access policies](mcp/tool-controls.md#policies) are conditions in the routing rule language
over the caller (`identity.role`, `team`, `project`, `key`, `end_user`) and the call (`tool.*`,
`tool.args`):

```json
{
  "name": "Delete only for admins",
  "effect": "deny",
  "condition": "tool.upstream.startsWith('delete') && identity.role != 'admin'"
}
```

Start a new policy in **log-only** mode: every call then carries the evaluation in the call log
(what the policy would have done), and nothing is refused. Switch it to `enforce` once the log
shows it matches what you meant. `POST /mcp/policies/evaluate` (the dashboard's "Try it") tests a
condition on a sample call.

## 6. Keep a human in the loop for sensitive calls

A policy with `"effect": "approval"` holds the call until an approver (`mcp:write`) approves it in
the **Approvals inbox** or through the API ([approval](mcp/tool-controls.md#approval)). The server
is never called before; a rejection or a passed deadline refuses the call. Notify approvers through
the alert channels (webhook, Telegram, Slack, email). Keep the deadline below the client's own
request timeout. Approval needs Valkey.

## 7. Bound what an agent can spend

- [Rate limits, concurrency and budgets](concepts/limits.md) on keys, projects, teams, members,
  models and [end users](concepts/end-users.md) apply to the agent's model requests.
- [Per-tool limits](mcp/tool-controls.md#limits-and-cost): calls per minute per tool and key
  (HTTP 429), concurrency caps, and a **price per call** that becomes usage, is checked against
  budgets and the prepaid wallet (402 without credit) and appears in the ledger and on Analytics.
- Long sessions: [context editing](gateway/context-editing.md) clears old tool results on
  Anthropic, and [context overflow](gateway/context-overflow.md) truncates or summarizes a
  conversation that no model can hold, instead of failing.

## 8. Check what goes in and out: guardrails on tool calls

Guardrails ([basics](concepts/guardrails.md), [advanced](concepts/guardrails-advanced.md)) run on
the stages an agent creates:

| stage         | what it checks                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `request`     | the prompt, including tool results it carries                                                  |
| `tool_call`   | a model's tool-call arguments before the client runs them, MCP arguments before they are sent  |
| `tool_result` | tool results before they reach the model (chat) or the client (MCP): indirect prompt injection |
| `response`    | the answer                                                                                     |

Use local checks (secrets, PII, injection patterns, keywords) first, then the organization's own
service (Lakera, Model Armor, Bedrock Guardrails, Azure Content Safety, Presidio), a webhook with
its own logic, or a judge or topic policy. A blocked MCP call returns a tool error to the agent and
is never forwarded. Every policy has a **monitor** mode to watch before enforcing, and **hit
statistics** per policy and stage.

## 9. A baseline for every organization

The operator (platform organization) can create **baseline** guardrails that apply to every
customer organization before its own policies. Customers see them read-only and can only make them
stricter ([baseline](concepts/guardrails-advanced.md#platform-baseline-and-monitor-mode)). Use it
for what must hold everywhere, for example secret and injection checks on `tool_result`.

## 10. Audit

- **MCP call log** (`GET /mcp/calls`): key, server, tool, masked arguments, outcome, latency, the
  virtual server, the policy evaluation, the approval and the cost of every call.
- **Audit log**: policy, toolset, limit and guardrail changes; approvals with the approver and the
  time, and expiries; per-user connections made and revoked; cache purges.
- **Request log and usage**: every model request of the agent, its cost, and the judge, moderation
  and summary calls guardrails made on its behalf.
- **Alerts** on spend and error rates ([alerts](alerts.md)).

## A rollout that works

1. Register the servers and give one pilot agent a key with a narrow `mcpTools` allowlist or a
   virtual server.
2. Add tool policies and guardrails in log-only and monitor mode; watch the call log and hit
   statistics for a week.
3. Enforce them, add approval to the few destructive tools, and price or rate-limit the expensive
   ones.
4. Move the policies that every organization needs into the platform baseline.

How these controls map to the OWASP Top 10 for LLM Applications is in
[security/owasp-llm-top-10.md](security/owasp-llm-top-10.md). The end-to-end checks of each step are
in `scripts/e2e/sprint-7.mjs`.
