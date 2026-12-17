# E6.1 Control Plane service boundary

Issue [#40](https://github.com/Iqra-platform/iqra-backend/issues/40) · Codex · `codex/e6-1-service-signatures` · Effort 4/10

Implements the service boundary from the [E6.1 plan](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E6-control-plane.md#e61-service-skeleton-security-and-the-hmac-client).

- HTTP requests under `/internal/` require an HMAC over the exact method, raw path and body with the existing 300-second window. The synchronous JSON handler receives exactly those bytes. The listener rejects unsigned requests, duplicate signature headers and oversized bodies.
- Requests under `/admin/` require a signed Cloudflare Access application token with the configured issuer and audience and a valid expiration. Spring then looks up the token email in PostgreSQL on each call. The app's database role cannot grant admin membership.
- The Gateway client signs requests against a configured HTTPS origin and can supply the Dev Worker Access service credentials. Ingest and business routes use the boundary in E6.2 and E6.3.
- The service image listens on `PORT`. `/v1/health` verifies the HTTP listener. `/v1/ready` checks schema access and verifies that the runtime principal has app privileges and cannot assume the migrator role.

Use `./gradlew test` in `control-plane/` or `.\gradlew.bat test` on Windows. Tests cover the Java/Worker signing vectors, body authentication before the handler, signed Access fixture claims and per-request role checks. The PostgreSQL harness verifies Liquibase and database privileges. Use a disposable database and synthetic admin identities for Dev verification.

See the [Dev deployment runbook](../../control-plane-dev.md) for runtime environment variables, readiness and follow-up approvals.
