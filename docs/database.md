# Database

Code: `packages/db` (Prisma 6, PostgreSQL 17) · cards 3.1 and 3.2

## Models

| Domain              | Model (table)                                                                                                                                                        | Note                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Identity and access | `Organization` (organizations), `User` (users), `Membership` (memberships, role), `Invitation`, `RefreshToken`, `EmailVerification` (email_verifications, card 23.4) | soft-delete for organization and user                             |
| Structure           | `Team` (teams), `Project` (projects)                                                                                                                                 | a project is optionally under a team (SetNull)                    |
| Virtual key         | `ApiKey` (api_keys): prefix, hash, allowedModels, ipAllowlist, expiresAt, status                                                                                     | `rotatedTo` for key rotation                                      |
| Provider            | `Provider` (providers): type, baseUrl, proxyUrl, timeouts; `Credential` (credentials): secretEnc, keyVersion, weight, status, cooldownUntil                          | the secret is always encrypted (AES-256-GCM, AAD = credential ID) |
| Catalog             | `Model` (models): contextWindow and prices; `ModelAlias`; `Combo` and `ComboTarget` (order, weight)                                                                  | prices are `Decimal(18,8)`                                        |
| Limits              | `Budget`, `RateLimitPolicy`                                                                                                                                          | at the key, project, or team level                                |
| Usage               | `RequestLog` (request_log, monthly partition), `UsageLedger`, `UsageHourly`, `UsageDaily`                                                                            | no FK on request_log (high volume and partitioning)               |
| Config and audit    | `ConfigVersion` (config_versions), `AuditLog` (audit_logs)                                                                                                           | versioned snapshot of the gateway                                 |

