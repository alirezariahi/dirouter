# Provisioning API: create keys for your own users

Code: `apps/control-api/src/provisioning` · tests: `provisioning.integration.test.ts`, `apps/gateway/src/gateway.test.ts` (a management key on `/v1`), `apps/portal/src/signin.test.tsx` · card 36.3

If you build a product on DiRouter, your backend can give each of your users an API key of their own, with rate limits and a budget, and can read your balance and usage. It does this with a **management key**.

|                      | API key                              | Management key                                       |
| -------------------- | ------------------------------------ | ---------------------------------------------------- |
| Looks like           | `dr-…`                               | `drm_…`                                              |
| Used on              | the gateway (`/v1/chat/completions`) | the control API (`/api/v1/provisioning/...`)         |
| Can send model calls | yes                                  | **no**: the gateway answers `403`                    |
| Can manage keys      | no                                   | yes, in its own organization only                    |
| Created              | in the portal, or with this API      | in the portal by a person, never by a management key |

## Create a management key

In the portal open **Keys → Management keys**, name the key and create it. The key is shown **once**; store it like a password. Revoke it there at any time: its next request is refused.

The portal calls these routes (a signed-in owner or admin, never a management key):

| route                                     | description                                                                                                                                                      |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /orgs/:orgId/management-keys`        | the management keys that still work, without their secrets                                                                                                       |
| `POST /orgs/:orgId/management-keys`       | `{name, expiresInDays?, allowedIps?}`: `expiresInDays` 1 to 730 (default: no expiry); `allowedIps` addresses or CIDR ranges. The answer has the secret in `key`. |
| `DELETE /orgs/:orgId/management-keys/:id` | revokes the key and removes its service account                                                                                                                  |

An organization can have 20 management keys. The person who creates one must have a verified email address or mobile number.

## Endpoints

Base address: `https://admin.<your-domain>/api/v1`. Send the management key as `Authorization: Bearer drm_…`. The key names the organization, so the paths carry no organization id.

| route                           | description                                                                                           |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `POST /provisioning/keys`       | creates an API key. The answer contains the secret in `key`, **only this once**.                      |
| `GET /provisioning/keys`        | lists active keys; `?includeInactive=true` adds revoked and expired ones; `?projectId=` filters.      |
| `GET /provisioning/keys/:id`    | one key, without its secret                                                                           |
| `PATCH /provisioning/keys/:id`  | changes name, limits, expiry or budgets; only the fields you send change                              |
| `DELETE /provisioning/keys/:id` | revokes the key; the answer is the key with `state: "revoked"`                                        |
| `GET /provisioning/balance`     | `{currency, prepaid, balanceUsd, heldUsd, availableUsd}`                                              |
| `GET /provisioning/usage`       | `?from=YYYY-MM-DD&to=YYYY-MM-DD` (default: the last 30 days): totals and usage per day, model and key |

### Key fields

`POST` needs only `name`. All other fields are optional and are the same as for a key made in the dashboard ([control-api/keys.md](../control-api/keys.md)):

| field                                 | meaning                                                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                | your label, for example your user's id                                                                                                                                                          |
| `budgets`                             | up to four of `{period, limitUsd?, limitTokens?}`; `period` is `daily`, `weekly`, `monthly` or `yearly`. A key over its budget gets `429 budget_exceeded` on the gateway until the period ends. |
| `rpm`, `tpm`, `inputTpm`, `outputTpm` | requests and tokens per minute                                                                                                                                                                  |
| `maxConcurrency`                      | requests in flight at once                                                                                                                                                                      |
| `allowedModels`                       | model names the key may call; empty means all                                                                                                                                                   |
| `ipAllowlist`                         | addresses or CIDR ranges the key may be used from                                                                                                                                               |
| `expiresAt`                           | ISO date-time after which the key stops working                                                                                                                                                 |
| `tags`, `costCenter`                  | labels on every request of the key, for your own reports                                                                                                                                        |
| `projectId`                           | the project of the key; default: the organization's `default` project                                                                                                                           |

A budget of an existing key is replaced as a whole: `PATCH` with `budgets: []` removes it.

### Errors

Errors are `application/problem+json` with a `code`:

