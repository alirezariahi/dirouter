# MCP protocol versions, elicitation and sampling

Card 38.3 · code: `apps/gateway/src/mcp/protocol.ts`, `apps/gateway/src/mcp/elicitation.ts`, `apps/gateway/src/mcp/upstream.ts`, `apps/gateway/src/mcp/gateway.ts` · fake servers: `apps/mock-provider/src/mcp.ts`, `apps/mock-provider/src/mcp-modern.ts`

The [MCP gateway](gateway.md) speaks every MCP revision from `2024-11-05` to `2026-07-28`, to its clients and to the upstream servers, and passes elicitation and sampling between them whatever revision each side speaks.

Source of the changes: the official changelog of revision 2026-07-28, <https://modelcontextprotocol.io/specification/2026-07-28/changelog>, and the pages it links (versioning, Streamable HTTP, multi round-trip requests, `server/discover`, base protocol, authorization). The changes since 2025-06-18 also include those of revision 2025-11-25 (<https://modelcontextprotocol.io/specification/2025-11-25/changelog>).

## Version negotiation

| client                                     | how the gateway serves it                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| modern (`2026-07-28`)                      | No handshake. Every request carries `_meta["io.modelcontextprotocol/protocolVersion"]` and `_meta["io.modelcontextprotocol/clientCapabilities"]`, mirrored in the `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`, `resources/read`, `prompts/get`) `Mcp-Name` headers. A mismatch is `400` with `-32020` (HeaderMismatch); missing metadata is `400` with `-32602`; an unknown version is `400` with `-32022` and `data.supported`, `data.requested`. |
| legacy (`2025-11-25` down to `2024-11-05`) | `initialize` as before; the gateway answers with the client's version when it supports it, else `2025-11-25`. The answer carries an `Mcp-Session-Id` that seals the negotiated version and the client's elicitation, sampling and roots capabilities with MASTER_KEY; the gateway keeps no session state. Requests without `MCP-Protocol-Version` count as `2025-03-26`.                                                                                          |

`server/discover` returns `supportedVersions` (`2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`), the capabilities and the instructions. `GET` and `DELETE` on `/mcp` get `405`, for both eras.

What a modern client gets that a legacy one does not:

- `resultType: "complete"` on every result (`"input_required"` for an interim result, below), and `_meta["io.modelcontextprotocol/serverInfo"]`.
- `ttlMs` (at most 60 000) and `cacheScope: "private"` on `server/discover`, the lists and `resources/read`: the answers depend on the caller's key, so a shared cache must not keep them.
- Resource not found is `-32602` (legacy clients still get `-32002`); `ping` is gone (`404`, `-32601`); an unknown method is `404` with `-32601`; JSON-RPC batches are refused.
- Tool parameters annotated with `x-mcp-header` must come with their `Mcp-Param-<name>` header; a missing or different value is `400` with `-32020`. Tools whose annotations break the rules of the transport spec are left out of `tools/list` for every client.

