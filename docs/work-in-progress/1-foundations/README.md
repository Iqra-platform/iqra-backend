# E0.1 Repository, tooling and CI

- Issue [#1](https://github.com/Iqra-platform/iqra-backend/issues/1).
- Implementer Codex on `codex/e0-1-foundations`. Effort 4/10.
- Scope and acceptance follow [E0.1](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E0-foundations.md#e01-repository-tooling-and-ci).
- Run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test` and `control-plane/gradlew test`. Check `GET /v1/health` on the local Worker.
- The next cards define the M0 contracts and schema. Local tooling and GitHub CI require no cloud provisioning.

Local verification on 12 December 2026 passed npm ci, lint, typecheck, the layer and Worker tests, the local health request and the Spring context test. The PostgreSQL harness runs in CI because the local Docker engine was unavailable.
