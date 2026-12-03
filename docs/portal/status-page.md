# Status page and SLOs

DiRouter publishes a public status page on the portal and lets every organization define
availability objectives (SLOs) for its providers (card 36.6).

| Part                   | Where                             | Who                                   |
| ---------------------- | --------------------------------- | ------------------------------------- |
| Public status page     | Portal, `/status`                 | Anyone, without signing in            |
| RSS feed of incidents  | `<API>/api/v1/portal/status/rss`  | Anyone                                |
| Webhook subscription   | Portal, `/status` → **Subscribe** | Anyone                                |
| Incidents              | Dashboard, **Status & SLOs**      | Operator (platform organization)      |
| SLOs and error budgets | Dashboard, **Status & SLOs**      | Every organization, its own providers |

## What the status page shows

The page lists every enabled provider of the platform organization that serves at least one public
model, and those models. For each it shows the current state, the uptime and latency of the last
30 days, and one bar per day. It refreshes every 30 seconds.

All of it is computed from `provider_health_samples`, the results of the periodic health probes
(the `healthProbe` gateway setting, off by default; see [routing](../concepts/routing.md)). Nobody has to write an incident for an outage to
appear: when a provider's probes start failing, the page shows it.

### How the state is decided

The state looks at the probes of the last 15 minutes, per credential.

| State       | Rule                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------- |
| Operational | At least 90% of the recent probes succeeded.                                                 |
| Degraded    | Fewer than 90% succeeded, or the only recent probe failed.                                   |
| Outage      | The last three probes in a row failed, or none of two or more recent probes succeeded.       |
| Unknown     | No probe in the last 15 minutes (probing is off, or its interval is longer than 15 minutes). |

A provider is probed once per credential and serves requests as long as one credential works, so a
provider takes the **best** state among its credentials. A model has the state of its provider.
For a provider that is degraded or down, "since" is the time of the first failed probe after the
last successful one.

The headline of the page is the worst of everything on it:

| Headline          | When                                                                        |
| ----------------- | --------------------------------------------------------------------------- |
| Outage            | A provider is down, or an active incident has impact `major` or `critical`. |
| Degraded          | A provider is degraded, or an active incident has impact `minor`.           |
| Under maintenance | An active incident has impact `maintenance` and nothing above applies.      |
| Operational       | None of the above.                                                          |

Uptime is the share of all probe samples that succeeded, the same definition as the model pages
and the dashboard's uptime report. With several credentials, a failing credential lowers the
uptime percentage even while the provider's state stays operational.

## Incidents

An incident is the operator's own account of a problem or a maintenance window. On the platform
organization, open **Status & SLOs** in the dashboard:

1. Enter a title, the impact (`minor`, `major`, `critical` or `maintenance`) and the first public
   message. Optionally name the affected providers (by slug) and models.
2. Select **Open incident**. It appears on the status page at once.
3. Post an update whenever there is news: pick the new status (`investigating`, `identified`,
   `monitoring`, `resolved`) and write the message. `resolved` closes the incident; any other
   status reopens it.

Active incidents are shown at the top of the status page; resolved ones stay in the list for 30
days. Every change is recorded in the audit log. Deleting an incident removes it from the page and
is not announced to subscribers.

Reading incidents needs the `alerts:read` permission and writing needs `alerts:write`. The
endpoints exist only on the platform organization.

| Method and path                                  | Purpose                                          |
| ------------------------------------------------ | ------------------------------------------------ |
| `GET /orgs/:orgId/status/incidents`              | List incidents with their updates.               |
| `POST /orgs/:orgId/status/incidents`             | Open an incident.                                |
| `PATCH /orgs/:orgId/status/incidents/:id`        | Correct the title, impact or affected names.     |
| `POST /orgs/:orgId/status/incidents/:id/updates` | Add an update and move the incident's status.    |
| `DELETE /orgs/:orgId/status/incidents/:id`       | Delete the incident.                             |
| `GET /orgs/:orgId/status/subscriptions`          | List subscribed webhooks, without their secrets. |
| `DELETE /orgs/:orgId/status/subscriptions/:id`   | Remove a webhook.                                |

## Subscribing

### RSS

`GET /api/v1/portal/status/rss` is an RSS 2.0 feed with one item per incident update, newest
first, limited to the last 50.

### Webhook

A visitor enters a URL on the status page, or calls the API:

```bash
curl -X POST https://admin.example.com/api/v1/portal/status/subscriptions \
  -H 'content-type: application/json' \
  -d '{"url":"https://hooks.example.com/dirouter-status"}'
```

The answer contains a `secret` and an `unsubscribeToken`. Both are shown only once.

Every new incident and every update is sent to the URL as a `POST` with this body:

```json
{
  "type": "incident.updated",
  "sentAt": "2026-12-02T10:15:00.000Z",
  "incident": {
    "id": "inc_…",
    "title": "Elevated errors on Alpha",
    "status": "resolved",
    "impact": "major",
    "providers": ["alpha"],
    "models": [],
    "startedAt": "2026-12-02T09:56:00.000Z",
    "resolvedAt": "2026-12-02T10:15:00.000Z",
    "updates": [{ "id": "inu_…", "status": "resolved", "message": "…", "createdAt": "…" }]
  }
}
```

