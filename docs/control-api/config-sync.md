# Config Snapshot and gateway synchronization

Code: `apps/control-api/src/snapshot` and `apps/gateway/src/config-store.ts` · cards 3.9 and 4.2

```
dashboard/API ──successful change under /orgs/──▶ control-api: rebuild (debounce 50ms)
                                         │ fresh checksum? → config_versions (version++)
                                         └─ PUBLISH dirouter:config:updated <version>
gateway ◀── SUBSCRIBE ── immediately GET /internal/config/snapshot (If-None-Match)
gateway ◀── the same GET every 2 seconds (fallback when Valkey is down) → 304 if nothing changed
gateway: zod validation → atomic swap in memory → save to disk (boot without control-api)
```

## Snapshot

- **All organizations** in one snapshot: providers with **encrypted** credentials, models and prices, combos, aliases, active keys (hash only), the limits and budgets of projects, teams and keys, and settings.
- **Contains no plain secrets.** Secrets are decrypted only in the gateway's memory with MASTER_KEY. Revoked or expired keys are not in the snapshot.
- The content is serialized with sorted keys, and its checksum (SHA-256) changes only with a real change. So a rebuild without a change does not create a new version.
- `config_versions`: the version number is incremental (`SERIAL`), and the last 50 versions are kept. An advisory lock prevents simultaneous builds across several control-api replicas.
- **What triggers a rebuild**: every successful non-GET request (status below 400) under `/api/v1/orgs/` (provider, credential, model, alias, combo, key, project, etc.), and the control-api startup.

## Internal endpoint

`GET /internal/config/snapshot` with `Authorization: Bearer $INTERNAL_TOKEN`:

- Without the token, it returns 404.
- It has `ETag: "v<version>-<checksum16>"`. With a matching `If-None-Match`, the response is **304 with no body**.

## Gateway

- The snapshot received from control-api is the **source of truth**: any different version is accepted, for example after a DB restore or the replacement of a test snapshot in dev. The disk version is applied only if it is newer.
- An invalid snapshot is rejected and logged, and the current config stays in place (card 4.2).
- Without control-api, the gateway starts from the last valid snapshot on disk.

## Verification (2026-11-07)

- Integration in control-api:
  - The version increases with each change and is announced on Valkey.
  - A rebuild without a change does not create a version.
  - ETag and 304 work, and the schema is valid.
  - No plain-text secret is in the snapshot.
  - A revoked key is removed in the next version.
  - Without a token: 404.
- compose (a change in control-api until its effect in the gateway):
  - A fresh key became usable after 48 to 186 ms.
  - Revocation was applied after 125 to 140 ms.
  - With Valkey stopped, the change arrived via the periodic poll (155 ms in this run, and in the worst case about 2 seconds).

## Versions, rollback and import (card 17.1)

> Code: `apps/control-api/src/config`, `snapshot.service.ts`. Dashboard: **Settings and versions**. Permissions: `config:read`, `config:write`.

Every published snapshot is a row in `config_versions` (the last 50 are kept) with its checksum and the reason it was built.

| Request                            | Result                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /orgs/:orgId/config/versions` | the latest 100 versions: number, checksum, reason, time                                       |
| `GET …/versions/:v/diff?against=`  | changed paths between two versions (default: the previous one), up to 1000 entries            |
| `POST …/versions/:v/rollback`      | publishes the image of version `v` again as a **new** version                                 |
| `GET …/export.yaml`                | the current image as text                                                                     |
| `POST …/import.yaml`               | validates a full image and publishes it                                                       |
| `GET` / `PUT …/settings`           | gateway-wide settings (cache, compression, tracing, session affinity, health probes, breaker) |

**Who sees and changes what.** The snapshot is one image for the instance, but every route answers for the organization in its path:

- Versions, diffs and exports show only that organization's slice. Credential ciphertexts, virtual-key hashes, encrypted MCP headers and OAuth credentials, and customers' own provider keys appear as `***`; other organizations' entities (MCP servers, routing rules, traffic splits, BYOK keys and so on) are left out.
- The **gateway settings** apply to every organization (the outbound proxy, tracing endpoints, body logging, web search prices, timeouts, the breaker and the fail modes), so they belong to the operator. `GET …/settings` answers only in the platform organization (the one created at setup); `PUT …/settings`, and an import or rollback that changes the settings, needs its **OWNER**. Everyone else gets `403`, including the owner of a customer organization (which every self-service sign-up is). Other organizations' version views, diffs and exports leave the settings out, their rollback keeps the current settings, and an import whose `settings` differ from the current ones is refused.
- In the version list, a reason (free text of whoever published the version) is shown to the platform organization, and to another organization only for the versions it imported or rolled back itself; the others have `reason: null`.
- The addresses the gateway connects to, the OTLP endpoints (`tracing.endpoint`, `tracing.metrics.endpoint`, `tracing.logs.endpoint`) and `proxy.url`, are checked on every write: an OTLP endpoint must be an absolute http(s) URL without credentials, the proxy an http(s) or socks5 URL. The operator may point them at its own collector or proxy on the private network, as with its own providers.

**How fast a rollback applies.** A rollback or import publishes a new version and announces it on the Valkey channel `dirouter:config:updated`; every gateway replica fetches it immediately. If Valkey is down, replicas pick it up with their periodic poll (every 2 seconds). The `configVersion` in each replica's `/readyz` and on the Health page shows when all nodes have it.

**Invalid input changes nothing.** `import.yaml` and `PUT settings` validate the whole payload against the schema before anything is written; an invalid one is rejected with the list of bad fields and no version is created.

**Pinned versions.** A rolled-back or imported image does not match the database records. The version therefore stores `base_checksum`, the checksum of what the database would have published at that moment, and the periodic rebuild (every 30 seconds) leaves the pinned version alone while the database is unchanged. The next change made through the dashboard or API changes the database, lifts the pin, and the configuration is built from the database again. A rollback is therefore a fast way to restore service, not a way to edit records: after rolling back, fix the cause in the dashboard.

**Export format.** The export is JSON text, which is also valid YAML 1.2, and the import accepts exactly that. Hand-written YAML with comments or anchors is not accepted. Secrets in the image stay encrypted with `MASTER_KEY`; an image can only be imported into an installation that has the same keyring.
