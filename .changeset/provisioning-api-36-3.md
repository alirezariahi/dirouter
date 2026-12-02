---
'@dirouter/db': minor
'@dirouter/control-api': minor
'@dirouter/gateway': minor
'@dirouter/portal': minor
---

Provisioning API: a customer creates a management key (`drm_…`) in the portal and its own backend
uses it on `/api/v1/provisioning` to create, list, change and revoke API keys with limits and
budgets, and to read the balance and usage. A management key is scoped to its own organization and
to a fixed set of permissions, cannot manage management keys, and cannot send model requests: the
gateway answers `403` to it on every endpoint.