Toward upstream servers the gateway is a dual-era client. Over Streamable HTTP it first sends a modern `server/discover`: a result naming `2026-07-28`, or a modern error listing it, makes the server modern, and from then on every request carries the `_meta` fields and the `Mcp-*` headers (including `Mcp-Param-*` from the tools' `x-mcp-header` annotations; a HeaderMismatch answer makes the gateway list the tools again and retry once). Anything else is a legacy server: `initialize` with `2025-11-25`, then the version the server agreed to in `MCP-Protocol-Version`. The HTTP+SSE transport (`sse`) is always legacy.

## Elicitation and sampling

An upstream server asks its client for input in one of two ways: a legacy server sends `elicitation/create`, `sampling/createMessage` or `roots/list` as a JSON-RPC request on the SSE stream of the call; a modern server answers the call with an `InputRequiredResult` (`resultType: "input_required"`, `inputRequests`, `requestState`) and expects the call again with `inputResponses`. The gateway bridges every combination:

| client \ server | legacy server                                                                                                                                                                                                                  | modern server                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| legacy client   | The gateway switches its answer to an SSE stream, sends the request there with its own id (`dr~…`), and POSTs the client's answer upstream.                                                                                    | The gateway asks the client the same way, one request at a time, then retries the call upstream with `inputResponses` and the server's state. |
| modern client   | The gateway holds the upstream call open and answers `input_required` with the server's request under the key `request`; the client's retry, with `inputResponses`, resumes the held call (or gets the next `input_required`). | Passed through. The server's `requestState` is wrapped in the gateway's own.                                                                  |

- **Sealed state.** Every `requestState` a client receives is encrypted with MASTER_KEY and bound to the key, the method, the tool, prompt or resource name and a 10-minute expiry. A retry with another key, another call, or a forged or expired state gets `-32602`. A held call can be resumed once per round.
- **Capabilities.** The gateway only asks what the client declared: modern clients in `clientCapabilities`, legacy clients in `initialize` (kept in the sealed session id). Otherwise an elicitation is answered `{"action": "decline"}` and other requests with an error. Toward legacy servers the gateway declares `elicitation` (form and URL) and `sampling`; toward modern servers it forwards the client's own elicitation, sampling and roots capabilities, so a modern server may answer `-32021` (MissingRequiredClientCapability, `400`), which the client sees.
- **URL elicitation.** A 2025-11-25 server's `-32042` (URL elicitation required) reaches a modern client as an `input_required` URL elicitation whose retry runs the call again; the same mechanism sends a user without a [personal connection](user-connections.md) to "My connections". A modern client without URL elicitation gets `-32021`.
- **Several replicas.** The client's answer (legacy) or retry (modern) may reach another replica. With Valkey each replica subscribes to its own channel (`mcp:relay:<replica>`); the request id or the sealed state names the replica that waits, and the others forward to it. Without Valkey, a single replica is required for interactive calls.
- **Limits.** A held call or a relayed request waits at most 5 minutes for the client, and never longer than the server's `timeoutMs`, which covers the whole upstream call. A call can go through 10 rounds of input. The HTTP+SSE transport shares one stream for all calls, so its server requests cannot be tied to a caller and are refused.

## Spec changes of 2026-07-28

| change                                                                                  | status in the gateway                                                                                                           |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Stateless protocol: no `initialize`, per-request `_meta`, `UnsupportedProtocolVersion`  | Done, for clients and upstream servers; legacy kept through `initialize`.                                                       |
| `server/discover`                                                                       | Done (served, and used to detect a modern upstream).                                                                            |
| No protocol sessions or `Mcp-Session-Id`                                                | Done for modern clients and servers; legacy clients get a self-contained sealed session id.                                     |
| Multi round-trip requests, `resultType`                                                 | Done, with the bridging above.                                                                                                  |
| `ping`, `logging/setLevel`, `notifications/roots/list_changed` removed                  | `ping` refused for modern clients. The gateway never offered logging; per-request `logLevel` is not forwarded.                  |
| `Mcp-Method`, `Mcp-Name`, `x-mcp-header` / `Mcp-Param-*`                                | Done in both directions, Base64 sentinel included.                                                                              |
| `ttlMs` and `cacheScope` on cacheable results                                           | Done (`private`, at most 60 s).                                                                                                 |
| Resource not found `-32602`, error code renumbering (`-32020`, `-32021`, `-32022`)      | Done.                                                                                                                           |
| `elicitationId` and `notifications/elicitation/complete` removed                        | The gateway drops `elicitationId` when it turns a URL elicitation into an input request; notifications are not relayed.         |
| `subscriptions/listen` replaces GET streams and `resources/subscribe`                   | Not implemented: the gateway offers no change notifications (`listChanged: false`), so `subscriptions/listen` is `-32601`.      |
| Tasks moved to the `io.modelcontextprotocol/tasks` extension                            | Not implemented (no extensions are advertised or forwarded).                                                                    |
| SSE resumability removed                                                                | Nothing to do: the gateway never resumed streams.                                                                               |
| Deterministic `tools/list` order                                                        | The order is stable (servers in snapshot order, tools in upstream order) but not sorted.                                        |
| `inputSchema`, `outputSchema` and `structuredContent` loosened                          | Passed through unchanged.                                                                                                       |
| Request-scoped notifications (`notifications/progress`, `notifications/message`)        | Not relayed to the client (as before).                                                                                          |
| Roots, sampling and logging deprecated; HTTP+SSE deprecated                             | Still supported for compatibility.                                                                                              |
| Authorization: `iss` validation (RFC 9207), credentials bound to the issuer             | Done for [per-user connections](user-connections.md).                                                                           |
| Authorization: Client ID Metadata Documents, `application_type` in dynamic registration | Not implemented: DiRouter uses a pre-registered client (the organization's `clientId`) and does no dynamic client registration. |
| OpenTelemetry keys in `_meta`                                                           | Not forwarded: the gateway does not pass a client's `_meta` upstream.                                                           |

## Conformance suite

The official suite is [`@modelcontextprotocol/conformance`](https://github.com/modelcontextprotocol/conformance) (npm package, run with `npx`; it tests clients and servers). It is not a dependency of this repository. Version 0.1.16 was run once against the gateway (card 39.6): it has no 2026-07-28 scenarios yet, every protocol check of what the gateway offers passed, the other failures are fixtures of its reference server or features the gateway does not offer, and the gateway does not validate `Origin`. See [the conformance run](conformance-2026-07-28.md).

## Tests

- `apps/gateway/src/mcp/versions.test.ts`: a client on each supported version connects (`2024-11-05` to `2026-07-28`) and lists tools of a legacy and a modern server; refused modern requests (headers, version, capabilities, `ping`, resource-not-found codes); `x-mcp-header` both ways; a server that asks for elicitation through the gateway, for every client and server era, with a stolen and a forged state refused; sampling, and what a client without the capability gets.
- `apps/gateway/src/mcp/relay.test.ts` (with `INTEGRATION_VALKEY_URL`): two replicas; a held call resumed by a retry that reached the other replica, and a legacy client's answer POSTed to the other replica.
- End to end on the dev stack: `scripts/e2e/sprint-7/38.3.mjs`, with the official MCP client (`@modelcontextprotocol/sdk`) answering elicitation and sampling through the gateway, and a hand-written 2026-07-28 client.
- The fake servers: `POST /mcp/elicit…` (legacy, tools `confirm` and `summarize` ask on the SSE stream) and `POST /mcp-modern/:name` (2026-07-28 only; MRTR `confirm` and `summarize`, `region` with `x-mcp-header`); see [the mock provider](../mock-provider.md).
