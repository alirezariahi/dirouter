# Cache control and purge

> Code: `apps/gateway/src/{cache-control,cache,cache-purge-sync}.ts`, `packages/shared/src/cache-purge.ts`, `apps/control-api/src/cache-control/`, dashboard page `/cache` (card 43.1). Builds on the exact cache described in [caching](../concepts/caching.md).

A client decides per request how the exact response cache treats it, and an organization caps how long answers are kept and purges them when they go stale.

## Request headers

| Header                                                       | Effect                                                                                                                                                                                                                  |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x-dirouter-cache: bypass` or `cache-control: no-cache`      | Neither read nor write the cache (unchanged behaviour).                                                                                                                                                                 |
| `x-dirouter-cache: refresh` or `x-dirouter-cache-refresh: 1` | Skip the lookup, call the provider, and store the fresh answer in place of the old entry, in Valkey and on every replica (see below). The response carries `x-dirouter-cache: refresh`. Bypass wins when both are sent. |
| `x-dirouter-cache-namespace: <name>`                         | Keep the answers apart: the namespace is part of the cache key, so two namespaces never read each other's entries, and neither reads the default (no namespace).                                                        |
| `x-dirouter-cache-ttl: <seconds>`                            | Keep this answer that long instead of the configured `ttlSeconds`. `0` means do not store it. At most 30 days, and never more than the organization's cap.                                                              |

- A namespace is 1 to 64 characters of letters, digits, `.`, `_` and `-`. Anything else, and a TTL that is not a whole number from 0 to 2592000, is refused with a 400 before any provider is called.
- The semantic cache has no namespaces: a request with a namespace never reads or writes it. The TTL header and the organization's cap apply to what is stored in the semantic cache as well.
- Isolation by project and organization stays as before; the namespace narrows it further inside a project.

```bash
# Force a fresh answer and update the cache for everyone in the project.
curl https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer $DIROUTER_KEY" \
  -H "x-dirouter-cache: refresh" \
  -H "x-dirouter-cache-namespace: tenant-a" \
  -H "x-dirouter-cache-ttl: 600" \
  -d '{"model":"gpt-4.1-mini","temperature":0,"messages":[{"role":"user","content":"Hi"}]}'
