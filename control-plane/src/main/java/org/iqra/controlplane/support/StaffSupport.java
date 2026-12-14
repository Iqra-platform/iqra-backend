package org.iqra.controlplane.support;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Set;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class StaffSupport {
    static final Set<String> STATES = Set.of("new", "in_review", "needs_details", "closed");
    private final SupportTickets tickets;
    private final JdbcTemplate db;
    private final ObjectMapper json;

    StaffSupport(SupportTickets tickets, JdbcTemplate db, ObjectMapper json) {
        this.tickets = tickets;
        this.db = db;
        this.json = json;
    }

    SupportTickets.Page<SupportTickets.Ticket> list(String kind, String status, Long reference,
                                                   SupportTickets.Cursor cursor, int limit) {
        return tickets.listTickets(null, kind, status, reference, cursor, limit);
    }

    @Transactional
    public SupportTickets.Detail detail(UUID id) {
        lockAccount(id);
        return tickets.detailOf(tickets.ticket(null, id, false));
    }

    record Update(UUID id, String status, long revision) {}

    @Transactional
    public Update update(UUID id, String actor, String key, long expected, String status, String body, String reason) {
        UUID account = lockAccount(id);
        var ticket = tickets.ticket(null, id, true);
        UUID event = UUID.nameUUIDFromBytes(("support:" + id + ":" + actor + ":" + key).getBytes(StandardCharsets.UTF_8));
        var request = json.createObjectNode().put("revision", expected)
                .put("status", status).put("body", body).put("reason", reason);
        String hash = SupportTickets.hash("staff-update", request);
        var replay = db.query("""
                SELECT request_hash, status_after, revision
                FROM iqra.support_updates WHERE id = ?
                """, (row, index) -> new Replay(row.getString(1), new Update(id, row.getString(2), row.getLong(3))), event);
        if (!replay.isEmpty()) {
            if (!hash.equals(replay.getFirst().hash())) throw SupportTickets.conflict();
            return replay.getFirst().result();
        }
        if (ticket.revision() != expected) throw SupportTickets.conflict();
        String before = ticket.status();
        String next = status == null ? before : status;
        requireTransition(before, next, body, reason);
        long revision = expected + 1;
        Instant now = Instant.now();
        if (body != null) tickets.append(id, revision, "staff", body, now);
        tickets.update(id, next, revision, now);
        db.update("""
                INSERT INTO iqra.support_updates(id, account_id, ticket_id, revision, created_at, request_hash, status_after)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """, event, account, id, revision, SupportTickets.ts(now), hash, next);
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, before, after)
                VALUES (?, ?, 'support.update', 'support_ticket', ?, 'Support update', ?::jsonb, ?::jsonb)
                """, event, actor, id.toString(), json.createObjectNode().put("status", before).toString(),
                json.createObjectNode().put("status", next).put("revision", revision)
                        .put("reasonProvided", reason != null).toString());
        return new Update(id, next, revision);
    }

    private UUID lockAccount(UUID ticket) {
        return db.query("""
                SELECT account.id FROM iqra.accounts AS account JOIN iqra.support_tickets AS ticket
                  ON ticket.account_id = account.id
                WHERE ticket.id = ? AND account.deleted_at IS NULL AND account.state <> 'deleting'
                FOR UPDATE OF account
                """, (row, index) -> row.getObject(1, UUID.class), ticket).stream().findFirst()
                .orElseThrow(() -> new SupportException(404, "not_found"));
    }

    private static void requireTransition(String before, String next, String body, String reason) {
        if (before.equals(next)) {
            if (body == null || before.equals("closed")) throw SupportInput.invalid();
            return;
        }
        if (before.equals("closed")) {
            if (next.equals("in_review") && reason != null) return;
            throw SupportInput.invalid();
        }
        if (next.equals("new") || next.equals("needs_details") && body == null) throw SupportInput.invalid();
    }

    private record Replay(String hash, Update result) {}
}