`type` is `incident.created` or `incident.updated`. Verify the request before trusting it.

Every delivery carries three headers:

| header                 | content                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `x-dirouter-timestamp` | when this request was made, in seconds since the epoch                                    |
| `x-dirouter-delivery`  | an id of this change of the incident (`dlv_…`)                                            |
| `x-dirouter-signature` | `v1=` and the HMAC-SHA256, in hex, of `<timestamp>.<delivery>.<raw body>` with the secret |

To verify a request:

1. Compute the HMAC over the **raw** body exactly as received (before any JSON parsing), joined to
   the two header values with dots, and compare it with the header in constant time.
2. Refuse a timestamp more than five minutes away from your clock.
3. Refuse a delivery id you have already handled (keep the ids of the last few minutes).

The time and the id are part of what is signed, so a request somebody captured cannot be sent
again later, or under another id.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(headers, rawBody, secret) {
  const timestamp = headers['x-dirouter-timestamp'];
  const delivery = headers['x-dirouter-delivery'];
  const expected = `v1=${createHmac('sha256', secret)
    .update(`${timestamp}.${delivery}.${rawBody}`)
    .digest('hex')}`;
  const given = Buffer.from(headers['x-dirouter-signature'] ?? '');
  const signed = given.length === expected.length && timingSafeEqual(given, Buffer.from(expected));
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300;
  return signed && fresh; // then check that `delivery` was not seen before
}
```

The alert channels of the operator ([alerts](../alerts.md)) keep their older header,
`x-dirouter-signature: sha256=<hmac of the body>`; the scheme above is used by the status page and customer notifications only.

To unsubscribe, send the token:

```bash
curl -X POST https://admin.example.com/api/v1/portal/status/unsubscribe \
  -H 'content-type: application/json' -d '{"token":"<unsubscribeToken>"}'
```

Rules that protect the server and the receivers:

- The URL goes through the same outbound policy as alert channels: in production it must use
  HTTPS and resolve only to public addresses. Every delivery checks again and connects to the
  address it checked, so a name that resolves differently a moment later (DNS rebinding) gets
  nowhere; a redirect is a failed delivery, not followed.
- One client address may create 5 subscriptions per hour (counted before the host is looked up);
  there can be at most 1000, and at most 3 for one host.
- A URL is stored in one spelling: scheme and host in lower case, no default port, no fragment;
  path and query as they were sent. The answer shows the stored form.
- A URL can be subscribed once. Subscribing it again, in any spelling, is refused, so nobody can
  replace another subscriber's secret.
- A delivery is tried once, with a 10-second timeout. After 10 failed deliveries in a row the
  webhook is disabled; the operator sees it in **Subscribed webhooks** and can remove it.

Webhooks carry incidents only. An outage that the page detects from the probes is not pushed to
subscribers until the operator opens an incident for it.

## SLOs and error budgets

An SLO is an availability target for one provider, or for all providers of the organization
together, over a window of 1 to 90 days. Create it in **Status & SLOs**: a name, the provider, the
target in percent and the window.

The error budget is what the target allows to fail:

- The budget is `(100% − target)` of the window's probes. A 99.9% target over 30 days allows 0.1%
  of the probes to fail, which corresponds to 43.2 minutes of downtime.
- Every failed probe spends budget. **Error budget left** is the unspent share; it goes negative
  once the objective is missed.
- **Burn rate** is how fast the budget is being spent: 1 spends exactly the whole budget over the
  window, 2 spends it in half the window.

| Status        | Meaning                                   |
| ------------- | ----------------------------------------- |
| Within budget | At least 25% of the budget is left.       |
| At risk       | Less than 25% is left.                    |
| Exhausted     | Nothing is left; the objective is missed. |
| No data       | No probe samples in the window.           |

Probe samples are kept for `HEALTH_SAMPLE_RETENTION_DAYS` (30 by default). A window longer than
the retention only sees the samples that still exist; raise the retention before using a 90-day
window.

SLOs need `alerts:read` to view and `alerts:write` to change, and an organization only sees its
own.

| Method and path                | Purpose                                                              |
| ------------------------------ | -------------------------------------------------------------------- |
| `GET /orgs/:orgId/slos`        | List SLOs with their current error budgets.                          |
| `POST /orgs/:orgId/slos`       | Create an SLO (`name`, `providerId`, `targetPercent`, `windowDays`). |
| `PATCH /orgs/:orgId/slos/:id`  | Change an SLO.                                                       |
| `DELETE /orgs/:orgId/slos/:id` | Delete an SLO.                                                       |

## What is public and what is not

`GET /api/v1/portal/status` returns provider **slugs and names**, public model names, states,
uptime, latency, daily uptime and incidents. It never returns provider ids, base URLs,
credentials, private models, or the providers of any organization other than the platform's.

The public endpoints share the limits of the public model pages: 120 requests per minute per
client address, and answers cached for 30 seconds (`Cache-Control: public, max-age=30`). A new
incident or update clears the cache of the replica that received it at once; other replicas follow
within 30 seconds.
