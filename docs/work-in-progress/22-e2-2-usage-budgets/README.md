# E2.2 SQLite usage budgets

[Issue #22](https://github.com/Iqra-platform/iqra-backend/issues/22). Implementer Codex. Branch `codex/e2-2-usage-budgets`. Owner approved local implementation and SQLite tests.

## Flow

The Gateway ledger adapter exposes the existing `reserve` and `commit` commands. The Reader Ledger validates the session, account state and relevant switch before accounting for the estimate. It checks all applicable budgets before committing the durable reservation and day counters in one SQLite transaction. An operation that exhausts its budget returns `rate_limited` with the relevant key and window reset.

The transfer and sync handlers use the estimate as an upper bound for external work. When actual usage is known, `commit` reduces the original estimate once. It never charges more than the reservation and never lowers counters below their recovery floors. An exact completion can leave the estimate as is. An interrupted transfer settles for the bytes sent, and a runtime restart before settlement leaves the estimate counted. A retry after the reservation's day was pruned has no effect. The E3 and E4 handlers will connect these ledger commands to Google Drive.

## Tables and windows

- `usage_day` contains the current-minute write and unit counters and the durable counts, bytes and Drive units by UTC date. It is the source for the daily and rolling seven-day limits and the monthly usage displayed by `/v1/me`.
- `usage_reservations` holds the initial units and bytes, UTC day, minute, install, operation kind and settlement state. `restore_start` binds a restore to the original install window. Deleting a usage day prunes its reservations.
- `restore_grants` holds bytes for each install's current 30-day restore window. A late settlement leaves a renewed window intact.
- `usage_seed_floors` holds recovery totals by UTC date, restored by the existing signed `PUT /internal/readers/{rk}/usage-seed` route. Reports can be retried. A seed can raise a floor, and a counter adjustment cannot lower the day below that floor.

Free profile requests and sync checks accumulate in memory and flush in the next successful usage transaction. They do not reserve Drive usage. The short-window sync check counter is advisory across restarts. Reader overrides, including their expiry, take precedence over per-plan values and defaults. The global feature switch still takes precedence over local values.

## Verification

The workerd tests cover reservation before an external-call fixture, concurrent reservations, commit retries after eviction, SQLite transaction rollback, over-estimate clamping, UTC windows, restore renewal, recovery seeding and session isolation. The additive tables keep the existing Reader Ledger schema version so it remains readable by earlier Gateway builds.
