# E2.3 Automatic protection ladder

[Issue #24](https://github.com/Iqra-platform/iqra-backend/issues/24). Owner approved implementation and SQLite verification. Implementer Codex. Branch `codex/e2-3-protection`.

## Usage evidence

The Reader Ledger checks the effective budget before admitting a reservation. On success it records configured threshold times in `usage_day.marks` in the same UPDATE as the usage. The daily summary keeps the highest threshold and its first timestamp. Per-window crossings prevent a settled estimate and later recrossing from recording the same mark again. The `restore_usage_marks` table keeps each install's threshold times for its current restore window.

The exact budget is allowed and can produce a 100 percent mark. An attempt above it returns `429 rate_limited`, increments `usage_day.limit_hits`, and queues `limit.hit`. It does not charge the estimate. Recording the hit, evaluating the ladder, updating `account` and queuing any `account.state` or `abuse.flag` events are atomic.

## State changes

The configured number of hits in an epoch hour, or a daily booked amount above the configured throttle multiple, sets `throttled` for 24 hours at half the ordinary budgets. A new flag within seven days, or a daily booked amount above the suspend multiple, sets `suspended` for the configured duration. Median comparisons use booked daily units and download bytes, with floors of 5,000 units and 100 MB. The signed Control settings accept per-plan `ladder.medianDriveUnits` and `ladder.medianDownBytes`. Session settings are unaffected by the throttle.

Successful authenticated access expires a timed restriction and emits an `account.state` event. Existing sessions and profile reads remain available during a suspension so the app can explain it. Costed operations fail with `403 account_suspended`. Alarm-driven expiry and outbound delivery are part of E2.4. The requested implementation covers the automatic ladder. Administrative blocking and provider grant revocation are separate.

## Verification

The workerd tests cover threshold configuration, first crossing, exact-cap and over-cap behavior, atomic rollback, throttle and half budgets, repeat suspension, expiry, median floors and limits, and a renewed restore window. Dev deployment requires separate owner approval.
