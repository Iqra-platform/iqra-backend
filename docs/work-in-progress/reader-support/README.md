# Contact and private support updates

Local implementation based on the E6.3 stack. The product behavior and acceptance scenarios are tracked in the app repository on codex/reader-communication-design, commit 725eb3c, under docs/features/control-plane.

- Control Plane registers the signed support operations documented in the internal OpenAPI file and the staff operations in the admin OpenAPI file. Requires the existing HMAC and Access validation. This branch has no browser session exchange or live provider configuration.
- PostgreSQL migration 007 adds private account-owned tickets, messages, idempotency receipts and notification records. A reader write locks the account before checking idempotency and rate limits. Staff updates use the same lock ordering. Account deletion purges the ticket, cascaded records and diagnostic data. Audit rows contain action metadata and status only.
- Config keys iqra.support.cooldown-seconds, iqra.support.per-hour and iqra.support.per-day default to 60, 3 and 5. Migration 010 adds an owner-managed global policy accessible in Admin Support. Startup defaults apply until the first owner edit. PostgreSQL holds the policy revision, transactional audit before/after, and the accepted-operation checks. Gateway attempt limiting remains a separate cap.
- Support inbox exposes localized generic titles and owned ticket links. Read markers are local to the account and advance monotonically. A mark-all token represents the last signed ordinal visible at listing and expires with the service-signature window. Refresh the inbox to renew the token.
- Before enabling real data, settle retention and connect signed session transport. Badge events, push, dynamic tier publication and pricing have separate dependencies. Support updates and delivered in-app campaigns share one inbox.

Check with control-plane gradlew test and the packages/contracts lint/check commands. Synthetic PostgreSQL fixtures cover authorization, length validation, quotas, lost-response idempotency, private replies, mark-all and deletion.

## Campaign draft and plan catalog slices

Campaign draft endpoints let an owner save and edit bilingual notices. The preview counts active or throttled projected accounts filtered by plan and UTC account age. It also counts opted-in accounts for the in-app channel. Up to 200 candidates are frozen under an owner-scoped confirmation valid for 5 minutes. Broad sends require an explicit confirmation checkbox. The send transaction rechecks current consent, account state and matching tier, skips ineligible recipients, writes one inbox row per reader, and records an idempotent delivery receipt. A confirmed send cannot be edited or repeated under another token. No per-reader data is included in the audit result.

Reader news consent defaults off. The signed preferences endpoints persist explicit, versioned changes. The authenticated inbox combines private support and in-app campaign records. Its signed mark-all cutoff carries both source ordinals so a concurrently delivered item stays unread. Account deletion removes campaign rows, preview memberships and reader preferences. Expired previews are pruned in bounded batches on subsequent preview requests. A push or combined-channel draft is still editable and supports matching-account preview. Its delivery waits for an approved provider and installation eligibility.

The current in-app send commits inside the request. The startup setting iqra.campaign.in-app-delivery-enabled defaults to false. Matching and opted-in counts stay available while the service withholds confirmation. The startup setting iqra.campaign.max-in-app-recipients accepts 1 to 200 readers and defaults to 200. Larger audiences require an approved asynchronous design. Enable the UI only after signed Gateway transport and an authorized Cloud Run invocation path are configured.

The plan endpoint reads the existing PostgreSQL catalog and current control settings revision. Liquibase adds bilingual names with legacy fallback. Catalog publication is read-only and returns writable false. Existing plan codes, effective limits and entitlements keep their current storage and publication route.
