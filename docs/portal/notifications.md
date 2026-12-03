# Customer notifications and announcements

Customers are told about changes that affect them, in the portal and on the channels they choose
(card 36.2). The operator can also show an announcement banner on every portal page.

## Events

| Event              | When it is sent                                                                       | Who receives it                                         |
| ------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `price_change`     | The sale price of a public model changed.                                             | Customers with usage of that model in the last 90 days. |
| `deprecation`      | A public model got a retirement date, or a different one.                             | Customers with usage of that model in the last 90 days. |
| `new_model`        | A new public model is offered.                                                        | Every customer.                                         |
| `low_balance`      | The wallet balance is at or below the customer's threshold.                           | That customer.                                          |
| `budget_threshold` | One of the customer's budgets crossed an alert threshold (50%, 80%, 100% by default). | That customer.                                          |

A customer is any organization other than the platform organization. The operator's own requests
never make the platform organization a recipient.

## Channels

Every enabled event is written to the **portal inbox**. In addition, the customer can pick outside
channels per event:

| Channel  | Where it goes                                                                       | Needs                                      |
| -------- | ----------------------------------------------------------------------------------- | ------------------------------------------ |
| Email    | The verified addresses of the organization's owners. An address cannot be typed in. | `SMTP_URL` on the worker.                  |
| Webhook  | A JSON `POST` to the customer's URL, signed when a secret is set.                   | A webhook URL in the settings.             |
| Telegram | A message from the operator's bot to the customer's chat.                           | `NOTIFY_TELEGRAM_BOT_TOKEN` and a chat id. |

Without saved settings every event is on and goes to the inbox only. Turning an event off stops it
entirely, the inbox included.

### Webhook payload

```json
{
  "type": "notification",
  "notification": {
    "id": "ntf_…",
    "type": "price_change",
    "title": "Price change: openai/gpt-4.1",
    "body": "The price of openai/gpt-4.1 has changed.\ninput per million tokens: $2 → $3",
    "data": {
      "model": "openai/gpt-4.1",
      "before": { "inputPerMTok": "2.00000000" },
      "after": { "inputPerMTok": "3.00000000" }
    },
    "createdAt": "2026-12-02T10:00:00.000Z"
  }
}
```

Every delivery carries three headers:

| header                 | content                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `x-dirouter-timestamp` | when this request was made, in seconds since the epoch                                                                   |
| `x-dirouter-delivery`  | the notification's id; a retry of the same notification carries the same id                                              |
| `x-dirouter-signature` | `v1=` and the HMAC-SHA256, in hex, of `<timestamp>.<delivery>.<raw body>` with the secret (absent when no secret is set) |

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
`x-dirouter-signature: sha256=<hmac of the body>`; the scheme above is used by customer notifications and the status page only.

The URL goes through the outbound policy of alert channels: in production it must use HTTPS and
resolve to public addresses only. The request is sent to the address that was checked, so a name
that resolves differently a moment later (DNS rebinding) gets nowhere, and a redirect is a failed
delivery, not followed.

### Telegram

1. The operator creates a bot with BotFather and sets its token as `NOTIFY_TELEGRAM_BOT_TOKEN` for
   the worker and control-api.
2. The customer starts a conversation with the bot (or adds it to a group or channel) and enters
   the chat id in the portal: a number such as `-1001234567890`.

Only a numeric chat id is accepted. A public name (`@channelname`) is refused, because typing a
name does not prove that the channel is yours, and the bot would post one customer's notices into
somebody else's channel. **Limit:** the chat id is not confirmed with a code yet, so a numeric id
is taken as entered. The bot can only write to a chat where it was started or added, and a chat's
numeric id is not public, which keeps this to chats the customer can already see; the operator
should still use a bot that serves these notifications alone.

If the token is not set, the portal shows the Telegram column as unavailable.

## In the portal

**Notifications** (`/app/notifications`) has two parts:

- **Inbox**: the notifications, newest first. Unread ones are bold; mark one read, or all at once.
  The navigation shows the unread count.
