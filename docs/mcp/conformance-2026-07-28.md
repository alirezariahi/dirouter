# MCP conformance suite against the gateway

Card 39.6 · one run on 2026-12-03 against the local development stack (gateway at local `main`,
a57ebd9) · suite: [`@modelcontextprotocol/conformance`](https://github.com/modelcontextprotocol/conformance)
0.1.16, run once with `npx`; it is not a dependency of the repository.

## What was run

```sh
npx -y @modelcontextprotocol/conformance@0.1.16 server \
  --url http://127.0.0.1:18765/mcp --suite all -o ./results
```

- **Target.** The gateway's `/mcp` endpoint, with a virtual key of `prj_dev` whose `mcpTools`
  allowlist held two fake servers of the mock provider: `confdemo` (`/mcp/elicitconf`, a
  2025-06-18 server with `echo`, `add`, `whoami`, `fail`, `link`, `confirm`, `summarize`, a
  resource, a template and a prompt) and `confnew` (`/mcp-modern/conf`, a 2026-07-28 server).
- **Authentication.** The suite has no option for a request header, and the gateway needs the
  virtual key. A 30-line local proxy on `127.0.0.1:18765` added `Authorization: Bearer <key>` and
  forwarded each request to `http://api.localhost/mcp` unchanged (streams included). The proxy also
  set the `Host` header to `api.localhost` so Traefik could route it; the `Origin` header was passed
  through as the suite sent it.
- **Spec versions.** Suite 0.1.16 knows the revisions 2025-03-26, 2025-06-18 and 2025-11-25 plus
  `draft` and `extension` scenarios; it has **no scenario for 2026-07-28** (`--spec-version
2026-07-28` is refused as unknown). Its client speaks 2025-11-25, so this run checks the gateway's
  legacy era. The 2026-07-28 behaviour (stateless requests, `server/discover`, `Mcp-*` headers,
  multi round-trip input) is covered by the gateway's own tests and by
  `scripts/e2e/sprint-7/38.3.mjs`.
- `--suite all`: every server scenario, including pending ones.

## Result: 7 passed, 25 failed

Most scenarios call fixed tools, resources and prompts of the suite's reference server
(`test_simple_text`, `test://static-text`, `test_simple_prompt`, …). The gateway is a proxy: it only
offers what its upstream servers offer, under `<server>__<name>` names, so these scenarios cannot
pass against it whatever its protocol support. They are marked "fixture" below.

| scenario                                                                                                                                                                             | result | why                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| server-initialize                                                                                                                                                                    | passed |                                                                                                                                                                                     |
| ping                                                                                                                                                                                 | passed | legacy clients still get `ping`                                                                                                                                                     |
| tools-list                                                                                                                                                                           | passed | the two servers' tools, prefixed                                                                                                                                                    |
| resources-list                                                                                                                                                                       | passed |                                                                                                                                                                                     |
| prompts-list                                                                                                                                                                         | passed |                                                                                                                                                                                     |
| server-sse-multiple-streams                                                                                                                                                          | passed | concurrent POSTs answered (as JSON; SSE is optional)                                                                                                                                |
| server-sse-polling                                                                                                                                                                   | passed | informational only: a `tools/call` answered as `text/event-stream`                                                                                                                  |
| tools-call-simple-text, -image, -audio, -embedded-resource, -mixed-content, -error, -with-progress, -sampling, -elicitation, elicitation-sep1034-defaults, elicitation-sep1330-enums | failed | fixture: `-32602 Unknown tool: test_…` (the reference server's tools do not exist behind the gateway). Elicitation and sampling through the gateway are covered by e2e 38.3 instead |
| json-schema-2020-12                                                                                                                                                                  | failed | fixture: tool `json_schema_2020_12_tool` not found                                                                                                                                  |
| resources-read-text, resources-read-binary, resources-templates-read                                                                                                                 | failed | fixture: `-32002 Resource not found: test://…` (the gateway reads resources as `<server>+<uri>`; `-32002` is the right code for a 2025-11-25 client)                                |
| prompts-get-simple, -with-args, -embedded-resource, -with-image                                                                                                                      | failed | fixture: `-32602 Unknown prompt: test_…`                                                                                                                                            |
| logging-set-level, tools-call-with-logging                                                                                                                                           | failed | not offered: the gateway declares no `logging` capability and answers `logging/setLevel` with `-32601` (documented in [protocol versions](protocol-versions.md))                    |
| resources-subscribe, resources-unsubscribe                                                                                                                                           | failed | not offered: no `subscribe` capability; `resources/subscribe` is `-32601` (documented)                                                                                              |
| completion-complete                                                                                                                                                                  | failed | not offered: `completion/complete` is `-32601`; the gateway does not proxy completions                                                                                              |
| dns-rebinding-protection                                                                                                                                                             | 1 of 2 | a request with a non-localhost `Origin` gets 200, not 4xx; see below. The second check (localhost `Host`/`Origin` accepted) passed                                                  |

## Findings

- **No protocol failure in what the gateway offers.** Initialization, listing, ping and
  concurrent requests pass; every other failure is a fixture of the reference server or a feature
  the gateway documents as not offered (logging, subscriptions, completions).
- **`Origin` is not validated.** The Streamable HTTP transport says servers must validate the
  `Origin` header to prevent DNS rebinding. The gateway accepts any `Origin`. Reproduced without
  the proxy:

  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' -X POST http://api.localhost/mcp \
    -H "Authorization: Bearer $KEY" -H 'Origin: http://evil.example' \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}'
  # 200
  ```

  The practical risk is low for a gateway that requires a bearer key on every request (a rebound
  page has no key to send; the key is not an ambient credential like a cookie), but it is a gap
  against the transport's wording. The suite's Host check could not be judged: the local proxy
  rewrote `Host`.

- **Not covered by the suite:** the 2026-07-28 revision, per-user OAuth, and anything behind
  `/mcp/v/<slug>`.

The raw per-scenario results (`checks.json`) were kept outside the repository.
