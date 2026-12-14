# Dynamic plan publication

The Control Plane owns plan identity and lifecycle in PostgreSQL. Effective tier limits use the existing audited settings row and signed Gateway update. Both services must support the full catalog payload before enabling `IQRA_PLANS_WRITES_ENABLED`. The config defaults off, and the catalog reports read-only while a Gateway publisher is unavailable.

- Owner mutations take an expected catalog revision, reason and idempotency key. POST creates a tier by copying numeric and list values from a confirmed template. PATCH renames, disables or activates a dynamic tier. PUT edits tier limits. DELETE archives an unused dynamic tier and reserves its code.
- Requests stage durably under the existing settings lock. Readers of plan identity and settings see the acknowledged revision. A client can replay the same pending request and idempotency key after a timeout. A newer signed snapshot without the catalog flag cannot accidentally clear previously managed dynamic settings.
- The Gateway snapshot supports 16 current dynamic tiers and requires a complete numeric and list policy for each. The existing 32 KiB signed request cap applies. Template copies and subsequent updates are independent. Legacy sparse values and global switches keep their previous behavior.
- Free and subscriber remain the two accepted reader assignment and JWT plan values until the approved account-generation guard and coordinated consumer update. Both existing tiers are protected from disable and archive in this slice. Published dynamic limits are visible to the Gateway, ready for a later entitlement consumer. Existing subscriptions are preserved.
- Archive is blocked by a current account, any subscription or a saved campaign targeting a tier. The staged archive blocks new campaign references. The migration halts if the old plans.limits column contains overrides. Resolve those manually before retrying the migration.

## Local verification

Run the ControlPlanePostgresHttpTest suite with PostgreSQL in Testcontainers. The catalog test covers a lost acknowledgement, unchanged signed replay, duplicate request compatibility, stale key conflict, separate template copies, enable/disable, archive protections and legacy limit preservation. Run gateway/test/control-ledger.test.ts for signed snapshots, malformed policies, eviction and stale revision behavior. Validate both OpenAPI documents and generated types.
