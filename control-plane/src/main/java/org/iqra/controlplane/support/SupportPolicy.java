package org.iqra.controlplane.support;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class SupportPolicy {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final SupportTickets.Limits defaults;

    SupportPolicy(JdbcTemplate db, ObjectMapper json,
                  @Value("${iqra.support.cooldown-seconds:60}") int cooldown,
                  @Value("${iqra.support.per-hour:3}") int hour,
                  @Value("${iqra.support.per-day:5}") int day) {
        this.db = db;
        this.json = json;
        this.defaults = new SupportTickets.Limits(cooldown, hour, day);
    }

    record Snapshot(long revision, int cooldownSeconds, int perHour, int perDay) {
        SupportTickets.Limits limits() {
            return new SupportTickets.Limits(cooldownSeconds, perHour, perDay);
        }
    }

    Snapshot current() { return read(""); }

    // Ticket submissions already hold their account lock. Share the policy row across readers
    // until their transaction finishes so an edit cannot overtake an in-flight decision.
    SupportTickets.Limits forAcceptedWrite() { return read(" FOR SHARE").limits(); }

    @Transactional
    public Snapshot replace(String actor, String reason, long revision, SupportTickets.Limits policy) {
        Snapshot before = read(" FOR UPDATE");
        if (before.revision() != revision) throw SupportTickets.conflict();
        if (before.limits().equals(policy)) return before;
        if (revision >= 9_007_199_254_740_991L) throw SupportTickets.conflict();

        Snapshot after = snapshot(revision + 1, policy);
        db.update("""
                UPDATE iqra.support_policy SET revision=?, cooldown_seconds=?, per_hour=?, per_day=? WHERE id
                """, after.revision(), after.cooldownSeconds(), after.perHour(), after.perDay());
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, before, after)
                VALUES (?, ?, 'support_policy.updated', 'support_policy', 'global', ?, ?::jsonb, ?::jsonb)
                """, UUID.randomUUID(), actor, reason, json.valueToTree(before).toString(), json.valueToTree(after).toString());
        return after;
    }

    private Snapshot read(String lock) {
        return db.queryForObject("SELECT revision, cooldown_seconds, per_hour, per_day FROM iqra.support_policy WHERE id"
                + lock, (row, index) -> {
                    long revision = row.getLong("revision");
                    return revision == 0 ? snapshot(revision, defaults)
                            : new Snapshot(revision, row.getInt("cooldown_seconds"), row.getInt("per_hour"), row.getInt("per_day"));
                });
    }

    private static Snapshot snapshot(long revision, SupportTickets.Limits limits) {
        return new Snapshot(revision, limits.cooling(), limits.hour(), limits.day());
    }
}