```

## The organization's TTL cap

`maxTtlSeconds` bounds every TTL of the organization's answers: the gateway settings `cache.exact.ttlSeconds` and `cache.semantic.ttlSeconds`, and the client's `x-dirouter-cache-ttl`. It is set on the cache page or with the API, and reaches the gateway with the next config snapshot (it travels on each key as `cacheMaxTtlSeconds`).

```http
GET /api/v1/orgs/:orgId/cache/settings          → { "maxTtlSeconds": 3600 }      (config:read)
PUT /api/v1/orgs/:orgId/cache/settings  { "maxTtlSeconds": 900 }                   (config:write)
PUT /api/v1/orgs/:orgId/cache/settings  { "maxTtlSeconds": null }    (no cap)
```

## Purge

```http
POST /api/v1/orgs/:orgId/cache/purge   (config:write)
{ "projectId": "prj_…" } | { "model": "<model id or slug>" } | { "namespace": "tenant-a" } | { "all": true }
→ { "purged": { … }, "deletedEntries": 12, "deletedSemanticEntries": 3, "seq": 41 }
```

Fields that are set narrow together (`projectId` and `namespace` purges one namespace of one project). An empty body is refused (422), so nothing is purged by accident; `all: true` purges every answer of the organization. Other organizations' entries are never touched. Each purge is written to the audit log as `cache.purged` (with both counts).

### Exact and semantic entries

A purge covers both caches. `deletedEntries` counts the exact-cache entries deleted from Valkey, `deletedSemanticEntries` the semantic-cache rows deleted from PostgreSQL (`semantic_cache_entries`, card 13.2):

| Purge                  | Exact cache                             | Semantic cache                                                                                  |
| ---------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `all: true`            | every entry of the organization         | every entry of the organization                                                                 |
| `projectId`            | the project's entries                   | the project's entries                                                                           |
| `model`                | entries answered by that model (its id) | entries answered by that model (`model_id`; whatever name the client used)                      |
| `projectId` + `model`  | both narrow together                    | both narrow together                                                                            |
| `namespace` (with any) | the namespace's entries                 | nothing: semantic entries have no namespace, a namespaced request never uses the semantic cache |

When the semantic table does not exist (PostgreSQL without pgvector), only the exact cache is purged and `deletedSemanticEntries` is 0. If the exact cache was purged but the semantic delete fails, the API answers 503 and the purge can simply be repeated. The semantic cache lives in one database, so there is no per-replica copy to invalidate. The older `DELETE /orgs/:orgId/cache/semantic` still purges every semantic entry of the organization on its own.

### How a purge reaches every replica

Each exact-cache entry is stored under a key that carries its scope: `dirouter:cache:exact:<organization>|<project>|<model id>|<namespace>|<hash>`. A purge:

1. increments `dirouter:cache:purge:seq` and pushes the purge onto `dirouter:cache:purge:log` (the last 1000 purges are kept);
2. deletes the matching Valkey entries with `SCAN MATCH` and `UNLINK`, so no replica can read them from Valkey any more.

Every gateway replica also keeps recent answers in memory. Each one polls the sequence every second, reads the purges it has not seen and drops the matching in-memory entries. A replica that fell further behind than the log reaches drops its whole in-memory cache, and so does a replica that sees the sequence go backwards (Valkey was flushed or restarted without its data, and the purges in between were lost with it). So a purge takes effect on every replica within about a second. A gateway without Valkey (`VALKEY_URL` unset, single-node development only) cannot receive purges.

A forced refresh uses the same log. The replica that served it writes the fresh answer to its memory and to Valkey, then logs a purge of that one entry key (`{ "organizationId": …, "key": "<entry key>" }`, without deleting anything from Valkey). Every other replica drops its in-memory copy of that entry within about a second and reads the fresh answer from Valkey; the refreshing replica keeps its own copy. Refreshes count towards the 1000 purges the log keeps.

An answer whose provider call was already running when a purge was made could otherwise be stored just after the purge and outlive it. Each request therefore notes the purge sequence its replica knows before it calls the provider; before storing the answer the gateway reads the purges logged since then and does not store it when one of them covers its entry (or when the log no longer reaches back that far). The purges the replica has already applied are checked before anything is written; those it has not polled yet are read from Valkey before the Valkey write and once more after it, and the entry is deleted if a purge landed in between. The in-memory write stays immediate (the next request on the same replica sees the answer), so for the few milliseconds of that Valkey check the replica's own memory may hold an answer a purge it has not polled yet covers; the check, or at the latest its next poll, drops it. A replica's known sequence can be up to a poll interval old, so an answer that started just after a purge may occasionally not be stored; it is never kept when it may predate the purge. The semantic cache is not covered by this check.

If Valkey is down, the API answers 503 and nothing is purged.

## Dashboard

The **Response cache** page (Monitor → Response cache) shows, for the chosen range, the hit rate, the number of answers served from the cache, and what they saved (the provider cost of the cached answers at the model's current price), split into exact and semantic. Members with `config:write` also set the TTL cap and purge by project, model, namespace or everything, after a confirmation.

## Verification

| Behaviour                                                          | Test                                                                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Force refresh gets a fresh answer and updates the cache            | `apps/gateway/src/cache-control.test.ts` › "force refresh gets a fresh answer and updates the cache" (JSON and stream)                                                         |
| Two namespaces never see each other's answers                      | `apps/gateway/src/cache-control.test.ts` › "two namespaces never see each other's answers"                                                                                     |
| A purge reaches every replica, in Valkey and in memory             | `apps/gateway/src/cache-purge.test.ts` (two gateway instances on one Valkey)                                                                                                   |
| A refresh on one replica reaches the memory of every other replica | `apps/gateway/src/cache-purge.test.ts` › "a forced refresh on one replica reaches the in-memory copy of every other replica"                                                   |
| An answer whose call started before a purge is not stored after it | `apps/gateway/src/cache-purge.test.ts` › "an answer whose provider call started before a purge is not stored after it", "a purge that lands between the check and the write …" |
| A replica clears its memory when the purge sequence goes backwards | `apps/gateway/src/cache-purge-sync.test.ts` › "clears the in-memory cache when the sequence goes backwards …"                                                                  |
| The TTL cap bounds what is stored                                  | `apps/gateway/src/cache-purge.test.ts` › "stores answers in Valkey under the organization cap …"                                                                               |
| The API purges by project, model and namespace and logs the purge  | `apps/control-api/src/cache-control/cache-control.integration.test.ts`                                                                                                         |
| A purge removes semantic entries too (never by namespace)          | `apps/control-api/src/cache-control/cache-control.integration.test.ts` › "purges the semantic cache too …"                                                                     |
| The page shows hit rate and savings, saves the cap, purges         | `apps/dashboard/src/pages/cache.test.tsx`                                                                                                                                      |