- **Notification settings**: one row per event with a checkbox for the inbox and for each channel,
  the webhook URL and signing secret, the Telegram chat id, and the low-balance threshold in USD.
  An empty threshold turns low-balance notices off. The stored secret is never shown again; leave
  the placeholder to keep it.

Saving is refused when an event uses the webhook or Telegram channel but the URL or chat id is
missing.

## How events are detected

The worker's `customer-notifications` job runs every `CUSTOMER_NOTIFY_INTERVAL_MS` (one minute by
default). It compares the database with what was announced before, so a change is found whichever
way it was made: the dashboard, the API or a catalog price sync.

- **Model events.** The job keeps the last announced sale price and retirement date of every
  public model in `model_notice_states`. A different price is a `price_change`, a new retirement
  date is a `deprecation`, and a public model without a row is a `new_model`. The first run only
  records the models that already exist and announces nothing.
- **Sale price** means what the customer sees on the market: cost × the model's sale multiplier,
  or the fixed per-request price. Customer group multipliers are not part of it.
- **Who used a model** is read from the usage rollup (`usage_daily`): any usage of that model in
  the last 90 days.
- **Low balance** is sent once per dip. After a notice, the balance must rise above the threshold
  before another one is sent. Changing the threshold starts over.
- **Budget thresholds** come from the gateway's budget alerts, which the worker records in the
  audit log as `budget.threshold_crossed`.

Each notification is unique per organization and event, so repeating the job never notifies twice.

### Delivery and retries

The inbox row is written first. Outside channels are delivered right after, in the same run. A
channel that fails is tried again on the following runs, up to 5 attempts in total; channels that
succeeded are not sent again. The result of each channel is kept on the notification
(`customer_notifications.deliveries`).

## Announcements

An announcement is a banner at the top of every portal page, for signed-in customers and visitors
alike. On the platform organization, open **Status & SLOs → Portal announcements** in the
dashboard:

1. Enter a title, optionally a text, the severity (`info`, `warning`, `critical`) and optionally
   when to stop showing it.
2. Select **Publish announcement**.

The banner shows up to five announcements that have started and not ended, newest first. A visitor
can close a banner; it stays closed for that browser session. Deleting an announcement removes it
for everyone within 30 seconds (the public answer is cached that long).

## API

Customer endpoints need `org:read` to read and `org:write` to change settings or mark
notifications read (a read-only management token cannot change the inbox); an organization
only sees its own notifications.

| Method and path                              | Purpose                                                     |
| -------------------------------------------- | ----------------------------------------------------------- |
| `GET /orgs/:orgId/notifications`             | Inbox: `unread` count and items. `?unread=true`, `?limit=`. |
| `POST /orgs/:orgId/notifications/:id/read`   | Mark one notification read.                                 |
| `POST /orgs/:orgId/notifications/read-all`   | Mark all read.                                              |
| `GET /orgs/:orgId/notifications/preferences` | Settings, and which channels this deployment can deliver.   |
| `PUT /orgs/:orgId/notifications/preferences` | Change settings; fields left out keep their value.          |
| `GET /portal/announcements`                  | Active announcements. Public, rate limited, cached.         |
| `GET /orgs/:orgId/announcements`             | All announcements (platform organization, `alerts:read`).   |
| `POST /orgs/:orgId/announcements`            | Publish an announcement (`alerts:write`).                   |
| `PATCH /orgs/:orgId/announcements/:id`       | Change an announcement.                                     |
| `DELETE /orgs/:orgId/announcements/:id`      | Delete an announcement.                                     |

## Configuration

| Variable                      | Service             | Purpose                                                      |
| ----------------------------- | ------------------- | ------------------------------------------------------------ |
| `SMTP_URL`, `SMTP_FROM`       | worker              | Email channel.                                               |
| `NOTIFY_TELEGRAM_BOT_TOKEN`   | worker, control-api | Telegram channel. Secret.                                    |
| `PUBLIC_PORTAL_URL`           | worker              | Inbox link added to emails and Telegram messages.            |
| `CUSTOMER_NOTIFY_INTERVAL_MS` | worker              | How often events are detected and delivered (default 60000). |

See the [environment reference](../env-reference.md) for defaults.
