package org.iqra.controlplane.support;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class SupportTickets {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final Clock clock;
    private final Limits limits;

    @Autowired
    SupportTickets(JdbcTemplate db, ObjectMapper json,
                   @Value("${iqra.support.cooldown-seconds:60}") int cooling,
                   @Value("${iqra.support.per-hour:3}") int hour,
                   @Value("${iqra.support.per-day:5}") int day) {
        this(db, json, Clock.systemUTC(), new Limits(cooling, hour, day));
    }

    SupportTickets(JdbcTemplate db, ObjectMapper json, Clock clock, Limits limits) {
        this.db = db;
        this.json = json;
        this.clock = clock;
        this.limits = limits;
    }

    record Limits(int cooling, int hour, int day) {
        Limits {
            if (cooling < 10 || cooling > 3600 || hour < 1 || hour > 60 || day < hour || day > 200) {
                throw new IllegalArgumentException("Invalid support quota");
            }
        }

        Instant retryAt(Instant now, List<Instant> accepted) {
            if (accepted.isEmpty()) return now;
            Instant next = later(now, accepted.getFirst().plusSeconds(cooling));
            if (accepted.size() >= hour) next = later(next, accepted.get(hour - 1).plusSeconds(3600));
            if (accepted.size() >= day) next = later(next, accepted.get(day - 1).plusSeconds(86400));
            return next;
        }

        private static Instant later(Instant one, Instant two) {
            return one.isAfter(two) ? one : two;
        }
    }

    record Receipt(UUID id, long reference, String status, Instant createdAt, long revision) {}
    record Ticket(UUID id, long reference, String kind, String subject, String status,
                  long revision, Instant createdAt, Instant updatedAt, String steps, JsonNode diagnostics) {}
    record Message(UUID id, String authorKind, String body, Instant createdAt) {}
    record Detail(UUID id, long reference, String kind, String subject, String status, long revision,
                  Instant createdAt, Instant updatedAt, String steps, JsonNode diagnostics, List<Message> messages) {}
    record Cursor(OffsetDateTime at, UUID id) {}
    record Page<T>(List<T> items, String nextCursor) {}
    record Existing(String hash, Receipt result) {}

    @Transactional
    public Receipt create(SupportInput.Reader reader, SupportInput.Create request) {
        lockAccount(reader);
        String hash = hash("create", json.valueToTree(request));
        Receipt replay = replay(reader.id(), request.key(), hash);
        if (replay != null) return replay;
        Instant now = clock.instant();
        enforceQuota(reader.id(), now);
        UUID id = UUID.randomUUID();
        long reference = db.queryForObject("""
                INSERT INTO iqra.support_tickets(id, account_id, kind, subject, steps, diagnostics, status,
                    revision, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?::jsonb, 'new', 1, ?, ?) RETURNING reference
                """, Long.class, id, reader.id(), request.kind(), request.subject(), request.steps(),
                request.diagnostics(), ts(now), ts(now));
        append(id, 1, "reader", request.body(), now);
        return saveReceipt(reader.id(), request.key(), hash, now, new Receipt(id, reference, "new", now, 1));
    }

    @Transactional
    public Receipt followUp(SupportInput.Reader reader, SupportInput.FollowUp request) {
        lockAccount(reader);
        String hash = hash("follow-up", json.valueToTree(request));
        Receipt replay = replay(reader.id(), request.key(), hash);
        if (replay != null) return replay;
        Ticket ticket = ticket(reader.id(), request.id(), true);
        if (ticket.revision() != request.revision() || !ticket.status().equals("needs_details")) throw conflict();
        Instant now = clock.instant();
        enforceQuota(reader.id(), now);
        long revision = ticket.revision() + 1;
        append(ticket.id(), revision, "reader", request.body(), now);
        update(ticket.id(), "in_review", revision, now);
        return saveReceipt(reader.id(), request.key(), hash, now,
                new Receipt(ticket.id(), ticket.reference(), "in_review", ticket.createdAt(), revision));
    }

    @Transactional
    public Page<Ticket> list(SupportInput.Reader reader, Cursor cursor, int limit) {
        lockAccount(reader);
        return listTickets(reader.id(), null, null, null, cursor, limit);
    }

    @Transactional
    public Detail detail(SupportInput.Reader reader, UUID id) {
        lockAccount(reader);
        return detailOf(ticket(reader.id(), id, false));
    }

    Page<Ticket> listTickets(UUID account, String kind, String status, Long reference, Cursor cursor, int limit) {
        var rows = db.query("""
                SELECT * FROM iqra.support_tickets
                WHERE (?::uuid IS NULL OR account_id = ?)
                  AND (?::text IS NULL OR kind = ?)
                  AND (?::text IS NULL OR status = ?)
                  AND (?::bigint IS NULL OR reference = ?)
                  AND (?::timestamptz IS NULL OR (updated_at, id) < (?, ?))
                ORDER BY updated_at DESC, id DESC LIMIT ?
                """, (row, index) -> mapTicket(row, false), account, account, kind, kind, status, status,
                reference, reference, cursor == null ? null : cursor.at(), cursor == null ? null : cursor.at(),
                cursor == null ? null : cursor.id(), limit + 1);
        if (rows.size() <= limit) return new Page<>(rows, null);
        Ticket tail = rows.get(limit - 1);
        return new Page<>(rows.subList(0, limit), tail.updatedAt() + "/" + tail.id());
    }

    Detail detailOf(Ticket ticket) {
        var messages = db.query("""
                SELECT id, author_kind, body, created_at FROM iqra.support_messages
                WHERE ticket_id = ? ORDER BY ordinal
                """, (row, index) -> new Message(row.getObject("id", UUID.class), row.getString("author_kind"),
                row.getString("body"), row.getObject("created_at", OffsetDateTime.class).toInstant()), ticket.id());
        return new Detail(ticket.id(), ticket.reference(), ticket.kind(), ticket.subject(), ticket.status(),
                ticket.revision(), ticket.createdAt(), ticket.updatedAt(), ticket.steps(), ticket.diagnostics(), messages);
    }

    Ticket ticket(UUID account, UUID id, boolean lock) {
        String query = "SELECT * FROM iqra.support_tickets WHERE id = ? AND (?::uuid IS NULL OR account_id = ?)";
        return db.query(query + (lock ? " FOR UPDATE" : ""), (row, index) -> mapTicket(row, true), id, account, account)
                .stream().findFirst().orElseThrow(() -> new SupportException(404, "not_found"));
    }

    private Ticket mapTicket(java.sql.ResultSet row, boolean details) throws java.sql.SQLException {
        return new Ticket(row.getObject("id", UUID.class), row.getLong("reference"), row.getString("kind"),
                row.getString("subject"), row.getString("status"), row.getLong("revision"),
                row.getObject("created_at", OffsetDateTime.class).toInstant(),
                row.getObject("updated_at", OffsetDateTime.class).toInstant(),
                details ? row.getString("steps") : null, details ? read(row.getString("diagnostics")) : null);
    }

    void lockAccount(SupportInput.Reader reader) {
        var states = db.queryForList("""
                SELECT state FROM iqra.accounts WHERE id = ? AND rk = ? AND identity_observed
                    AND deleted_at IS NULL FOR UPDATE
                """, String.class, reader.id(), reader.routingKey());
        if (states.isEmpty()) throw new SupportException(503, "support_account_pending");
        if (!List.of("active", "throttled").contains(states.getFirst())) {
            throw new SupportException(403, "support_account_unavailable");
        }
    }

    void append(UUID ticket, long revision, String author, String text, Instant now) {
        db.update("""
                INSERT INTO iqra.support_messages(id, ticket_id, ordinal, author_kind, body, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """, UUID.randomUUID(), ticket, revision, author, text, ts(now));
    }

    void update(UUID id, String status, long revision, Instant now) {
        db.update("UPDATE iqra.support_tickets SET status = ?, revision = ?, updated_at = ? WHERE id = ?",
                status, revision, ts(now), id);
    }

    private void enforceQuota(UUID account, Instant now) {
        var accepted = db.query("""
                SELECT accepted_at FROM iqra.support_receipts WHERE account_id = ? AND accepted_at > ?
                ORDER BY accepted_at DESC LIMIT ?
                """, (row, index) -> row.getObject(1, OffsetDateTime.class).toInstant(), account,
                ts(now.minusSeconds(86400)), limits.day());
        Instant retryAt = limits.retryAt(now, accepted);
        if (retryAt.isAfter(now)) {
            long retryAfter = Duration.between(now, retryAt).plusNanos(999_999_999).getSeconds();
            throw new SupportException(429, "support_rate_limited", retryAt, retryAfter);
        }
    }

    private Receipt replay(UUID account, String key, String hash) {
        var existing = db.query("""
                SELECT request_hash, response FROM iqra.support_receipts WHERE account_id = ? AND key = ?
                """, (row, index) -> new Existing(row.getString(1), json.convertValue(read(row.getString(2)), Receipt.class)),
                account, key);
        if (existing.isEmpty()) return null;
        if (!existing.getFirst().hash().equals(hash)) throw conflict();
        return existing.getFirst().result();
    }

    private Receipt saveReceipt(UUID account, String key, String hash, Instant now, Receipt receipt) {
        db.update("""
                INSERT INTO iqra.support_receipts(account_id, key, request_hash, ticket_id, accepted_at, response)
                VALUES (?, ?, ?, ?, ?, ?::jsonb)
                """, account, key, hash, receipt.id(), ts(now), json.valueToTree(receipt).toString());
        return receipt;
    }

    private JsonNode read(String value) {
        if (value == null) return null;
        try {
            return json.readTree(value);
        } catch (com.fasterxml.jackson.core.JsonProcessingException invalid) {
            throw new IllegalStateException("Invalid stored support record", invalid);
        }
    }

    static String hash(String action, JsonNode payload) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest((action + ":" + payload).getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    static OffsetDateTime ts(Instant instant) {
        return instant.atOffset(ZoneOffset.UTC);
    }

    static SupportException conflict() {
        return new SupportException(409, "support_conflict");
    }
}
