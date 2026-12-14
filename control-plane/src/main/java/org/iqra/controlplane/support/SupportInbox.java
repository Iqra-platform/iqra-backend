package org.iqra.controlplane.support;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;
import org.iqra.controlplane.security.ServiceSignatures;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Account-scoped feed of support events, ready to be combined with other inbox sources. */
@Service
@Profile("service")
class SupportInbox {
    private static final String CUTOFF_PATH = "/internal/support/read-cutoff";
    private final JdbcTemplate db;
    private final SupportTickets tickets;
    private final ServiceSignatures signatures;

    SupportInbox(JdbcTemplate db, SupportTickets tickets, ServiceSignatures signatures) {
        this.db = db;
        this.tickets = tickets;
        this.signatures = signatures;
    }

    record Target(String kind, UUID ticketId) {}
    record Item(UUID id, String title, String body, String source, Target target, Instant readAt, Instant createdAt) {}
    record Feed(List<Item> items, String nextCursor, long unreadCount, String cutoff) {}

    @Transactional
    public Feed list(SupportInput.Reader reader, SupportTickets.Cursor cursor, int limit, boolean unread, String locale) {
        tickets.lockAccount(reader);
        UUID account = reader.id();
        boolean arabic = "ar".equals(locale);
        var rows = db.query("""
                SELECT id, ticket_id, created_at, read_at FROM iqra.support_updates WHERE account_id = ?
                  AND (NOT ? OR read_at IS NULL)
                  AND (?::timestamptz IS NULL OR (created_at, id) < (?, ?))
                ORDER BY created_at DESC, id DESC LIMIT ?
                """, (row, index) -> {
            var read = row.getObject("read_at", OffsetDateTime.class);
            return new Item(row.getObject("id", UUID.class), arabic ? "تحديث على طلبك" : "Your request was updated",
                    arabic ? "افتح طلبك للاطلاع على التحديث." : "Open your request to see the update.",
                    "support", new Target("support", row.getObject("ticket_id", UUID.class)),
                    read == null ? null : read.toInstant(), row.getObject("created_at", OffsetDateTime.class).toInstant());
        }, account, unread, cursor == null ? null : cursor.at(), cursor == null ? null : cursor.at(),
                cursor == null ? null : cursor.id(), limit + 1);
        String nextCursor = null;
        if (rows.size() > limit) {
            var tail = rows.get(limit - 1);
            nextCursor = tail.createdAt() + "/" + tail.id();
            rows = rows.subList(0, limit);
        }
        long unreadCount = db.queryForObject("""
                SELECT count(*) FROM iqra.support_updates WHERE account_id = ? AND read_at IS NULL
                """, Long.class, account);
        long ordinal = db.queryForObject("""
                SELECT coalesce(max(ordinal), 0) FROM iqra.support_updates WHERE account_id = ?
                """, Long.class, account);
        String signed = signatures.sign("v1", "POST", CUTOFF_PATH, anchor(reader, ordinal), Instant.now());
        return new Feed(rows, nextCursor, unreadCount, ordinal + "/" + signed);
    }

    @Transactional
    public void mark(SupportInput.Reader reader, List<UUID> ids, String through) {
        tickets.lockAccount(reader);
        Instant now = Instant.now();
        if (through != null) {
            var pieces = through.split("/", -1);
            if (pieces.length != 2 || !pieces[0].matches("[0-9]{1,19}")) throw SupportInput.invalid();
            long ordinal;
            try {
                ordinal = Long.parseLong(pieces[0]);
            } catch (NumberFormatException invalid) {
                throw SupportInput.invalid();
            }
            if (!signatures.verify("v1", pieces[1], "POST", CUTOFF_PATH, anchor(reader, ordinal), now)) {
                throw new SupportException(409, "support_inbox_cutoff_expired");
            }
            db.update("""
                    UPDATE iqra.support_updates SET read_at = ? WHERE account_id = ? AND ordinal <= ? AND read_at IS NULL
                    """, SupportTickets.ts(now), reader.id(), ordinal);
            return;
        }
        db.batchUpdate("""
                UPDATE iqra.support_updates SET read_at = ? WHERE account_id = ? AND id = ? AND read_at IS NULL
                """, ids, 50, (statement, id) -> {
            statement.setObject(1, SupportTickets.ts(now));
            statement.setObject(2, reader.id());
            statement.setObject(3, id);
        });
    }

    private static byte[] anchor(SupportInput.Reader reader, long ordinal) {
        return (reader.id() + ":" + ordinal).getBytes(StandardCharsets.UTF_8);
    }
}
