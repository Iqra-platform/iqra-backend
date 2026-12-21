# Sync v2 S5.1 — plan limits

- Codex · `codex/sync-v2-s5-backend` · `G:/Projects/iqra-backend-sync-v2-s5`
- [App issue #189](https://github.com/Iqra-platform/Iqra/issues/189) and [approved plan](https://github.com/Iqra-platform/Iqra/blob/develop/docs/design/sync-v2/IMPLEMENTATION.md#s5--plan-limits--free-vs-subscriber-continuity-foundation-dr-06--dr-07)
- Dependency: S4 client migration acceptance then Gateway contract, before S5 deploy. This branch prepares code independently from backend develop `42b0733`.

## Design and verification

The existing Admin settings catalog exposes global switches and per-plan numbers. Use `sync.live.switch` as the global switch and `sync.live.maxSocketsPerReader` as the plan entitlement (0 Free, 10 Subscriber). Do not introduce a parallel boolean entitlement. The live socket check itself belongs to S6. `sync.live.peerTtlSec` is 600 for both. Preserve old custom plan snapshots with no live keys by defaulting socket access to zero until explicitly configured. Existing overrides have their usual precedence. Free device cap remains 5, Subscriber 10, and transfer caps follow the approved table. Existing Ledger sign-in eviction and reserve enforcement consume the catalog, and `/v1/me` exposes all effective keys. Global switch and numeric plan validation are already implemented by the control plane catalog loader.

Acceptance uses synthetic Ledger fixtures to verify effective limits, device ceilings, eviction reason, byte budgets, valid/invalid settings, and compatibility with older dynamic plan snapshots. CI must verify Gateway and Control Plane. Rebase after S4 and confirm effective settings on Dev (existing explicit published overrides may differ from defaults). Any actual settings change requires owner approval.

Local checkpoint (2026-12-21): npm ci, Gateway typecheck, 14 contract tests and 24 focused Gateway Control/Usage Ledger tests passed, including the Free/Subscriber device and budget defaults and pre-live custom plan snapshot compatibility. Generated OpenAPI and limits artifacts refreshed. Integration remains gated on S3 and S4.
