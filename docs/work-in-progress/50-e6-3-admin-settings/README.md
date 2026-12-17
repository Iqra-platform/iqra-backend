# E6.3 Admin settings

Issue [#50](https://github.com/Iqra-platform/iqra-backend/issues/50) · Codex · `codex/e6-3-admin-control-settings` · Effort 5/10

Use the [existing admin API](../../../packages/contracts/openapi/control-plane-admin.yaml) and the Gateway limit catalog. The stacked draft depends on #39, #41 and #49.

- Load and update switches and plan limits from the Admin Dashboard. Only an Access-authenticated, database-listed owner can publish settings.
- Validate the patch against the Gateway bounds, write an append-only audit intent, and send the signed settings request. Return the last confirmed state after failure and retain an uncertain result for replay.
- Verify range checks, authorization, audit history and safe replay with local PostgreSQL and a Gateway fixture. Keep Dev resources behind separate owner approval.

Reader-specific mutations remain gated by #31. Broader admin and analytics endpoints follow their roadmap.

The local Spring and PostgreSQL test checks owner-only writes, configured backup ranges, append-only auditing, an interrupted Gateway response and replay before the next edit. The Gradle suite optionally accepts `IQRA_TEST_CONTAINER_IMAGE` to verify the exact candidate image against a disposable PostgreSQL fixture at 512 MiB and 1 vCPU. The [deployment runbook](../../control-plane-dev.md) separates the first IAM-only smoke test from later Worker and dashboard wiring.

The signed settings update carries the persisted Control Plane revision. The Gateway accepts exact replay of its latest revision and rejects stale, conflicting or unversioned writes once managed settings are active. This fences an older request that arrives after recovery. Keep this Gateway change with the Control Plane draft before enabling live publishing.
