package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.sql.Date;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminUsageReportController {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private static final LocalDate ALL_TIME = LocalDate.of(1, 1, 1);

    AdminUsageReportController(JdbcTemplate db, ObjectMapper json) {
        this.db = db;
        this.json = json;
    }

    record Snapshot(UUID id, LocalDate from, LocalDate through, Instant generatedAt,
                    JsonNode coverage, JsonNode metrics) {}

    @GetMapping("/admin/reports/usage")
    ResponseEntity<Snapshot> get(HttpServletRequest request, @RequestParam LocalDate from,
                                @RequestParam LocalDate through) {
        authorize(request, false);
        validate(from, through);
        return privateResponse(latest(from, through));
    }

    @PostMapping("/admin/reports/usage")
    @Transactional
    public ResponseEntity<Snapshot> refresh(HttpServletRequest request, @RequestParam LocalDate from,
                                             @RequestParam LocalDate through) {
        authorize(request, true);
        validate(from, through);

        db.execute("SET LOCAL statement_timeout = '5s'");
        Boolean acquired = db.queryForObject("SELECT pg_try_advisory_xact_lock(?)", Boolean.class, 7_913_370_013L);
        if (!Boolean.TRUE.equals(acquired)) throw new ResponseStatusException(HttpStatus.CONFLICT, "Report refresh in progress");
        var snapshot = latest(from, through);
        if (snapshot != null && snapshot.generatedAt().isAfter(Instant.now().minusSeconds(300))) {
            return privateResponse(snapshot);
        }

        var lastRefresh = db.query("SELECT generated_at FROM iqra.admin_report_snapshots ORDER BY generated_at DESC LIMIT 1",
                (row, index) -> row.getTimestamp(1).toInstant()).stream().findFirst();
        if (lastRefresh.isPresent() && lastRefresh.get().isAfter(Instant.now().minusSeconds(60))) {
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "Wait before refreshing another report");
        }
        // Report observed records only. A date with a report does not imply that all accounts have reported.
        var coverage = json.createObjectNode()
                .put("status", "observed_only")
                .put("timezone", "UTC")
                .put("allTime", from.equals(ALL_TIME))
                .put("requestedDays", from.equals(ALL_TIME) ? 0 : ChronoUnit.DAYS.between(from, through) + 1);
        var metrics = json.createObjectNode();
        db.query("""
                SELECT min(day) AS first_day, count(DISTINCT day) AS days, count(*) AS reports, count(DISTINCT account_id) AS accounts,
                       sum(sync_reads) AS reads, sum(sync_writes) AS writes, sum(sync_checks) AS checks,
                       sum(up_bytes) AS upload, sum(down_bytes) AS download, sum(drive_units) AS drive,
                       sum((sync_activity->>'journalOps')::bigint) AS journal_ops,
                       sum((sync_activity->>'checkpointRequests')::bigint) AS checkpoint_requests,
                       sum((sync_activity->>'checkpointUnits')::bigint) AS checkpoint_units
                FROM iqra.reader_usage_daily
                WHERE day >= ? AND day <= ?
                """, row -> {
            long reports = row.getLong("reports");
            coverage.put("daysWithSamples", row.getLong("days"));
            coverage.put("dailyReports", reports);
            if (reports > 0) {
                LocalDate first = row.getObject("first_day", LocalDate.class);
                coverage.put("firstObservedDay", first.toString());
                if (from.equals(ALL_TIME)) coverage.put("requestedDays", ChronoUnit.DAYS.between(first, through) + 1);
                metrics.put("observedAccounts", row.getLong("accounts"));
                metrics.set("syncReadOperations", json.valueToTree(row.getBigDecimal("reads")));
                metrics.set("syncWriteOperations", json.valueToTree(row.getBigDecimal("writes")));
                metrics.set("syncCheckOperations", json.valueToTree(row.getBigDecimal("checks")));
                metrics.set("bookUploadBytes", json.valueToTree(row.getBigDecimal("upload")));
                metrics.set("bookDownloadBytes", json.valueToTree(row.getBigDecimal("download")));
                metrics.set("driveUnits", json.valueToTree(row.getBigDecimal("drive")));
                if (row.getBigDecimal("journal_ops") != null) {
                    metrics.set("journalOps", json.valueToTree(row.getBigDecimal("journal_ops")));
                    metrics.set("checkpointRequests", json.valueToTree(row.getBigDecimal("checkpoint_requests")));
                    metrics.set("checkpointUnits", json.valueToTree(row.getBigDecimal("checkpoint_units")));
                }
            }
        }, Date.valueOf(from), Date.valueOf(through));

        var denials = json.createArrayNode();
        db.query("""
                SELECT limit_key, time_window, count(*) AS operations, count(DISTINCT account_id) AS accounts
                FROM iqra.usage_threshold_events
                WHERE blocked AND at >= ? AND at < ?
                GROUP BY limit_key, time_window ORDER BY limit_key, time_window
                """, row -> {
            denials.addObject().put("limitKey", row.getString("limit_key"))
                    .put("window", row.getString("time_window"))
                    .put("deniedOperations", row.getLong("operations"))
                    .put("deniedAccounts", row.getLong("accounts"));
        }, java.sql.Timestamp.from(from.atStartOfDay(ZoneOffset.UTC).toInstant()),
                java.sql.Timestamp.from(through.plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant()));
        db.query("""
                SELECT hits.key AS limit_key,sum(hits.value::bigint) AS operations,count(DISTINCT account_id) AS accounts
                FROM iqra.reader_usage_daily CROSS JOIN LATERAL jsonb_each_text(limit_hits) AS hits
                WHERE day BETWEEN ? AND ? AND hits.key IN ('readingSync.appendOpsPerMinute','readingSync.appendOpsPerDay')
                  AND hits.value::bigint>0 GROUP BY hits.key
                """, row -> {
            String key = row.getString("limit_key");
            denials.addObject().put("limitKey",key).put("window",key.endsWith("Minute") ? "minute" : "day")
                    .put("deniedOperations",row.getLong("operations")).put("deniedAccounts",row.getLong("accounts"));
        }, Date.valueOf(from), Date.valueOf(through));
        metrics.set("observedDenials", denials);

        var startAt = java.sql.Timestamp.from(from.atStartOfDay(ZoneOffset.UTC).toInstant());
        var endAt = java.sql.Timestamp.from(through.plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant());
        var measurements = json.createArrayNode();
        db.query("""
                WITH settled AS (
                    SELECT account_id, day, sample->>'limitKey' AS limit_key, sample->>'plan' AS plan, sample
                    FROM iqra.reader_usage_daily
                    CROSS JOIN LATERAL jsonb_array_elements(measurements) AS sample
                    WHERE day BETWEEN ? AND ?
                ), observed AS (
                    SELECT s.account_id, s.limit_key, s.plan,
                           threshold::integer AS threshold,
                           (s.sample->'reached') @> jsonb_build_array(threshold::integer) AS reached
                    FROM settled s
                    CROSS JOIN LATERAL jsonb_array_elements_text(s.sample->'configured') AS threshold
                    UNION ALL
                    SELECT e.account_id, e.limit_key, e.plan_code AS plan,
                           t.threshold,
                           (e.limit_value > 0 AND (e.value * 100.0 / e.limit_value) >= t.threshold) AS reached
                    FROM iqra.usage_threshold_events e
                    CROSS JOIN (VALUES (25), (50), (75), (90), (100)) AS t(threshold)
                    WHERE e.at >= ? AND e.at < ?
                      AND NOT EXISTS (
                          SELECT 1 FROM settled s
                          WHERE s.account_id = e.account_id
                            AND s.limit_key = e.limit_key
                            AND s.day = (e.at AT TIME ZONE 'UTC')::date
                      )
                )
                SELECT limit_key, threshold,
                    count(DISTINCT account_id) AS observed,
                    count(DISTINCT account_id) FILTER (WHERE reached) AS reached,
                    count(DISTINCT account_id) FILTER (WHERE plan='subscriber') AS subscriber_observed,
                    count(DISTINCT account_id) FILTER (WHERE plan='subscriber' AND reached) AS subscriber_reached,
                    count(DISTINCT account_id) FILTER (WHERE plan='free') AS free_observed,
                    count(DISTINCT account_id) FILTER (WHERE plan='free' AND reached) AS free_reached
                FROM observed GROUP BY limit_key, threshold ORDER BY limit_key, threshold
                """, row -> {
            measurements.addObject().put("limitKey", row.getString("limit_key")).put("threshold", row.getInt("threshold"))
                    .put("observedAccounts", row.getLong("observed")).put("reachedAccounts", row.getLong("reached"))
                    .put("subscriberObserved", row.getLong("subscriber_observed")).put("subscriberReached", row.getLong("subscriber_reached"))
                    .put("freeObserved", row.getLong("free_observed")).put("freeReached", row.getLong("free_reached"));
        }, Date.valueOf(from), Date.valueOf(through), startAt, endAt);
        metrics.set("settledThresholds", measurements);

        var activity = json.createObjectNode();
        db.query("""
                SELECT count(DISTINCT account_id) FILTER (WHERE day=?) AS dau,
                    count(DISTINCT account_id) FILTER (WHERE day=? AND activity->>'plan'='subscriber') AS dau_subscribers,
                    count(DISTINCT account_id) AS mau,
                    count(DISTINCT account_id) FILTER (WHERE activity->>'plan'='subscriber') AS mau_subscribers,
                    count(DISTINCT day) AS sampled_days
                FROM iqra.reader_usage_daily WHERE day BETWEEN ? AND ? AND activity IS NOT NULL
                """, row -> {
            activity.put("sampledDays", row.getLong("sampled_days"));
            if (row.getLong("sampled_days") > 0) {
                if (row.getLong("dau") > 0) activity.put("dau", row.getLong("dau")).put("dauSubscribers", row.getLong("dau_subscribers"));
                activity.put("mau", row.getLong("mau")).put("mauSubscribers", row.getLong("mau_subscribers"));
            }
        }, Date.valueOf(through), Date.valueOf(through), Date.valueOf(through.minusDays(29)), Date.valueOf(through));
        var countries = json.createArrayNode();
        db.query("""
                WITH latest AS (
                    SELECT DISTINCT ON (account_id) account_id, activity->>'country' AS country, activity->>'plan' AS plan
                    FROM iqra.reader_usage_daily
                    WHERE day BETWEEN ? AND ? AND activity IS NOT NULL ORDER BY account_id,day DESC
                )
                SELECT country,count(*) AS accounts,count(*) FILTER (WHERE plan='subscriber') AS subscribers
                FROM latest GROUP BY country ORDER BY accounts DESC,country NULLS LAST
                """, row -> {
            var item = countries.addObject().put("accounts", row.getLong("accounts")).put("subscribers", row.getLong("subscribers"));
            item.put("country", row.getString("country"));
        }, Date.valueOf(from), Date.valueOf(through));
        activity.set("countries", countries);
        metrics.set("activity", activity);
        var trend = json.createArrayNode();
        // At most fourteen intervals. Each interval counts distinct observed foreground accounts.
        db.query("""
                WITH selected AS (
                    SELECT day, account_id FROM iqra.reader_usage_daily
                    WHERE day BETWEEN ? AND ? AND activity IS NOT NULL
                ), bounds AS (
                    SELECT min(day) AS first, greatest(1,ceil((?::date - min(day) + 1)/14.0)::integer) AS width FROM selected
                )
                SELECT first + ((day-first)/width)*width AS bucket, count(DISTINCT account_id) AS accounts
                FROM selected CROSS JOIN bounds GROUP BY bucket ORDER BY bucket
                """, row -> { trend.addObject().put("date",row.getDate("bucket").toLocalDate().toString()).put("accounts",row.getLong("accounts")); },
                Date.valueOf(from),Date.valueOf(through),Date.valueOf(through));
        activity.set("trend",trend);


        var enrollment = json.createArrayNode();
        db.query("""
                SELECT source,count(*) AS records,count(DISTINCT account_id) AS accounts
                FROM iqra.subscriptions WHERE created_at>=? AND created_at<?
                GROUP BY source ORDER BY source
                """, row -> { enrollment.addObject().put("source",row.getString("source"))
                    .put("records",row.getLong("records")).put("accounts",row.getLong("accounts")); }, startAt, endAt);
        db.query("""
                SELECT count(*) AS records,count(DISTINCT account_id) AS accounts
                FROM iqra.coupon_redemptions WHERE redeemed_at>=? AND redeemed_at<?
                """, row -> { enrollment.addObject().put("source","coupon").put("records",row.getLong("records"))
                    .put("accounts",row.getLong("accounts")); }, startAt, endAt);
        metrics.set("subscriptionStarts", enrollment);
        db.query("""
                SELECT count(*) AS accounts,
                    count(*) FILTER (WHERE a.plan_code<>'free' OR c.account_id IS NOT NULL) AS subscribers,
                    count(*) FILTER (WHERE a.plan_code='free' AND c.account_id IS NOT NULL) AS coupon_accounts
                FROM iqra.accounts a LEFT JOIN iqra.confirmed_coupon_access c ON c.account_id=a.id
                WHERE a.identity_observed AND a.deleted_at IS NULL AND a.state<>'deleting'
                """, row -> {
            var current = metrics.putObject("currentAccounts");
            current.put("total", row.getLong("accounts")).put("subscribers", row.getLong("subscribers"))
                    .put("couponAccounts", row.getLong("coupon_accounts"));
        });

        var current = (com.fasterxml.jackson.databind.node.ObjectNode) metrics.path("currentAccounts");
        db.query("""
                SELECT count(*) AS new_accounts FROM iqra.accounts
                WHERE identity_observed AND deleted_at IS NULL AND created_at>=? AND created_at<?
                """, row -> { current.put("newAccounts",row.getLong("new_accounts")); },startAt,endAt);
        var attention = metrics.putObject("attention");
        db.query("""
                SELECT
                  (SELECT count(*) FROM iqra.support_tickets WHERE status<>'closed') AS messages,
                  (SELECT count(*) FROM iqra.subscriptions WHERE status='past_due') AS past_due,
                  (SELECT count(DISTINCT account_id) FROM iqra.usage_threshold_events
                    WHERE blocked AND limit_key='books.up.bytesPerDay' AND at>=? AND at<?) AS upload_denials
                """, row -> {
            attention.put("openMessages",row.getLong("messages")).put("pastDue",row.getLong("past_due"))
                    .put("uploadDenials",row.getLong("upload_denials"));
        },java.sql.Timestamp.from(LocalDate.now(ZoneOffset.UTC).atStartOfDay(ZoneOffset.UTC).toInstant()),
           java.sql.Timestamp.from(LocalDate.now(ZoneOffset.UTC).plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant()));
        var collections = json.createArrayNode();
        // Never mix currencies or test effects. Preserve exact integer minor units.
        db.query("""
                WITH live AS (
                    SELECT currency,kind,amount_minor,(occurred_at AT TIME ZONE 'UTC')::date AS day
                    FROM iqra.billing_effects WHERE environment='live' AND occurred_at>=? AND occurred_at<?
                ), bounds AS (
                    SELECT min(day) AS first,greatest(1,ceil((?::date-min(day)+1)/14.0)::integer) AS width FROM live
                )
                SELECT currency,first+((day-first)/width)*width AS bucket,
                    COALESCE(sum(amount_minor) FILTER (WHERE kind='capture'),0)::text AS gross,
                    COALESCE(sum(amount_minor) FILTER (WHERE kind='refund'),0)::text AS refunds,
                    count(*) FILTER (WHERE kind IN ('dispute','reversal')) AS review,
                    count(*) FILTER (WHERE kind='failed') AS failures
                FROM live CROSS JOIN bounds GROUP BY currency,bucket ORDER BY currency,bucket
                """, row -> {
            collections.addObject().put("currency",row.getString("currency").trim()).put("date",row.getDate("bucket").toLocalDate().toString())
                    .put("grossMinor",row.getString("gross")).put("refundMinor",row.getString("refunds"))
                    .put("review",row.getLong("review")).put("failures",row.getLong("failures"));
        },startAt,endAt,Date.valueOf(through));
        metrics.set("collections",collections);

        UUID id = UUID.randomUUID();
        db.update("""
                INSERT INTO iqra.admin_report_snapshots
                (id, kind, period_from, period_through, reporting_zone, format_version, generated_at, coverage, metrics)
                VALUES (?, 'usage', ?, ?, 'UTC', 1, CURRENT_TIMESTAMP, ?::jsonb, ?::jsonb)
                """, id, Date.valueOf(from), Date.valueOf(through), coverage.toString(), metrics.toString());
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, before, after)
                VALUES (?, ?, 'report.refresh', 'admin_report', ?, 'Manual report refresh', '{}'::jsonb, ?::jsonb)
                """, UUID.randomUUID(), request.getAttribute("iqra.admin.email"), id.toString(),
                json.createObjectNode().put("from", from.toString()).put("through", through.toString()).toString());
        return privateResponse(latest(from, through));
    }

    private Snapshot latest(LocalDate from, LocalDate through) {
        return db.query("""
                    SELECT id, generated_at, coverage, metrics FROM iqra.admin_report_snapshots
                    WHERE kind = 'usage' AND period_from = ? AND period_through = ?
                      AND reporting_zone = 'UTC' AND format_version = 1
                    ORDER BY generated_at DESC, id DESC LIMIT 1
                    """, (row, index) -> {
                    try {
                        return new Snapshot(row.getObject("id", UUID.class), from, through,
                                row.getTimestamp("generated_at").toInstant(),
                                json.readTree(row.getString("coverage")), json.readTree(row.getString("metrics")));
                    } catch (com.fasterxml.jackson.core.JsonProcessingException invalid) {
                        throw new IllegalStateException("Invalid saved report");
                    }
                }, Date.valueOf(from), Date.valueOf(through)).stream().findFirst().orElse(null);
    }

    private static void validate(LocalDate from, LocalDate through) {
        if (from.getYear() < 1 || through.isBefore(from) || through.isAfter(LocalDate.now(ZoneOffset.UTC))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Use UTC days up through today");
        }
    }

    private static void authorize(HttpServletRequest request, boolean write) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && (write || !"support".equals(role))) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
    }

    private static ResponseEntity<Snapshot> privateResponse(Snapshot snapshot) {
        return snapshot == null ? ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build()
                : ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(snapshot);
    }
}
