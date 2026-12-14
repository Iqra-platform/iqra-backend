# Contact and private support updates

Local implementation based on the E6.3 stack. The product behavior and acceptance scenarios are tracked in the app repository on codex/reader-communication-design, commit 725eb3c, under docs/features/control-plane.

- Control Plane registers the signed support operations documented in the internal OpenAPI file and the staff operations in the admin OpenAPI file. Requires the existing HMAC and Access validation. This branch has no browser session exchange or live provider configuration.
- PostgreSQL migration 007 adds private account-owned tickets, messages, idempotency receipts and notification records. A reader write locks the account before checking idempotency and rate limits. Staff updates use the same lock ordering. Account deletion purges the ticket, cascaded records and diagnostic data. Audit rows contain action metadata and status only.
- Config keys iqra.support.cooldown-seconds, iqra.support.per-hour and iqra.support.per-day default to 60, 3 and 5. Migration 010 adds an owner-managed global policy accessible in Admin Support. Startup defaults apply until the first owner edit. PostgreSQL holds the policy revision, transactional audit before/after, and the accepted-operation checks. Gateway attempt limiting remains a separate cap.
- Support inbox exposes localized generic titles and owned ticket links. Read markers are local to the account and advance monotonically. A mark-all token represents the last signed ordinal visible at listing and expires with the service-signature window. Refresh the inbox to renew the token.
- Before enabling real data, settle retention and connect signed session transport. Badge and campaign dispatch, push, dynamic tier publication and pricing have separate dependencies. The support inbox contains support updates only in this slice.

Check with control-plane gradlew test and the packages/contracts lint/check commands. Synthetic PostgreSQL fixtures cover authorization, length validation, quotas, lost-response idempotency, private replies, mark-all and deletion.

## Campaign draft and plan catalog slices

Campaign draft endpoints allow an owner to save, edit and preview bilingual notices. An estimate counts projected active or throttled accounts that match the plan and UTC account-age filters. A cutoff is returned for display. There is no recipient snapshot or delivery operation. The response capability explicitly marks delivery estimates unavailable until preference and installation data exist.

The plan endpoint reads the existing PostgreSQL catalog and current control settings revision. Liquibase adds bilingual names with legacy fallback. Catalog publication is read-only and returns writable false. Existing plan codes, effective limits and entitlements keep their current storage and publication route.
