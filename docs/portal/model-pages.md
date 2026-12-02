# Public model pages

The portal shows every public model of the platform on pages that open without signing in
(card 36.1): a searchable directory, one page per model with live statistics, a comparison of up
to four models and a cost calculator.

| Page       | Address                           | What it shows                                                                                    |
| ---------- | --------------------------------- | ------------------------------------------------------------------------------------------------ |
| Directory  | `/models`                         | All public models with price, context window, 30-day uptime, latency and speed; search, filters. |
| Model page | `/models/<model name>`            | Price, context, capabilities, provider, live statistics, a bar per day of uptime, calculator.    |
| Comparison | `/compare?models=<a>,<b>,…`       | Up to four models side by side and one calculator for the same workload.                         |
| Sitemap    | `<API>/api/v1/portal/sitemap.xml` | Every public page of the portal, for search engines.                                             |

A model appears here when it belongs to the platform organization, is enabled and is marked
**public** (the same rule as the model market on the portal's home page). The model name contains
a slash, so `openai/gpt-4.1` has the address `/models/openai/gpt-4.1`.

## Where the statistics come from

Every number covers the last 30 days.

| Statistic            | Source                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Uptime               | `provider_health_samples`: the share of the periodic health probes of the model's provider that succeeded.           |
| Latency, p95 latency | The same table: average and 95th percentile of the successful probes, in milliseconds.                               |
| Daily uptime bars    | The same table, grouped by UTC day.                                                                                  |
| Speed                | `usage_daily`: output tokens divided by request time, over the real requests the model served, as tokens per second. |
| Time to first token  | `usage_daily`: average time to the first streamed token of real requests.                                            |

Health probes run per provider, so two models of the same provider share uptime and latency. A
model with no probe samples or no traffic shows "No data" instead of a number. The worker keeps
probe samples for `HEALTH_SAMPLE_RETENTION_DAYS` (30 by default); a shorter retention shortens the
window the page can cover.

The uptime colour is green from 99.5%, amber from 95% and red below.

## Search, filter and sort

`GET /api/v1/portal/models` accepts these query parameters; the directory page sends them as the
visitor types.

| Parameter       | Meaning                                                               |
| --------------- | --------------------------------------------------------------------- |
| `q`             | Text contained in the model name or display name, case-insensitive.   |
| `capabilities`  | Comma-separated capabilities; the model must have all of them.        |
| `provider`      | Provider type, for example `openai`.                                  |
| `maxInputPrice` | Highest input price in USD per million tokens.                        |
| `minContext`    | Smallest context window in tokens.                                    |
| `sort`          | `name` (default), `price`, `context`, `uptime`, `latency` or `speed`. |

Models without a value for the chosen sort come last. The answer also lists every capability and
provider type of the whole catalog, so the filter controls do not shrink while filtering.

The other endpoints are `GET /api/v1/portal/models/detail?slug=<model name>` (one model with its
daily series) and `GET /api/v1/portal/models/compare?slugs=<a>,<b>` (up to four models; unknown
names are left out).

## Cost calculator

The calculator multiplies a workload — requests per month, input and output tokens per request,
and cached input tokens when the model has a cache price — by the list price. For a model priced
per request it multiplies the request count by that price. The arithmetic uses whole units of
1e-8 USD, so small per-token prices stay exact.

The result is an estimate at list price. Customer group multipliers, plans and price tiers are not
applied.

## Prices and display currency

Prices are shown in USD, the currency they are stored in. The pages accept a display currency
(`useDisplayCurrency` in `apps/portal/src/lib/cost.ts`): when it returns a label and a rate, every
price and the calculator's result also show the converted amount under the USD amount. It returns
nothing today, so only USD is shown.

## What is public and what is not

The endpoints need no session. They return the model name, display name, list price, context
window, capabilities, retirement date, the provider's **name and type**, and the statistics above.
They never return provider ids, base URLs, proxies, credentials, upstream model names, sale
multipliers, request counts or anything about an organization.

Each client address may send 120 requests per minute to the public endpoints; more are answered
with `429`. Answers are computed once every 30 seconds per control-api replica and sent with
`Cache-Control: public, max-age=30`, so a proxy or CDN in front of the API may cache them too.

## Search engines

The portal is a client-rendered application. Each public page sets its own title, description and
canonical link, and a model page adds schema.org `Product` data with its prices. The sitemap lists
the home page, the directory, the status page and every model page under `PUBLIC_PORTAL_URL`.

To let crawlers find the sitemap, publish it from the portal's own host, for example with a
`Sitemap:` line in a `robots.txt` you serve there:

```text
Sitemap: https://admin.example.com/api/v1/portal/sitemap.xml
```

A crawler that does not run JavaScript sees only the portal's static title and description.

## Load time

The acceptance criterion is that the page opens without signing in and loads in under 2 seconds.
The integration test `apps/control-api/src/portal/public-models.integration.test.ts` measures the
API behind the page with 202 public models and 216 000 probe samples (five providers probed once a
minute for 30 days) in PostgreSQL:

| Request                 | Measured |
| ----------------------- | -------- |
| Directory, cache empty  | 87 ms    |
| Model page, cache empty | 120 ms   |
| Directory, cached       | 4 ms     |

The measurement was taken on a developer machine with a local database; it covers the API and not
the download of the portal's JavaScript. The test fails if an uncached answer takes 2 seconds or
more.
