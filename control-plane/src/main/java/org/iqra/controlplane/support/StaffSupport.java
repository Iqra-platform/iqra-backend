package org.iqra.controlplane.support;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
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

    record StaffTicket(UUID id,long reference,String kind,String subject,String status,long revision,Instant createdAt,Instant updatedAt,
                       UUID accountId,String maskedEmail,String country,String steps,com.fasterxml.jackson.databind.JsonNode diagnostics) {}
    record StaffPage(List<StaffTicket> items,String nextCursor,Long total) {}
    @Transactional(readOnly = true)
    public StaffPage list(String kind,String status,Long reference,SupportTickets.Cursor cursor,int limit,Integer page,boolean includeTotal,
                          LocalDate from,LocalDate through) {
        if(page!=null&&(page<1||cursor!=null)||includeTotal&&cursor!=null||(from==null)!=(through==null)||from!=null&&through.isBefore(from))
            throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.BAD_REQUEST);
        db.execute("SET LOCAL statement_timeout = '5s'");
        var zone=java.time.ZoneId.of("Africa/Cairo");
        var start=from==null?null:java.sql.Timestamp.from(from.atStartOfDay(zone).toInstant());
        var end=through==null?null:java.sql.Timestamp.from(through.plusDays(1).atStartOfDay(zone).toInstant());
        String filter="""
            FROM iqra.support_tickets t JOIN iqra.accounts a ON t.account_id=a.id
            WHERE (?::text IS NULL OR t.kind=?) AND (?::text IS NULL OR t.status=?)
             AND (?::bigint IS NULL OR t.reference=?)
             AND (?::timestamptz IS NULL OR t.created_at>=?::timestamptz)
             AND (?::timestamptz IS NULL OR t.created_at<?::timestamptz)
            """;
        var args=new java.util.ArrayList<Object>(java.util.Arrays.asList(kind,kind,status,status,reference,reference,start,start,end,end));
        Long total=includeTotal?db.queryForObject("SELECT count(*) "+filter,Long.class,args.toArray()):null;
        var at=cursor==null?null:cursor.at();
        args.add(at);args.add(at);args.add(cursor==null?null:cursor.id());args.add(limit+1);args.add(page==null?0L:((long)page-1)*limit);
        var rows=db.query("""
            SELECT t.id,t.reference,t.kind,t.subject,t.status,t.revision,t.created_at,t.updated_at,t.account_id,
              CASE WHEN position('@' IN a.email)>1 THEN left(a.email,1)||'•••@'||split_part(a.email,'@',2) END AS masked_email,a.last_country
            """+filter+" AND (?::timestamptz IS NULL OR (t.updated_at,t.id)<(?,?)) ORDER BY t.updated_at DESC,t.id DESC LIMIT ? OFFSET ?",
            (row,index)->new StaffTicket(row.getObject(1,UUID.class),row.getLong(2),row.getString(3),row.getString(4),row.getString(5),
                row.getLong(6),row.getTimestamp(7).toInstant(),row.getTimestamp(8).toInstant(),row.getObject(9,UUID.class),row.getString(10),row.getString(11),null,null),args.toArray());
        var items=List.copyOf(rows.subList(0,Math.min(rows.size(),limit)));
        var tail=items.isEmpty()?null:items.getLast();
        return new StaffPage(items,rows.size()>items.size()?tail.updatedAt()+"/"+tail.id():null,total);
    }

    @Transactional
    public SupportTickets.Detail detail(UUID id) {
        lockAccount(id);
        return tickets.detailOf(tickets.ticket(null, id, false));
    }

    record Customer(UUID accountId, Instant joinedAt, String planCode, String state, String accessSource, Instant accessExpiresAt, String country, LocalDate countryObservedOn) {}
    record Subscription(String planCode, String source, String status, Instant periodEnd) {}
    record CustomerDetail(UUID accountId, Instant joinedAt, String planCode, String state,
                          List<Subscription> subscriptions, boolean hasMoreSubscriptions, String accessSource, Instant accessExpiresAt, String country, LocalDate countryObservedOn) {}

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public CustomerDetail customer(UUID ticket) {
        Customer customer = db.query("""
                SELECT account.id, account.created_at,
                    CASE WHEN account.plan_code='free' THEN COALESCE(c.plan_code,account.plan_code) ELSE account.plan_code END AS plan_code, account.state,
                    CASE WHEN account.plan_code='free' AND c.plan_code IS NOT NULL THEN 'coupon' WHEN account.plan_code='free' THEN 'free' ELSE 'unknown' END AS access_source,
                    CASE WHEN account.plan_code='free' THEN c.expires_at END AS access_expires_at, account.last_country, account.country_observed_on
                FROM iqra.support_tickets ticket
                JOIN iqra.accounts account ON ticket.account_id = account.id
                LEFT JOIN iqra.confirmed_coupon_access c ON c.account_id=account.id
                WHERE ticket.id = ? AND account.deleted_at IS NULL AND account.state <> 'deleting'
                """, (row, index) -> new Customer(row.getObject("id", UUID.class),
                row.getTimestamp("created_at").toInstant(), row.getString("plan_code"), row.getString("state"),
                row.getString("access_source"), row.getTimestamp("access_expires_at")==null ? null : row.getTimestamp("access_expires_at").toInstant(), row.getString("last_country"), row.getObject("country_observed_on", LocalDate.class)),
                ticket).stream().findFirst().orElseThrow(() -> new SupportException(404, "not_found"));
        var recent = db.query("""
                SELECT plan_code, source, status, current_period_end
                FROM iqra.subscriptions WHERE account_id = ?
                ORDER BY created_at DESC, id DESC LIMIT 21
                """, (row, index) -> {
                    var end = row.getTimestamp("current_period_end");
                    return new Subscription(row.getString("plan_code"), row.getString("source"),
                            row.getString("status"), end == null ? null : end.toInstant());
                }, customer.accountId());
        return new CustomerDetail(customer.accountId(), customer.joinedAt(), customer.planCode(), customer.state(),
                List.copyOf(recent.subList(0, Math.min(20, recent.size()))), recent.size() > 20, customer.accessSource(), customer.accessExpiresAt(), customer.country(), customer.countryObservedOn());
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
