package org.iqra.controlplane.ingest;

import com.fasterxml.jackson.databind.JsonNode;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class EventIngest {
    private static final List<String> INT_USAGE = List.of("syncChecks", "syncWrites", "syncReads", "syncConflicts",
            "otherRequests", "driveUnits", "downCount", "upCount", "calendarCalls");
    private final JdbcTemplate db;

    EventIngest(JdbcTemplate db) {
        this.db = db;
    }

    record Result(int accepted, int duplicates, List<Integer> invalidIndices) {}
    private record Account(String reader, boolean deleted) {}

    @Transactional
    public Result persist(EventBatch.Result batch) {
        var invalid = new ArrayList<Integer>();
        for (var problem : batch.invalid()) {
            deadLetter(problem);
            invalid.add(problem.index());
        }
        int accepted = 0;
        int duplicates = 0;
        for (var event : batch.events()) {
            JsonNode data = event.data();
            boolean dailyOverflow = "usage.daily".equals(event.kind())
                    && INT_USAGE.stream().anyMatch(name -> !data.path(name).canConvertToInt());
            boolean governorOverflow = "governor.daily".equals(event.kind())
                    && (data.path("deferMinutes").asLong() > 1440 || data.path("essentialMinutes").asLong() > 1440);
            if (dailyOverflow || governorOverflow) {
                deadLetter(new EventBatch.Invalid(event.index(), event.id(), event.kind(), "counter_out_of_range"));
                invalid.add(event.index());
                continue;
            }
            int claimed = db.update("""
                    INSERT INTO iqra.processed_events(event_id, kind) VALUES (?, ?) ON CONFLICT DO NOTHING
                    """, event.id(), event.kind());
            if (claimed == 0) {
                duplicates++;
                continue;
            }
            if ("governor.daily".equals(event.kind())) {
                governor(event);
                accepted++;
                continue;
            }
            UUID id = UUID.fromString(data.path("accountId").asText());
            String reader = data.path("rk").asText();
            Account account = lockGeneration(id, reader, data);
            if (!account.reader().equals(reader)) {
                db.update("DELETE FROM iqra.processed_events WHERE event_id = ?", event.id());
                deadLetter(new EventBatch.Invalid(event.index(), event.id(), event.kind(), "account_routing_mismatch"));
                invalid.add(event.index());
                continue;
            }
            if (!account.deleted()) apply(id, event);
            accepted++;
        }
        return new Result(accepted, duplicates, invalid.stream().sorted().toList());
    }

    private Account lockGeneration(UUID id, String reader, JsonNode data) {
        db.update("""
                INSERT INTO iqra.accounts(id, rk, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING
                """, id, reader, time(data, "at"));
        return db.queryForObject("""
                SELECT rk, deleted_at IS NOT NULL AS deleted FROM iqra.accounts WHERE id = ? FOR UPDATE
                """, (row, index) -> new Account(row.getString("rk"), row.getBoolean("deleted")), id);
    }

    private void apply(UUID account, EventBatch.Event event) {
        JsonNode data = event.data();
        switch (event.kind()) {
            case "account.created" -> db.update("""
                    UPDATE iqra.accounts SET email = ?, created_at = ?, plan_code = ?, identity_observed = true
                    WHERE id = ? AND NOT identity_observed
                    """, data.path("email").asText(), time(data, "createdAt"), data.path("plan").asText(), account);
            case "account.deleted" -> delete(account, data);
            case "account.state" -> db.update("""
                    UPDATE iqra.accounts SET state = ?, state_event_id = ?
                    WHERE id = ? AND (state_event_id IS NULL OR state_event_id COLLATE "C" < ?)
                    """, data.path("to").asText(), event.id(), account, event.id());
            case "abuse.flag" -> db.update("""
                    INSERT INTO iqra.abuse_cases(id, account_id, opened_at, trigger)
                    VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
                    """, UUID.nameUUIDFromBytes(("abuse:" + event.id()).getBytes(StandardCharsets.UTF_8)),
                    account, time(data, "at"), data.path("rule").asText());
            case "limit.hit" -> db.update("""
                    INSERT INTO iqra.usage_threshold_events(event_id, account_id, at, plan_code,
                        limit_key, time_window, pct, value, limit_value, blocked)
                    SELECT ?, id, ?, plan_code, ?, ?, 100, ?, ?, true FROM iqra.accounts WHERE id = ?
                    ON CONFLICT (event_id) DO NOTHING
                    """, event.id(), time(data, "at"), data.path("limit").asText(), data.path("window").asText(),
                    data.path("value").asLong(), data.path("limitValue").asLong(), account);
            case "usage.daily" -> daily(account, event);
            default -> throw new IllegalStateException("Encountered an unhandled Gateway event kind");
        }
    }

    private void delete(UUID account, JsonNode data) {
        db.update("UPDATE iqra.accounts SET email=NULL, last_country=NULL, country_observed_on=NULL, deleted_at=? WHERE id=?", time(data, "deletedAt"), account);
        db.update("DELETE FROM iqra.notification_preferences WHERE account_id=?", account);
        db.update("DELETE FROM iqra.campaign_inbox WHERE account_id=?", account);
        db.update("DELETE FROM iqra.campaign_preview_accounts WHERE account_id=?", account);
        db.update("DELETE FROM iqra.support_tickets WHERE account_id=?", account);
        db.update("DELETE FROM iqra.reader_usage_daily_event_ids WHERE account_id=?", account);
        db.update("DELETE FROM iqra.reader_usage_monthly WHERE account_id=?", account);
        db.update("DELETE FROM iqra.usage_threshold_events WHERE account_id=?", account);
    }

    private void daily(UUID account, EventBatch.Event event) {
        JsonNode d = event.data();
        LocalDate day = LocalDate.parse(d.path("day").asText());
        int claim = db.update("""
                INSERT INTO iqra.reader_usage_daily_event_ids(event_id, account_id, day)
                VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING
                """, event.id(), account, day);
        if (claim == 0) return;
        int updated = db.update("""
                INSERT INTO iqra.reader_usage_daily AS usage (account_id, day, event_id, plan_code,
                    sync_checks, sync_writes, sync_reads, sync_conflicts, other_requests, drive_units, down_count,
                    down_bytes, restore_bytes, up_count, up_bytes, calendar_calls, shard_bytes_up, limit_hits, max_pct, measurements, activity, sync_activity)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb)
                ON CONFLICT (account_id, day) DO UPDATE SET
                    event_id=excluded.event_id, plan_code=excluded.plan_code, sync_checks=excluded.sync_checks,
                    sync_writes=excluded.sync_writes, sync_reads=excluded.sync_reads, sync_conflicts=excluded.sync_conflicts,
                    other_requests=excluded.other_requests, drive_units=excluded.drive_units, down_count=excluded.down_count,
                    down_bytes=excluded.down_bytes, restore_bytes=excluded.restore_bytes, up_count=excluded.up_count,
                    up_bytes=excluded.up_bytes, calendar_calls=excluded.calendar_calls, shard_bytes_up=excluded.shard_bytes_up,
                    limit_hits=excluded.limit_hits, max_pct=excluded.max_pct, measurements=excluded.measurements, activity=excluded.activity, sync_activity=excluded.sync_activity
                WHERE excluded.event_id COLLATE "C" > usage.event_id COLLATE "C"
                """, account, day, event.id(), d.path("plan").asText(), d.path("syncChecks").asInt(),
                d.path("syncWrites").asInt(), d.path("syncReads").asInt(), d.path("syncConflicts").asInt(),
                d.path("otherRequests").asInt(), d.path("driveUnits").asInt(), d.path("downCount").asInt(),
                d.path("downBytes").asLong(), d.path("restoreBytes").asLong(), d.path("upCount").asInt(),
                d.path("upBytes").asLong(), d.path("calendarCalls").asInt(), d.path("shardBytesUp").asLong(),
                d.path("limitHits").toString(), d.path("marks").toString(), d.has("measurements") ? d.path("measurements").toString() : null, d.has("activity") ? d.path("activity").toString() : null, d.has("syncActivity") ? d.path("syncActivity").toString() : null);
        if (updated > 0 && d.has("activity")) db.update("""
                UPDATE iqra.accounts SET last_country=?, country_observed_on=?
                WHERE id=? AND deleted_at IS NULL AND (country_observed_on IS NULL OR country_observed_on<=?)
                """, d.path("activity").path("country").textValue(), day, account, day);
    }

    private void governor(EventBatch.Event event) {
        JsonNode d = event.data();
        db.update("""
                INSERT INTO iqra.governor_daily AS daily
                    (day, shard, drive_units, egress_bytes, peak_units_per_min, defer_minutes, essential_minutes, report_event_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (day, shard) DO UPDATE SET drive_units=excluded.drive_units,
                    egress_bytes=excluded.egress_bytes, peak_units_per_min=excluded.peak_units_per_min,
                    defer_minutes=excluded.defer_minutes, essential_minutes=excluded.essential_minutes,
                    report_event_id=excluded.report_event_id
                WHERE daily.report_event_id IS NULL OR excluded.report_event_id COLLATE "C" > daily.report_event_id COLLATE "C"
                """, LocalDate.parse(d.path("day").asText()), d.path("shard").asInt(), d.path("driveUnits").asLong(),
                d.path("egressBytes").asLong(), d.path("peakUnitsPerMin").asLong(), d.path("deferMinutes").asInt(),
                d.path("essentialMinutes").asInt(), event.id());
    }

    private void deadLetter(EventBatch.Invalid invalid) {
        db.update("""
                INSERT INTO iqra.ingest_dead_letters(id, message_index, event_id, event_kind, reason_code)
                VALUES (?, ?, ?, ?, ?)
                """, UUID.randomUUID(), invalid.index(), invalid.id(), invalid.kind(), invalid.reason());
    }

    private static java.time.OffsetDateTime time(JsonNode data, String field) {
        return Instant.ofEpochMilli(data.path(field).asLong()).atOffset(ZoneOffset.UTC);
    }
}
