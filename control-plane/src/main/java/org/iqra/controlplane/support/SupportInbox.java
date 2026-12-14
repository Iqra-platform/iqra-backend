package org.iqra.controlplane.support;

import com.fasterxml.jackson.annotation.JsonInclude;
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

/** Account-scoped feed of support updates and delivered in-app campaigns. */
@Service
@Profile("service")
class SupportInbox {
    private static final String CUTOFF_PATH = "/internal/support/read-cutoff";
    private static final String UNION = """
            SELECT id, ticket_id, null::uuid AS campaign_id, created_at, read_at
            FROM iqra.support_updates WHERE account_id = ? AND (NOT ? OR read_at IS NULL)
            UNION ALL
            SELECT id, null::uuid AS ticket_id, campaign_id, created_at, read_at
            FROM iqra.campaign_inbox WHERE account_id = ? AND (NOT ? OR read_at IS NULL)
            """;
    private final JdbcTemplate db;
    private final SupportTickets tickets;
    private final ServiceSignatures signatures;

    SupportInbox(JdbcTemplate db, SupportTickets tickets, ServiceSignatures signatures) {
        this.db = db;
        this.tickets = tickets;
        this.signatures = signatures;
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    record Target(String kind, UUID ticketId) {}
    record Item(UUID id, String title, String body, String source, Target target, Instant readAt, Instant createdAt) {}
    record Feed(List<Item> items, String nextCursor, long unreadCount, String cutoff) {}

    @Transactional
    public Feed list(SupportInput.Reader reader, SupportTickets.Cursor cursor, int limit, boolean unread, String locale) {
        tickets.lockAccount(reader);
        UUID account = reader.id();
        boolean arabic = "ar".equals(locale);
        var rows = db.query("""
                SELECT n.*, d.title_ar, d.title_en, d.body_ar, d.body_en, d.destination
                FROM (
                """ + UNION + """
                  ) n LEFT JOIN iqra.campaign_drafts d ON d.id = n.campaign_id
                WHERE (?::timestamptz IS NULL OR (n.created_at, n.id) < (?, ?))
                ORDER BY n.created_at DESC, n.id DESC LIMIT ?
                """, (row, index) -> {
            var read = row.getObject("read_at", OffsetDateTime.class);
            var id = row.getObject("id", UUID.class);
            var created = row.getObject("created_at", OffsetDateTime.class).toInstant();
            UUID ticket = row.getObject("ticket_id", UUID.class);
            if (ticket != null) {
                return new Item(id, arabic ? "تحديث على طلبك" : "Your request was updated",
                        arabic ? "افتح طلبك للاطلاع على التحديث." : "Open your request to see the update.",
                        "support", new Target("support", ticket), read == null ? null : read.toInstant(), created);
            }
            String destination = row.getString("destination");
            return new Item(id, row.getString(arabic ? "title_ar" : "title_en"),
                    row.getString(arabic ? "body_ar" : "body_en"), "campaign",
                    new Target("support".equals(destination) ? "contact" : destination, null),
                    read == null ? null : read.toInstant(), created);
        }, account, unread, account, unread, cursor == null ? null : cursor.at(),
                cursor == null ? null : cursor.at(), cursor == null ? null : cursor.id(), limit + 1);
        String nextCursor = null;
        if (rows.size() > limit) {
            var tail = rows.get(limit - 1);
            nextCursor = tail.createdAt() + "/" + tail.id();
            rows = rows.subList(0, limit);
        }
        long unreadCount = db.queryForObject("""
                SELECT (SELECT count(*) FROM iqra.support_updates WHERE account_id = ? AND read_at IS NULL)
                     + (SELECT count(*) FROM iqra.campaign_inbox WHERE account_id = ? AND read_at IS NULL)
                """, Long.class, account, account);
        String ordinals = db.queryForObject("""
                SELECT coalesce((SELECT max(ordinal) FROM iqra.support_updates WHERE account_id = ?), 0)::text
                    || ':' ||
                    coalesce((SELECT max(ordinal) FROM iqra.campaign_inbox WHERE account_id = ?), 0)::text
                """, String.class, account, account);
        String signed = signatures.sign("v1", "POST", CUTOFF_PATH, anchor(reader, ordinals), Instant.now());
        return new Feed(rows, nextCursor, unreadCount, ordinals + "/" + signed);
    }

    @Transactional
    public void mark(SupportInput.Reader reader, List<UUID> ids, String through) {
        tickets.lockAccount(reader);
        var now = SupportTickets.ts(Instant.now());
        if (through != null) {
            var pieces = through.split("/", -1);
            if (pieces.length != 2 || !pieces[0].matches("[0-9]{1,19}(:[0-9]{1,19})?")) throw SupportInput.invalid();
            long supportOrdinal;
            long campaignOrdinal;
            try {
                var ordinals = pieces[0].split(":");
                supportOrdinal = Long.parseLong(ordinals[0]);
                campaignOrdinal = ordinals.length == 2 ? Long.parseLong(ordinals[1]) : 0;
            } catch (NumberFormatException invalid) {
                throw SupportInput.invalid();
            }
            if (!signatures.verify("v1", pieces[1], "POST", CUTOFF_PATH, anchor(reader, pieces[0]), now.toInstant())) {
                throw new SupportException(409, "support_inbox_cutoff_expired");
            }
            db.update("""
                    UPDATE iqra.support_updates SET read_at = ? WHERE account_id = ? AND ordinal <= ? AND read_at IS NULL
                    """, now, reader.id(), supportOrdinal);
            db.update("""
                    UPDATE iqra.campaign_inbox SET read_at = ? WHERE account_id = ? AND ordinal <= ? AND read_at IS NULL
                    """, now, reader.id(), campaignOrdinal);
            return;
        }
        markIds(reader.id(), ids, now, "iqra.support_updates");
        markIds(reader.id(), ids, now, "iqra.campaign_inbox");
    }

    private void markIds(UUID account, List<UUID> ids, OffsetDateTime now, String table) {
        db.batchUpdate("UPDATE " + table + " SET read_at = ? WHERE account_id = ? AND id = ? AND read_at IS NULL",
                ids, 50, (statement, id) -> {
                    statement.setObject(1, now);
                    statement.setObject(2, account);
                    statement.setObject(3, id);
                });
    }

    private static byte[] anchor(SupportInput.Reader reader, String ordinals) {
        return (reader.id() + ":" + ordinals).getBytes(StandardCharsets.UTF_8);
    }
}
