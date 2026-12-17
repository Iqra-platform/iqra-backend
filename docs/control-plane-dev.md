# Control Plane on Cloud Run Dev

## Prepare a candidate

Run `./gradlew test` in `control-plane/`. Build from the repository root with `docker build -f control-plane/Dockerfile -t iqra-control-plane:local .` so the image includes the shared event schemas. The image accepts Cloud Run's `PORT` and runs as a non-root user. For a local listener smoke test, publish an arbitrary port bound to loopback and check these requests:

| Request | Expected |
| --- | --- |
| `GET /v1/health` | `200` |
| `GET /v1/ready` | `503` until the service profile can query the migrated PostgreSQL fixture as the app role |
| Unsigned `POST /internal/ingest` | `401` |
| `GET /admin/readers` without Access JWT | `403` |

The Cloud Run startup probe uses `/v1/ready`. The liveness probe can use `/v1/health` so a temporary database outage does not trigger process restarts. The [container contract](https://docs.cloud.google.com/run/docs/container-contract) and [probe configuration](https://docs.cloud.google.com/run/docs/configuring/healthchecks) describe the platform settings.

## Service inputs

| Input | Source |
| --- | --- |
| `SPRING_PROFILES_ACTIVE=service` | Cloud Run revision configuration |
| `IQRA_DB_JDBC_URL` | PostgreSQL JDBC URL for Dev, verified TLS; use the pooler for app connections where supported |
| `IQRA_DB_USER`, `IQRA_DB_PASSWORD` | Secret Manager; app login membership in `iqra_app` only |
| `CP_HMAC_KEY_v1` | Versioned secret matching the approved Dev caller |
| `IQRA_ACCESS_ISSUER`, `IQRA_ACCESS_AUDIENCE` | Approved Cloudflare Access team URL and admin application's audience |
| `IQRA_GATEWAY_ORIGIN` | Approved Dev Gateway HTTPS origin |
| `IQRA_GATEWAY_ACCESS_ID`, `IQRA_GATEWAY_ACCESS_SECRET` | Optional paired service credentials for the approved Gateway Access policy |

Apply the [Liquibase steps](../control-plane/src/main/resources/db/changelog/README.md) against the direct Dev database connection as a separate operation before deploying the service. Keep migration credentials out of the service. Provision admin membership separately with approval. Pin Secret Manager versions in the revision. See [Cloud Run secret configuration](https://docs.cloud.google.com/run/docs/configuring/services/secrets).

## Approval boundary

The approved design calls for a dedicated Control Plane project and billing account, a Dev-only service with IAM-only invocation, request-based billing, zero minimum instances, one maximum instance, concurrency 80, 1 vCPU, 512 MiB, and a 30-second request timeout. Confirm the project, region, runtime service account, verified billing guardrails and each approved invoker before the first deploy. Validate unauthenticated requests get platform-level denial before testing application-level authorization with an IAM-authenticated caller. Live Gateway delivery and the Access-protected dashboard each need an approved invocation path. An HMAC or an Access JWT alone does not grant Cloud Run IAM invocation. See the [E0.5 setup](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E0-foundations.md#e05-dev-environment) and [billing guardrails](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/system/cost-model-and-billing-protection.md#billing-protection-per-service).

On first-deployment failure, keep the revision disconnected from queues and dashboard, and stop before further Cloud changes. On later deployments, verify the previous revision and schema compatibility before moving traffic back. Billing linkage, IAM grants, Neon setup and provider writes require owner approval at their respective steps.

## First Dev rollout

Use [the reviewed service template](../control-plane/deploy/cloud-run-dev.template.yaml). Fill a local copy only after the owner confirms the Dev project, region, runtime service account, published image digest and Secret Manager version numbers. The JDBC URL contains host and database parameters only. Keep passwords and signing material in the secret store. Give the runtime identity access to the individual required secret versions and grant no database administration access.

1. Prepare the isolated project, budget alerts, Artifact Registry and Dev Neon database after approval. Confirm the billing account is isolated from Drive OAuth. The budget alerts at 20%, 50% and 100%; alerts do not cap spend. Review automated billing disable separately because it stops services. See [Google Cloud billing disable](https://docs.cloud.google.com/billing/docs/how-to/disable-billing-with-notifications).
2. Apply migrations under the separate migration role, and use an immutable image digest built from the reviewed revision. Start with the default Cloud Run address and a single approved test invoker. Do not grant public or all-authenticated-user invocation. Cloud Run checks IAM before forwarding a request to the container. See [Cloud Run authentication](https://docs.cloud.google.com/run/docs/authenticating/overview).
3. Confirm platform denial without an ID token. With the approved developer identity, use the Cloud Run proxy to check `GET /v1/ready` returns 200, unsigned ingest returns 401, and admin without Access returns 403. Send a signed fixture batch twice and confirm the second delivery is a duplicate. See [testing a private Cloud Run service](https://docs.cloud.google.com/run/docs/authenticating/developers).
4. Enable approved Worker-to-Cloud-Run identity and the dashboard path in a later change. Use a fixture account to verify limits and backup scheduling before adding live event producers. When tools have edited Control directly in a Dev environment, compare the existing values before the first dashboard edit.

To roll back a failed first rollout, keep the service disconnected and revoke only the approved test invoker with the owner's permission. Do not remove the database or unlink billing as part of service rollback.
## Communication candidate

The first private revision is a synthetic-data smoke. Use a dedicated Dev project and empty Dev database. The service itself stays private through Cloud Run IAM. Leave the dynamic plan write flag, in-app campaign send flag, and reader feature flags disabled during this first test. Campaign drafts and the tier catalog remain available to approved admin identities after their Access settings are configured.

Before configuring live Gateway calls, approve a caller that can obtain a Google-signed ID token for this service and grant it only the service-level Invoker role. The application still checks the Gateway HMAC on reader operations and the expected Cloudflare Access audience and role on admin routes. Do not send authentication tokens in chat. Test app-level failures after entering through an approved platform identity. [Cloud Run service identities](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

The packaged fixture verifies the application with synthetic data before any IAM or network configuration is applied. It boots with 512 MiB and one CPU, checks readiness, submits a signed identity event twice, checks denial for unsigned support requests, and submits the same signed support request twice to confirm one receipt. Run with the exact local image tag in IQRA_TEST_CONTAINER_IMAGE. This test covers the application container, PostgreSQL, and HMAC. The hosted IAM invocation and real device behavior still need Dev verification.

The local candidate `iqra-control-plane:local-reader-dev` used Linux amd64, UID 10001 and image index `sha256:44da54cc05dfff91816799c9e87b92336345191e9fa416d7390139c0c71961c7`. It passed the packaged smoke with a new synthetic account and PostgreSQL. The local index is for verification. Record the destination digest separately after authorized publication.

## Reading sync candidate on Gateway Dev

On 15 December 2026, Gateway Dev version `3caf45da-1080-4300-993d-dfacc07b7034` from `7051d5e` received 100% of traffic under deployment `b72c0915-5d41-4079-9b28-5758b9b2c51e`. The version upload preserved the existing Cloudflare Access configuration, all 15 bindings, three Durable Object namespace IDs, and the `governor-v1` migration tag. The prior rollback version is `2b4f593a-3210-4b9d-a5ab-173f38009c17`. Rollback switches code versions and cannot undo stored writes.

The combined source passed 106 Gateway tests, type checking, lint, and a Wrangler dry run. A hosted smoke confirmed anonymous Access redirects, service-token health returns 200, reader profile requires an Iqra session, and the settings route rejects GET. Reading sync returns 404 until the Dev reader allowlist and encryption secret are configured. The local two-session HTTP fixture covers append, replay, bootstrap and pull against SQLite. Hosted sync still needs the selected disposable reader and a reader app candidate. Keep the reader key and encryption secret out of Git and logs.

The earlier Settings smoke changed the Free backup interval from one day to two and restored one day. Both Cloud Run PUTs returned 204 and each operation had matching requested and applied audit events in Neon. The applied events require a signed Gateway receipt.

The gateway pilot version `4b82b8a9-7a1a-43d0-9184-4d0b990d9ea5` was promoted under `b4f32d6c-95e5-41f6-9aa7-32830b56cd43` with the designated single-reader binding and the Dev checkpoint encryption key. The prior version remains the code rollback target. Verified Access redirect for anonymous calls, service health, session enforcement on bootstrap, and a successful empty revision-zero bootstrap with the signed-in designated pilot. Live edits and the Drive checkpoint still require a synthetic-book rehearsal.

## Manual Dev checkpoint

An authenticated owner can request a backup from the Dev admin dashboard. The Control Plane records the reason and request ID in the audit log and signs a request to the Gateway. The Gateway selects the configured single-reader pilot and moves its pending checkpoint to the next alarm invocation. A clean reader needs no upload. An active upload or retry continues with its original cutoff and retry time. The status response shows the journal head, confirmed backup revision, next wake time, and retry count without exposing the Drive file ID or contents.

Gateway Dev version `c18e4c47-05ef-45cf-bd1b-9c7906414cc5` was deployed under `fe86505b-b02b-47dd-86b9-780d141efaad`. The approved direct service request returned 202. A read-only check of the persisted ledger showed head 6, checkpoint revision 6, a populated Drive receipt and zero retries.

On 16 December 2026, the automatic checkpoint was due at 00:00 UTC with journal head 14 and backed-up revision 6. Within one minute the persisted ledger showed backed-up revision 14, a populated Drive receipt, zero retries and zero manual requests for that revision. The isolated recovery fixture published an encrypted synthetic checkpoint through the same file adapter, restored a PDF position, note, highlight and deletion marker into a separate SQLite Durable Object, and applied the later revision exactly once. The live Drive artifact was kept in the pilot account.

Cloud Run Dev is serving `control-plane-dev-manual-checkpoint`. Its listener returned 200 for authenticated readiness and 403 without a Cloudflare Access assertion on the admin endpoint. Admin Dev is serving version `98b604a8-31db-4189-abcd-cf7dda0ab9a3` under deployment `9e476038-c4d9-44ed-b61a-2a84d3d01497`. The prior Admin version is `e84ed2c7-966d-4e1d-a72d-d8c4af557087`. The prior Cloud Run revision is `control-plane-dev-00003-5cn`.


## Gateway-to-Control-Plane communication pilot

The Gateway candidate can forward HMAC-signed support and inbox requests to private Cloud Run. It accepts only the explicitly configured Cloud Run Dev origin and service paths. Google STS exchanges a five-minute Gateway assertion, and IAM Credentials returns an ID token for the service audience. The adapter caches completed credentials and sends the ID token only to the configured Cloud Run origin. The private service still verifies the original method, path and body signature.

After owner approval, use a dedicated Dev federation pool and OIDC provider in `iqra-control-plane-dev` with an uploaded public JWK, exact issuer, the default provider audience, and `google.subject=assertion.sub` restricted to `iqra-gateway-dev`. Bind only that principal to `roles/iam.serviceAccountOpenIdTokenCreator` on `iqra-gateway-dev-invoker`. Grant the service account `roles/run.invoker` on `control-plane-dev` only. The signed assertion private key belongs in Gateway Dev secret `DEV_WIF_PKCS8_B64`; the public JWK stays in the provider. The existing admin identity serves a separate caller.

Keep the Worker closed by default. Configure `DEV_CLOUD_RUN_ORIGIN`, `DEV_WIF_PROVIDER`, `DEV_WIF_ISSUER`, `DEV_WIF_KEY_ID`, and `DEV_WIF_SERVICE_ACCOUNT` for the pilot. Before enabling `DEV_CLOUD_RUN_ENABLED` and `SUPPORT_ENABLED`, retain the matching `CP_HMAC_KEY_v1` binding and set `DEV_SUPPORT_FIXTURE_ACCOUNT_IDS` to the exact disposable account generation. Preflight with the existing app origin. Preserve the current Access policy and Durable Object bindings. Keep campaign sends and the live Queue disabled.

Verify Cloud Run rejects unauthenticated requests. Project the original single fixture account event by an approved signed invocation, then replay it and check for one duplicate. From the protected web Dev build, submit one synthetic ticket, verify retry and wrong-account denial, reply from the dashboard, and confirm the reply notification and its read state. Record warm and cold timings and check that reading sync and backup continue to work. The local fixture adapter exercises the signed event with fake Google identity and queue input. The production queue entry point is unchanged and there is no queue binding in this candidate.

For rollback, close both Gateway pilot flags or restore Gateway Worker version `c18e4c47-05ef-45cf-bd1b-9c7906414cc5`. After approval, remove the pilot service's Invoker and service-account token creator bindings and disable only its federation provider. Retain Dev Access, the Admin caller, and existing Cloud Run-to-Gateway settings credentials.

On 16 December 2026 Google Dev federation returned 200 for STS, ID token mint and authenticated readiness. Anonymous readiness returned 403. Wrong audience and subject assertions each returned 400 at STS. Cloud Run logged 21.9 seconds for the cold readiness call, and the next readiness probe completed in under one second. The support pilot gives the private call up to 40 seconds, including credential exchange. Live Gateway traffic and Queue bindings were outside this readiness check.

The approved fixture account's original signup event was accepted once by private Cloud Run. Replaying the same event returned one duplicate and no additional insert. Gateway Dev version `e83f5759-1f97-4a49-a776-f7e6ebf43d06` is serving 100 percent under deployment `12f1f0c0-12cf-4f07-81f5-2e852a451203`. Its existing 17 bindings, three Durable Object namespaces and migration tag were verified unchanged. Gateway and inbox requests without Access redirected to login. The signed checkpoint status returned 200 with the existing checkpoint receipt and zero retries. Reader session activation, submitting a synthetic ticket and seeing an Admin reply in the inbox still require authenticated web Dev acceptance.


### Dev reader access without fixture enrollment

The candidate can turn on `DEV_SUPPORT_AUTO_PROJECT` behind the existing, private Gateway Dev Access policy. A validated Iqra session gets the original registration event from its Reader Ledger. The Gateway submits that event to the existing signed Cloud Run ingest route before the first support or inbox operation. The Control Plane deduplicates by event ID. The Gateway caches only successful acknowledgements, and a failed projection leaves the original event eligible for retry. When no event is pending, Cloud Run decides access from its existing account projection. One account cannot use another reader's event, ticket or inbox.

This step removes manual registration for support and inbox. It uses the current WIF, signing binding and Control Plane revision without IAM, Queue, database schema or Access policy changes. In the next authorized Dev deployment add `DEV_SUPPORT_AUTO_PROJECT=true`. Confirm the existing reader opens their inbox, a second authorized Dev identity can establish its own projection, a wrong account cannot see a ticket, and anonymous access is denied. The reading-sync selector and backup scheduling remain separate. Roll back to the current Dev Worker version `e83f5759-1f97-4a49-a776-f7e6ebf43d06`, which still uses the original support fixture configuration.

On 17 December 2026 UTC+02:00, Gateway Dev deployed version `6a7276ed-b4c0-49f9-b1dc-9194e9fc502c` at 100 percent under `7d2ad0b6-bde2-4389-af18-e29031fe4df0`. The deployment inherits the existing bindings and adds the auto-projection switch. Tests before deployment exercised two signed-in fixture identities and rejection of another reader's ledger reference. After deployment, the anonymous inbox request redirected to Access, the protected refresh route without a session cookie returned 401, and the existing signed checkpoint status returned 200 with zero retries. An authenticated browser refresh and a support ticket round trip remain to verify on the deployed Dev web build.
