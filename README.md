# Iqra backend

The Drive Gateway runs on Cloudflare Workers. The control plane uses Spring Boot on Java 21 and PostgreSQL. E0.1 provides the local foundation for both services.

## Start locally

Use Node.js 24 and a JDK 21 installation. Docker is required to run the PostgreSQL integration test. The Spring context and Worker tests run independently of Docker.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run dev -w gateway
```

In a second terminal, call `curl http://localhost:8787/v1/health`. A running Gateway returns `{"ok":true}`.

```sh
cd control-plane
./gradlew test
```

On Windows PowerShell, use `.\gradlew.bat test`. Without Docker, Testcontainers skips the PostgreSQL harness. CI requires Docker and runs the harness.

## Design

The app repository contains the design, contracts under review and milestones. Start with the backend reading guide and implementation plan in the reader-sync design PR. The current task is tracked in the E0.1 handoff.

- [Backend reading guide](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/system/backend-reading-guide.md)
- [Implementation plan](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/README.md)
- [E0.1 handoff](docs/work-in-progress/1-foundations/README.md)

For API definitions, validation and loopback mocks, see the [contracts workspace](packages/contracts/README.md).

Device session revocation is handled by [Gateway auth HTTP](gateway/src/http/auth.ts) and the [SQLite Reader Ledger](gateway/src/adapters/cloudflare/ledger/reader-ledger.ts). The [E1.4 handoff](docs/work-in-progress/18-e1-4-revoke-device/README.md) covers browser preflight and verification.

The [E2.1 handoff](docs/work-in-progress/20-e2-1-reader-control/README.md) documents the local Control binding, internal switches API and Reader Ledger authorization checks.

The [E2.2 handoff](docs/work-in-progress/22-e2-2-usage-budgets/README.md) describes the SQLite usage tables, reserve and settle flow, recovery seeding and quota tests.

The [E2.3 handoff](docs/work-in-progress/24-e2-3-protection/README.md) covers threshold evidence and the automatic throttle and suspension rules.

The [E2.4 handoff](docs/work-in-progress/26-e2-4-ledger-outbox/README.md) covers Alarm scheduling, SQLite retry state, daily reports and signed Queue forwarding.

The [E2.5 handoff](docs/work-in-progress/29-e2-5-governor/README.md) covers Governor quotas, admission and daily reports.

The [E2.6 handoff](docs/work-in-progress/28-e2-6-account-deletion/README.md) covers deletion, account administration and the pending Control Plane checks. The [architecture review](docs/architecture-review-roadmap.md) maps findings to the existing roadmap and post-POC validation.

The [E6.1 handoff](docs/work-in-progress/40-e6-1-service-signatures/README.md) records the Java service-signature primitive and pending HTTP security integration.

The [Control Plane Dev runbook](docs/control-plane-dev.md) describes container checks, JDBC roles, IAM and the first deployment approval. The [E6.1 handoff](docs/work-in-progress/40-e6-1-service-signatures/README.md) indexes the HTTP security tests.

The [E6.2 ingest handoff](docs/work-in-progress/48-e6-2-ingest/README.md) covers the signed event API, versioned schemas, PostgreSQL projections, and partial-batch verification.

The [E6.3 settings handoff](docs/work-in-progress/50-e6-3-admin-settings/README.md) documents the dashboard flow from validation and audit to Gateway confirmation.
The [E3 runtime handoff](docs/work-in-progress/46-reading-ledger-poc-runtime/README.md) follows an authenticated reading edit through SQLite and the Alarm to an encrypted checkpoint.