Portal sign-in (card 36.4) adds `PhoneOtp` (phone_otps: SMS one-time codes, stored as a hash), `PhoneWelcomeGrant` (phone_welcome_grants: the welcome credit of a mobile number, keyed by the number's hash and kept when the account is deleted) and `UserIdentity` (user_identities: the Google, GitHub or Telegram account of a user), and the columns `phone` and `phone_verified_at` on `User`.

The provisioning API (card 36.3) adds the column `kind` to `ManagementToken`: `management` for a token issued in the dashboard, `provisioning` for a customer's management key from the portal.

## ER diagram

Only the main fields and relationships are shown for readability. This diagram was generated from `schema.prisma` by a script; regenerate it after schema changes.

```mermaid
erDiagram
  Organization {
    string id PK
    string name
    string slug UK
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  User {
    string id PK
    string email UK
    string name
    string passwordHash
    bool isActive
    datetime lastLoginAt
    datetime emailVerifiedAt
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  Membership {
    string id PK
    string userId FK
    string organizationId FK
    enum role
    datetime createdAt
  }
  EmailVerification {
    string id PK
    string userId FK
    string tokenHash UK
    datetime expiresAt
    datetime usedAt
    datetime createdAt
  }
  PhoneOtp {
    string id PK
    string phone
    string phoneHash
    string purpose
    string userId
    string codeHash
    int attempts
    datetime expiresAt
    datetime usedAt
    datetime createdAt
  }
  PhoneWelcomeGrant {
    string phoneHash PK
    string organizationId
    datetime createdAt
  }
  UserIdentity {
    string id PK
    string userId FK
    string provider
    string subject
    datetime createdAt
  }
  Invitation {
    string id PK
    string organizationId FK
    string email
    enum role
    string tokenHash UK
    string invitedById FK
    datetime expiresAt
    datetime acceptedAt
    datetime revokedAt
    datetime createdAt
  }
  RefreshToken {
    string id PK
    string userId FK
    string familyId FK
    string tokenHash UK
    datetime expiresAt
    datetime usedAt
    datetime revokedAt
    string userAgent
    string ip
    datetime createdAt
  }
  Team {
    string id PK
    string organizationId FK
    string name
    string slug
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  Project {
    string id PK
    string organizationId FK
    string teamId FK
    string name
    string slug
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  ApiKey {
    string id PK
    string organizationId FK
    string projectId FK
    string name
    string prefix UK
    string hash UK
    enum status
    string allowedModels
    string ipAllowlist
    int rpm
    int tpm
    int maxConcurrency
    datetime expiresAt
    datetime revokedAt
    string rotatedToId FK
    datetime lastUsedAt
    string createdById FK
    datetime createdAt
    datetime updatedAt
  }
  Provider {
    string id PK
    string organizationId FK
    string slug
    string name
    enum type
    string baseUrl
    bool enabled
    string proxyUrl
    json timeouts
    json options
    int maxConcurrency
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  Credential {
    string id PK
    string providerId FK
    string name
    string secretEnc
    int keyVersion
    string last4
    int weight
    enum status
    datetime cooldownUntil
    json headers
    datetime createdAt
    datetime updatedAt
  }
  Model {
    string id PK
    string organizationId FK
    string providerId FK
    string slug
    string upstreamModel
    string displayName
    bool enabled
    int contextWindow
    int maxOutputTokens
    decimal inputPrice
    decimal outputPrice
    decimal cacheReadPrice
    decimal cacheWritePrice
    decimal reasoningPrice
    json capabilities
    string catalogKey
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  ModelAlias {
    string id PK
    string organizationId FK
    string slug
    string modelId FK
    string comboId FK
    datetime createdAt
    datetime updatedAt
  }
  Combo {
    string id PK
    string organizationId FK
    string slug
    enum strategy
    string fallbackOn
    int retryMaxAttempts
    json timeouts
    datetime createdAt
    datetime updatedAt
    datetime deletedAt
  }
  ComboTarget {
    string id PK
    string comboId FK
    string modelId FK
    int order
    int weight
  }
  Budget {
    string id PK
    string organizationId FK
    enum scope
    string scopeId FK
    enum period
    decimal limitUsd
    bigint limitTokens
    int alertThresholds
    datetime createdAt
    datetime updatedAt
  }
  RateLimitPolicy {
    string id PK
    string organizationId FK
    enum scope
    string scopeId FK
    int rpm
    int tpm
    int maxConcurrency
    datetime createdAt
    datetime updatedAt
  }
  RequestLog {
    string id
    datetime createdAt
    string organizationId FK
    string teamId FK
    string projectId FK
    string apiKeyId FK
    string endUser
    string inboundApi
    string requestedModel
    string modelId FK
    string providerId FK
    string credentialId FK
    bool stream
    string status
    int httpStatus
    string errorCode
    int inputTokens
    int outputTokens
    int cacheReadTokens
    int cacheWriteTokens
    int reasoningTokens
    decimal costUsd
    bool usageEstimated
    int latencyMs
    int ttftMs
    json attempts
    int configVersion
    string gatewayInstance
  }
  UsageLedger {
    string id PK
    string requestId FK
    string organizationId FK
    string teamId FK
    string projectId FK
    string apiKeyId FK
    decimal costUsd
    int tokens
    datetime occurredAt
    datetime createdAt
  }
  UsageHourly {
    datetime bucket
    string organizationId FK
    string projectId FK
    string apiKeyId FK
    string modelSlug
    string providerId FK
    string teamId FK
    int requests
    int errors
    bigint inputTokens
    bigint outputTokens
    bigint cacheReadTokens
    decimal costUsd
    bigint latencyMsSum
    bigint ttftMsSum
    int ttftCount
    int latencyHist
  }
  UsageDaily {
    datetime bucket
    string organizationId FK
    string projectId FK
    string apiKeyId FK
    string modelSlug
    string providerId FK
    string teamId FK
    int requests
    int errors
    bigint inputTokens
    bigint outputTokens
    bigint cacheReadTokens
    decimal costUsd
    bigint latencyMsSum
    bigint ttftMsSum
    int ttftCount
    int latencyHist
  }
  ConfigVersion {
    int version PK
    string checksum
    json snapshot
    string reason
    datetime createdAt
  }
  AuditLog {
    string id PK
    string organizationId FK
    string actorUserId FK
    string action
    string targetType
    string targetId FK
    json diff
    string ip
    datetime createdAt
  }
  User ||--o{ Membership : "user (Cascade)"
  Organization ||--o{ Membership : "organization (Cascade)"
  Organization ||--o{ Invitation : "organization (Cascade)"
  User ||--o{ Invitation : "invitedBy (Cascade)"
  User ||--o{ RefreshToken : "user (Cascade)"
  User ||--o{ EmailVerification : "user (Cascade)"
  User ||--o{ UserIdentity : "user (Cascade)"
  Organization ||--o{ Team : "organization (Cascade)"
  Organization ||--o{ Project : "organization (Cascade)"
  Team |o--o{ Project : "team (SetNull)"
  Organization ||--o{ ApiKey : "organization (Cascade)"
  Project ||--o{ ApiKey : "project (Cascade)"
  User |o--o{ ApiKey : "createdBy (SetNull)"
  ApiKey |o--o{ ApiKey : "rotatedTo (SetNull)"
  Organization ||--o{ Provider : "organization (Cascade)"
  Provider ||--o{ Credential : "provider (Cascade)"
  Organization ||--o{ Model : "organization (Cascade)"
  Provider ||--o{ Model : "provider (Cascade)"
  Organization ||--o{ ModelAlias : "organization (Cascade)"
  Model |o--o{ ModelAlias : "model (Cascade)"
  Combo |o--o{ ModelAlias : "combo (Cascade)"
  Organization ||--o{ Combo : "organization (Cascade)"
  Combo ||--o{ ComboTarget : "combo (Cascade)"
  Model ||--o{ ComboTarget : "model (Cascade)"
  Organization ||--o{ Budget : "organization (Cascade)"
  Organization ||--o{ RateLimitPolicy : "organization (Cascade)"
  Organization ||--o{ UsageLedger : "organization (Cascade)"
  Organization ||--o{ AuditLog : "organization (Cascade)"
  User |o--o{ AuditLog : "actor (SetNull)"
```

## Deletion policy

- **soft-delete** (`deleted_at`): Organization, User, Team, Project, Provider, Model, and Combo. These are referenced by logs and reports, so history must not be lost. Deletion through the API only sets `deleted_at`, and the snapshot does not include deleted items.
- **Cascade**: the direct dependents of an organization (memberships, invitations, keys, providers, credentials, models, aliases, combos, budgets, rate limits, ledger, and audit). These are removed only when the organization is actually deleted.
- **SetNull**: `Project.teamId`, `ApiKey.createdBy`, `ApiKey.rotatedTo`, and `AuditLog.actor`. Deleting a user or team keeps the dependent record.
- All foreign keys have indexes (Postgres does not create indexes automatically).

## Partitioning `request_log`

- A native **monthly partition** on `created_at` (UTC). The primary key is `(id, created_at)` because Postgres requires the partition key in the PK. `id` is the request ID, and a duplicate event is skipped with `ON CONFLICT DO NOTHING`.
- Partitions are in a separate `partitions` schema (`partitions.request_log_YYYY_MM`) so that `prisma migrate` does not detect them as drift.
- The `request_log_default` partition prevents insert failures, even when a month's partition has not been created for any reason.
- Indexes are defined on the parent table and inherited by all partitions: `(project_id, created_at)`, `(api_key_id, created_at)`, `(organization_id, created_at)`, and `(status)`.
- **Automatic creation**: the worker runs the `partitions` job every hour, i.e. `dirouter_ensure_request_log_partitions(3)`, which creates the current month and the three following months. It runs with an advisory lock and only on one replica. The migration also calls it once.

## Retention

- `REQUEST_LOG_RETENTION_MONTHS` (default 3): the `retention` job calls the function `dirouter_drop_request_log_partitions(n)` every day at 03:17 UTC. This function `DROP`s the partitions that are entirely older than n months (the current month is not counted).
- Dropping a partition is instant and, unlike `DELETE`, does not bloat the table.
- `usage_hourly`, `usage_daily`, and `usage_ledger` are not deleted. The dashboard and budgets read from these, so old reports remain correct after the raw logs are deleted.

## Request bodies (`request_bodies`)

Stored request and answer bodies (card 24.1, [request bodies](concepts/request-bodies.md)) live in their own table, apart from `request_log`:

- **Daily** native partitions on `created_at` (UTC) in the `partitions` schema (`partitions.request_bodies_YYYY_MM_DD`), plus `request_bodies_default`. The primary key is `(request_id, created_at)`; `created_at` equals the `request_log` row's, and a duplicate is skipped with `ON CONFLICT DO NOTHING`. No foreign keys.
- The worker job `body-partitions` (hourly, advisory lock) calls `dirouter_ensure_request_body_partitions(3)`: today and the next three days. A day whose rows already sit in the default partition is skipped with a notice.
- The worker job `body-retention` (daily at 03:27 UTC) calls `dirouter_drop_request_body_partitions(REQUEST_BODY_RETENTION_DAYS)` (default 7): whole days older than that are dropped and the default partition is trimmed to the same cutoff. This runs on its own clock, independent of `REQUEST_LOG_RETENTION_MONTHS`.
- `body_capture_settings` holds the explicit capture level per `(organization_id, scope, scope_id)`; no row means inherit.

## Aggregate tables

`usage_hourly` and `usage_daily` with the key `(bucket, organization_id, project_id, api_key_id, model_slug, provider_id)`:

- `model_slug` is the model the client requested (a model, an alias, or a combo). An empty `provider_id` means no provider responded.
- requests, errors (any status other than success), tokens, `cost_usd`, and the sums of latency and ttft (for averages).
- `latency_hist` is a 10-bucket histogram with the boundaries 100, 250, 500, 1000, 2500, 5000, 10000, 30000, and 60000 milliseconds, plus an overflow bucket, for approximate p50/p95/p99.

Rollup (migration `usage_rollups`):

- `dirouter_rollup_hour(ts)` recalculates one hour **completely from scratch** from request_log. `dirouter_rollup_day(date)` calculates the day from the hourly rows (the histogram with the aggregate `dirouter_int_array_sum`).
- After writing each batch, the worker puts the changed hours into the set `dirouter:rollup:dirty-hours` on Valkey. The `rollup` job (every 30 seconds) takes them with `SPOP`, together with the current and previous hour, and rebuilds the related hours and days.
- Because the calculation is idempotent, a late event (for example a replay after a Valkey outage) or a repeated run does not double the numbers.

## Performance (10 million rows)

Test (2026-11-07) on PostgreSQL 17 in a separate container on Docker Desktop, with default settings:

- 10,000,000 `request_log` rows over the last 30 days: 1 organization, 5 teams, 20 projects, 200 keys, 10 models, and 5 providers. Their aggregation produced 6,200 `usage_daily` rows.

| Dashboard query (30 days, `EXPLAIN ANALYZE`)     | Source                            | Time      |
| ------------------------------------------------ | --------------------------------- | --------- |
| Daily series: requests, errors, tokens, and cost | `usage_daily`                     | **2.2ms** |
| Top 10 models with average latency               | `usage_daily`                     | **3.6ms** |
| The same daily series                            | raw `request_log`, for comparison | 4,950ms   |

So the dashboard always reads from the aggregate tables. request_log is only for the Request Log Explorer, with a time-range filter and the `(project_id, created_at)` and `(api_key_id, created_at)` indexes.

Test script: insertion with `generate_series`, rollup with `INSERT … SELECT … GROUP BY`, and `EXPLAIN (ANALYZE)` on the same queries (in the history of card 3.2).

## Commands

```bash
pnpm --filter @dirouter/db exec prisma migrate dev      # new migration in dev
make migrate                                            # migrate deploy in compose
INTEGRATION_DATABASE_URL=… INTEGRATION_VALKEY_URL=… pnpm --filter @dirouter/worker test:integration
```