| status | code                | when                                                                                                                                                   |
| ------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 401    | `unauthenticated`   | no management key, or one that is unknown, expired or revoked                                                                                          |
| 403    | `forbidden`         | the request comes from an address outside the key's `allowedIps`, or asks for a privilege only an owner can grant (`mcpAdmin`, `passthroughProviders`) |
| 404    | `not_found`         | the key (or project) does not exist in your organization                                                                                               |
| 422    | `validation_failed` | a field has a wrong value                                                                                                                              |

`PATCH` answers `202` with a `changeRequest` when your organization requires a second person to approve budget changes.

## Sample code

### curl

```bash
export DIROUTER_API=https://admin.example.com/api/v1
export DIROUTER_MANAGEMENT_KEY=drm_...

# A key for user 1001: 60 requests a minute and 25 USD a month.
curl -sS -X POST "$DIROUTER_API/provisioning/keys" \
  -H "Authorization: Bearer $DIROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"user-1001","rpm":60,"budgets":[{"period":"monthly","limitUsd":"25"}]}'

# Raise the budget, then revoke the key.
curl -sS -X PATCH "$DIROUTER_API/provisioning/keys/key_123" \
  -H "Authorization: Bearer $DIROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"budgets":[{"period":"monthly","limitUsd":"40"}]}'
curl -sS -X DELETE "$DIROUTER_API/provisioning/keys/key_123" \
  -H "Authorization: Bearer $DIROUTER_MANAGEMENT_KEY"

curl -sS "$DIROUTER_API/provisioning/balance" -H "Authorization: Bearer $DIROUTER_MANAGEMENT_KEY"
curl -sS "$DIROUTER_API/provisioning/usage?from=2026-12-01&to=2027-01-01" \
  -H "Authorization: Bearer $DIROUTER_MANAGEMENT_KEY"
```

### Python

```python
import os
import requests

API = os.environ["DIROUTER_API"]  # https://admin.example.com/api/v1
session = requests.Session()
session.headers["Authorization"] = f"Bearer {os.environ['DIROUTER_MANAGEMENT_KEY']}"


def create_user_key(user_id: str, monthly_usd: str) -> dict:
    response = session.post(
        f"{API}/provisioning/keys",
        json={
            "name": f"user-{user_id}",
            "rpm": 60,
            "budgets": [{"period": "monthly", "limitUsd": monthly_usd}],
        },
        timeout=30,
    )
    response.raise_for_status()
    return response.json()  # store ["id"]; hand ["key"] to the user, it is not shown again


def revoke_user_key(key_id: str) -> None:
    session.delete(f"{API}/provisioning/keys/{key_id}", timeout=30).raise_for_status()


key = create_user_key("1001", "25")
print(key["id"], key["key"])
print(session.get(f"{API}/provisioning/balance", timeout=30).json()["availableUsd"])
revoke_user_key(key["id"])
```

### Node.js

```js
const API = process.env.DIROUTER_API; // https://admin.example.com/api/v1
const headers = {
  authorization: `Bearer ${process.env.DIROUTER_MANAGEMENT_KEY}`,
  'content-type': 'application/json',
};

async function call(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

const key = await call('POST', '/provisioning/keys', {
  name: 'user-1001',
  rpm: 60,
  budgets: [{ period: 'monthly', limitUsd: '25' }],
});
console.log(key.id, key.key); // the secret is in this answer only

const usage = await call('GET', '/provisioning/usage');
console.log(usage.totals, usage.byKey);

await call('DELETE', `/provisioning/keys/${key.id}`);
```

The user then calls the gateway with the key your backend handed out:

```bash
curl -sS https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer dr-..." -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'
```

## What a management key can and cannot do

- **Its own organization only.** The key carries its organization. A key, project or route of another organization answers `404`, as if it did not exist.
- **A fixed set of permissions.** A management key is a management token ([rbac.md](../rbac.md)) with exactly the scopes `keys:read`, `keys:write`, `projects:read`, `usage:read` and `billing:read`, issued for a service account of its own with the role MEMBER. It cannot invite members, change settings, top up or read the audit log, and it cannot create, list or revoke management keys.
- **No model requests.** It is not an API key. The gateway refuses any `drm_…` credential on every endpoint with `403` and the message that an API key must be used.
- **Stored as a hash.** Only the SHA-256 of a management key is stored; the portal shows its first 12 characters.
- **Audited.** Every change made with a management key is in the audit log (`management_token.used`, `key.created`, `key.updated`, `key.revoked`) with the key's service account as the actor.
- **Takes effect quickly.** A new or revoked API key reaches the gateway with its next configuration snapshot. A revoked management key is refused on its very next request.
