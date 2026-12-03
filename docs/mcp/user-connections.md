# Per-user MCP connections and the token vault

Card 38.1 · code: `apps/control-api/src/mcp/vault.service.ts`, `apps/control-api/src/mcp/connections.controller.ts`, `apps/gateway/src/mcp/vault.ts`, `apps/gateway/src/mcp/gateway.ts` · UI: portal `/app/connections`, dashboard MCP page

With a [shared OAuth credential](gateway.md#oauth-21-upstream-authentication-card-281) every caller reaches an MCP server with the organization's account. A server set to **per-user OAuth** is reached with each user's own account instead: every member connects once, and from then on the gateway calls the server with that member's token, so each user sees only their own data.

## Setting a server up

The server's OAuth credential names the organization's client at the authorization server and sets `perUser`:

```bash
curl -X PATCH …/orgs/$ORG/mcp/servers/$ID -H "Authorization: Bearer $TOKEN" \
  -d '{"oauth":{"grantType":"authorization_code","clientId":"…","clientSecret":"…","scope":"mcp","perUser":true}}'
```

Only the authorization code grant is allowed (`422` otherwise). Register the client's redirect URIs at the authorization server: `https://<dashboard>/mcp` and `https://<portal>/app/connections`. On the dashboard's MCP page, administrators (`mcp:write`) do the same under **Per-user OAuth**, and see and revoke the users' connections of each such server. The shared connection step of card 28.1 is refused for such a server.

## Connecting ("My connections")

Members open **My connections** (portal: `/app/connections`; dashboard: the MCP page) and press **Connect**. The control API follows the MCP authorization spec of 2026-07-28:

1. Discovery from the server URL (RFC 9728 protected resource metadata, then RFC 8414 or OpenID metadata); PKCE S256 is required, and the RFC 8707 `resource` indicator goes on the authorization and token requests.
2. The issuer of the discovered metadata is recorded with the PKCE verifier in the `state` (sealed with MASTER_KEY, bound to the user, the server and the organization, valid for 10 minutes).
3. Back from the authorization server, the page sends `code`, `state` and `iss`. A present `iss` must equal the recorded issuer exactly (RFC 9207); a missing one is refused when the authorization server advertises `authorization_response_iss_parameter_supported`.
4. The code is redeemed and the tokens go to the vault.

| method and path                                           | permission  | what it does                                             |
| --------------------------------------------------------- | ----------- | -------------------------------------------------------- |
| `GET /orgs/:org/mcp/connections`                          | `mcp:read`  | per-user servers and the caller's own connection to each |
| `POST /orgs/:org/mcp/connections/:server/authorize`       | `mcp:read`  | `{redirectUri}` → `{authorizationUrl, state}` (1)        |
| `POST /orgs/:org/mcp/connections/:server/callback`        | `mcp:read`  | `{code, state, iss?}` → the connection                   |
| `DELETE /orgs/:org/mcp/connections/:server`               | `mcp:read`  | revokes the caller's own connection                      |
| `GET /orgs/:org/mcp/servers/:server/connections`          | `mcp:write` | who connected (no tokens)                                |
| `DELETE /orgs/:org/mcp/servers/:server/connections/:user` | `mcp:write` | revokes a user's connection                              |

(1) `redirectUri` must be on the origin of `PUBLIC_DASHBOARD_URL` or `PUBLIC_PORTAL_URL` (scheme, host and port): the authorization code is sent there, so any other address is refused with `422`.

Connecting and revoking are audited (`mcp_connection.connected`, `mcp_connection.revoked`). A personal connection belongs to a person: management tokens cannot connect or disconnect one.

## The token vault

Table `mcp_user_connections` holds one row per (server, user): the access and refresh tokens encrypted with MASTER_KEY (AAD `mcp-user-at:<server>:<user>` and `mcp-user-rt:<server>:<user>`), their expiry, the scope, the issuer, the status and when the connection was last renewed and used.

- **Automatic renewal.** The gateway asks the control API for a valid access token of (server, user) over the internal API (`POST /internal/mcp/user-token`, `INTERNAL_TOKEN`). An access token within 30 seconds of its expiry, or one the server refused (the gateway reports a `401` with the rejected token), is renewed with the refresh token. The renewal runs under a row lock (`SELECT … FOR UPDATE`), so concurrent replicas get the same new token and a rotating authorization server never sees one refresh token twice; a rotated refresh token replaces the old one.
- **Bound to the issuer.** Tokens are only used with the authorization server that issued them. If the server's authorization server changes, or the refresh token is refused (any 4xx answer), the connection becomes `expired` and the user connects again.
- **Revocation.** Revoking deletes the row: from then on the vault has no token for the user. It takes the same row lock as a renewal, so a renewal in flight finishes first and the tokens it rotated to are the ones revoked. The control API also revokes the refresh and access tokens at the authorization server when it publishes a `revocation_endpoint` (RFC 7009, best effort). The gateway keeps an access token in memory for at most 30 seconds, so a revoked connection stops being used within that time.

## Who the caller is

The gateway maps each `/mcp` request to a user:

- by its **key**: the member who created it (`userId` in the snapshot);
- or by a **session token**: `X-DiRouter-User-Token: <access token of a DiRouter session>`. The control API checks it (`POST /internal/mcp/user`: signature, an active session, not a management token, an SSO session only for its own organization) and that the user is a member of the key's organization; an invalid token is `401`. This lets one application key act for several signed-in members.

A key without a user reaches no per-user server: its tools are not listed and calls fail with a message saying so. Upstream clients and the cached lists are kept per user, so one user's tools never show up for another.

The user found this way is the **acting user** everywhere, not only for the connection: tool access policies evaluate `identity.user` and `identity.role` for them, an approval names them (they cannot approve their own call), and the call log records them (`userId` of `mcp_tool_calls`).

A connection belongs to a member. Removing a member from the organization deletes their connections and revokes their tokens at the authorization server (best effort; the audit entry `member.removed` counts them in `mcpConnectionsRevoked`). A connection whose user is no longer a member for any other reason (SCIM deprovisioning, say) is never handed out: the vault deletes it on the next request and the gateway gets "not connected".

A user without a connection gets "URL elicitation required" pointing at My connections (`?connect=<server>`, the portal for customer organizations, the dashboard for the platform organization): `-32042` with `data.elicitations` for 2025-11-25 clients, an `input_required` URL elicitation for 2026-07-28 clients that declared URL elicitation (their retry runs the call again), `-32021` for modern clients that did not, and the message for older clients. See [protocol versions](protocol-versions.md).

## Not covered

- Client ID Metadata Documents and dynamic client registration: the organization registers its client at the authorization server beforehand.
- Step-up authorization (`403 insufficient_scope`): the call fails; the user connects again with the wider scope set on the server.

## Tests

- `apps/control-api/src/mcp/vault.integration.test.ts` (PostgreSQL and Valkey) against the mock's OAuth server: `iss` checked; **two users on one MCP server each see only their own data** (their own tokens, tools and notes); **an expired token is renewed without the user**, once for two concurrent callers, and again after the server refused a token; **revoking removes the token from the vault** (and at the authorization server); session tokens mapped to members; the internal API guarded.
- `apps/gateway/src/mcp/per-user.test.ts`: the same through the gateway (keys of two users, a key without a user, `X-DiRouter-User-Token`), renewal after a `401`, and the URL elicitation for a user without a connection.
- `apps/portal/src/pages/connections.test.tsx` and `apps/dashboard/src/pages/mcp-connections.test.tsx`: the pages.
