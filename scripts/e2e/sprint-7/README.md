One module per sprint 7 card, named after the card key (`38.1.mjs` … `43.3.mjs`), plus `39.6.mjs`
with Claude Code as a real coding tool. Each exports `register(ctx)`; `ctx` has
`scenario(name, fn)`, `cleanups`, `api`, `org(method, path, body, expected)` (the platform
organization), `operatorId`, `gatewaySettings(patch)` (restored at the end), `key(label, extra,
call)` (a virtual key of `prj_dev`, created by the operator or by a member's client), `member(role)`
(an invited member), `customer(label)` (a verified prepaid portal customer), `adjust`,
`publicModel`, `privateModel` (a provider and model on the mock; `secret` steers the mock),
`mcpServer(label, path, extra, call)` (a fake MCP server of the mock), `rpc` (one JSON-RPC message to
`/mcp` or `/mcp/v/<slug>`), `toolNames`, `modernClient` (a hand-written 2026-07-28 client),
`sdkClient` (the official MCP reference client), `mcpCalls` (the gateway's call log),
`guardrail`, `ask`, `logged`, `mockStats`, `mockBody`, `guardrailServices`, `ledgerAudit` and
`skip`. Shared helpers (requests, SQL, Valkey, waiting) come from `../harness.mjs`.

```sh
node scripts/e2e/sprint-7.mjs              # everything
E2E_ONLY=38.1,39.2 node scripts/e2e/sprint-7.mjs   # only these cards' modules
node scripts/e2e/sprint-7.mjs 43.1         # only scenarios whose name contains 43.1
```

Every run uses new names (a random tag), its own keys, members, customers, MCP servers and
policies, and removes them at the end, so it can run again on the same stack. Policies and
guardrails are scoped to the run's keys or MCP servers, except the platform baseline of 39.4, whose
term only occurs in this run's requests. Like sprint 6, the runner checks the operator's ledger
audit after every scenario and once more at the end.

## MCP clients

- **The official MCP reference client**, `@modelcontextprotocol/sdk` (root dev dependency), over
  Streamable HTTP: it connects to `/mcp` and to a virtual server `/mcp/v/<slug>`, lists and calls
  tools, answers elicitation (`elicitation/create`) and sampling requests of upstream servers
  through the gateway, and receives the URL elicitation (`-32042`) of a per-user server the user has
  not connected. The SDK speaks the 2025-11-25 revision.
- **2026-07-28** is not in the SDK yet, so `modernClient` sends the stateless requests by hand
  (`_meta`, `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`), including the multi round-trip
  `input_required` flow.
- **The official conformance suite** (`@modelcontextprotocol/conformance`) was run once by hand
  against the gateway; it is not part of this suite. See
  [`docs/mcp/conformance-2026-07-28.md`](../../../docs/mcp/conformance-2026-07-28.md).

## No extra configuration

Everything the scenarios need is the mock provider's: MCP servers of both eras with elicitation and
sampling, the OAuth authorization server (`?mock_user=` picks the person who signs in), the guardrail
services, the example webhook and the judge answers. The browser step of an OAuth sign-in reaches the
mock through Traefik; the `iss` it returns is mapped back to the address control-api discovered
inside the stack (`http://mock-provider:8090`). No control-api or gateway variable is needed.

## Claude Code (39.6)

The scenario `39.6 Claude Code (real coding tool) …` runs the Claude Code CLI non-interactively
against the local gateway and is skipped when `claude` (or `E2E_CLAUDE_BIN`) cannot be started,
as in CI. It never uses the user's own Claude Code configuration, history or sign-in, and sends
nothing to Anthropic:

- `HOME`, `TMPDIR` and `CLAUDE_CONFIG_DIR` point at a throwaway directory; only `PATH` and `LANG`
  are inherited from the environment;
- `ANTHROPIC_BASE_URL=http://api.localhost` and `ANTHROPIC_API_KEY=<a virtual key of the run>`;
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` are `1`;
- the gateway's `/mcp` is the only MCP server, from a temporary `--mcp-config` file with
  `--strict-mcp-config`.

The model is a DiRouter model of the run on the mock provider (type `anthropic`) whose credential
makes the mock answer every request with a call to `mcp__dirouter__<server>__echo`; the background
model is a second one that answers with text. Both providers have `"allowedBetas": ["*"]`, so the
gateway passes Claude Code's `anthropic-beta` flags through, and `MAX_THINKING_TOKENS=0` turns off
extended thinking (see below).

### Local result

Run on 2026-12-03 with Claude Code 2.1.285 on macOS against the dev stack at local `main`
(a57ebd9):

```sh
HOME=<tmp> TMPDIR=<tmp> CLAUDE_CONFIG_DIR=<tmp>/config \
ANTHROPIC_BASE_URL=http://api.localhost ANTHROPIC_API_KEY=<virtual key of the run> \
ANTHROPIC_DEFAULT_HAIKU_MODEL=s7/ccfast-<tag> ANTHROPIC_SMALL_FAST_MODEL=s7/ccfast-<tag> \
DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 MAX_THINKING_TOKENS=0 \
claude -p 'Use the dirouter echo tool to say hello, then stop.' --model s7/cc-<tag> \
  --mcp-config <tmp>/mcp.json --strict-mcp-config \
  --allowedTools mcp__dirouter__s7cc<tag>__echo --max-turns 2 --output-format json
```

- Model requests in DiRouter's request log for the key: `s7/cc-<tag>` twice, both `200` (streamed
  Anthropic Messages through the gateway to the mock).
- The gateway's MCP call log for the key: `echo({"text":"hello from claude code <tag>"})` twice,
  both `success`: Claude Code listed the gateway's tools, the model asked for the tool, Claude Code
  called it through `/mcp`, sent the result back, and the mock asked again.
- Claude Code exits with status 1 and `"stop_reason":"tool_use"`: the mock answers every turn with
  the same tool call, so the run ends at `--max-turns 2`. The mock cannot hold a real conversation;
  what this proves is the wiring (Claude Code's model traffic and its MCP tool calls both go through
  DiRouter), not an agent finishing a task.

What it took, and what failed before:

1. With the providers' default options, every model request failed with `400 context_management
requires the anthropic-beta header context-management-2025-06-27`. Claude Code 2.1.285 sends a
   `context_management` edit (`clear_thinking_20251015`) with its beta flag; the gateway forwards
   the body but drops client beta flags that the provider's `allowedBetas` does not list. Reported
   as a product issue (an operator has to know to set `allowedBetas` for Claude Code).
2. With `allowedBetas`, the mock refused `clear_thinking_20251015` (`unknown strategy`): the mock
   only implements `clear_tool_uses_20250919`. `MAX_THINKING_TOKENS=0` makes Claude Code send no
   thinking and no such edit, so the run gets through. This is a limit of the mock, not of the
   gateway.

In CI the scenario is reported as `SKIP … Claude Code CLI is not on PATH`.
