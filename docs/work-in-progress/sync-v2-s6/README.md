# Sync v2 S6.1 — presence and live Gateway

- Codex · `codex/sync-v2-s6-backend` · `G:/Projects/iqra-backend-sync-v2-s6`
- [Issue #190](https://github.com/Iqra-platform/Iqra/issues/190) · [approved live-sync contract](https://github.com/Iqra-platform/Iqra/blob/develop/docs/features/drive-gateway/live-sync.md)
- Started from backend develop `42b0733`, with S5 catalog commit cherry-picked (`345dbda`). Rebase after S4 contract and S5.1 integration. S3 Gateway Dev deployment is still blocked by authentication error 9106. Keep this PR draft until all earlier gates pass.

## Implementation and verification

- Authenticated shard calls record active distinct installs and return presence even on 304. The existing cached control settings provide TTL, global kill switch and per-plan socket cap. CORS exposes presence, revision and config-version header names. Matching the actual public config version remains [backend #72](https://github.com/Iqra-platform/iqra-backend/issues/72).
- Single-use 60-second tickets use 24 random bytes, are stored only as hashes in bounded memory, and are consumed before reauthorization and upgrade. A reader-routed DO accepts hibernatable sockets, serializes session/install attachments, provides edge ping/pong auto-response, and broadcasts revision and shard invalidations. New socket for the same install replaces its previous socket. Session sign-out, device revocation, account deletion, admin state/plan changes and budget-related suspension reconcile sockets after durable state commits. Global switches and cap changes are checked on authorized traffic and upgrades.
- Tests: Gateway typecheck, 14 contract tests, all 137 Gateway tests passed using `npm test -w gateway -- --maxWorkers=2`. OpenAPI lint passed with the expected 101 upgrade warning (no 2xx response). A local test covers actual ticket issue + replay rejection, Free plan denial, presence on conditional 304, valid upgrade, ping/pong, shard commit invalidation, revocation close 4401, TTL and ticket capacity. Preserves socket attachments after simulated loss of in-memory presence. The installed local runtime could not force eviction while the upgrade request retained an active reference; verify actual hibernation and zero-wake ping/pong in Dev two-device acceptance (see [Cloudflare WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)).

## Remaining before inclusion

- Rebase through earlier phases, rerun CI, validate global switch and socket budgets and confirm at least two synthetic Dev installs, including Android Cloudflare Access behavior. Do not change Cloudflare settings without owner approval. Actual WebSocket hibernation and cost validation require the deployed Gateway. Capture real Dev acceptance results before S6 completion.
