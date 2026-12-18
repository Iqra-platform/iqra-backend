package org.iqra.controlplane.admin;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.sql.Timestamp;
import java.util.List;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminPaymentsController {
    private final JdbcTemplate db;
    AdminPaymentsController(JdbcTemplate db) { this.db = db; }

    record Order(UUID id, UUID accountId, String planCode, String environment, String currency,
                 String amountMinor, Instant createdAt, String maskedEmail, String country,
                 String provider, String providerOrderRef, String status) {}
    record Attempt(UUID id, String provider, String merchant, String environment, String providerOrderRef, String providerAttemptRef, Instant createdAt) {}
    record Effect(UUID id, UUID attemptId, String kind, String amountMinor, Instant occurredAt) {}
    record Page(List<Order> items, UUID nextCursor, Long total) {}
    record Details(Order order, List<Attempt> attempts, List<Effect> effects, boolean truncated) {}

    private static final String ORDER_VIEW = """
            SELECT o.*, CASE WHEN position('@' IN a.email)>1 THEN left(a.email,1)||'•••@'||split_part(a.email,'@',2) END AS masked_email,
                a.last_country, attempt.provider, attempt.provider_order_ref,
                CASE WHEN effect.review THEN 'review'
                     WHEN effect.refunded>0 AND effect.refunded>=effect.captured THEN 'refunded'
                     WHEN effect.refunded>0 THEN 'partial_refund'
                     WHEN effect.captured>0 THEN 'paid'
                     WHEN effect.failed THEN 'failed' ELSE 'pending' END AS status
            FROM iqra.billing_orders o JOIN iqra.accounts a ON a.id=o.account_id
            LEFT JOIN LATERAL (SELECT provider,provider_order_ref FROM iqra.billing_attempts
                WHERE order_id=o.id ORDER BY created_at DESC,id DESC LIMIT 1) attempt ON true
            LEFT JOIN LATERAL (SELECT COALESCE(sum(amount_minor) FILTER (WHERE kind='capture'),0) AS captured,
                 COALESCE(sum(amount_minor) FILTER (WHERE kind='refund'),0) AS refunded,
                 bool_or(kind='failed') AS failed, bool_or(kind IN ('dispute','reversal')) AS review
                FROM iqra.billing_effects WHERE order_id=o.id) effect ON true
            """;
    private static final String ORDER_FILTER = """
            WHERE (?::uuid IS NULL OR o.account_id=?::uuid) AND (?::uuid IS NULL OR o.id=?::uuid)
              AND (?::timestamptz IS NULL OR o.created_at>=?::timestamptz)
              AND (?::timestamptz IS NULL OR o.created_at<?::timestamptz)
              AND (?::text IS NULL OR o.environment=?)
              AND (?::text IS NULL OR EXISTS (
                  SELECT 1 FROM iqra.billing_attempts m WHERE m.order_id=o.id AND m.provider=?
                    AND (?::text IS NULL OR m.merchant=?)
                    AND (?::text IS NULL OR m.provider_order_ref=? OR m.provider_attempt_ref=?)))
            """;

    @org.springframework.transaction.annotation.Transactional(readOnly = true)
    @GetMapping("/admin/orders")
    ResponseEntity<Page> list(HttpServletRequest request, @RequestParam(required = false) UUID accountId,
            @RequestParam(required = false) UUID orderId, @RequestParam(required = false) UUID cursor,
            @RequestParam(required = false) LocalDate from, @RequestParam(required = false) LocalDate through,
            @RequestParam(required = false) String provider, @RequestParam(required = false) String merchant,
            @RequestParam(required = false) String environment, @RequestParam(required = false) String providerRef,
            @RequestParam(required = false) String status, @RequestParam(required = false) Integer page,
            @RequestParam(defaultValue = "false") boolean includeTotal, @RequestParam(defaultValue = "20") int limit) {
        owner(request);
        var window = new AdminPageWindow(page, includeTotal, cursor, limit);
        if ((from == null) != (through == null) || from != null && through.isBefore(from))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if (environment != null && !java.util.Set.of("test","live").contains(environment)
                || status != null && !java.util.Set.of("paid","refunded","partial_refund","failed","pending","review").contains(status)
                || provider != null && (provider.isBlank() || provider.length()>256)
                || merchant != null && (provider == null || merchant.isBlank() || merchant.length()>256)
                || providerRef != null && (providerRef.isBlank() || providerRef.length()>256 || provider==null || merchant==null || environment==null))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        db.execute("SET LOCAL statement_timeout = '5s'");
        var zone= ZoneId.of("Africa/Cairo");
        Timestamp start=from==null?null:Timestamp.from(from.atStartOfDay(zone).toInstant());
        Timestamp end=through==null?null:Timestamp.from(through.plusDays(1).atStartOfDay(zone).toInstant());
        var args = new java.util.ArrayList<Object>(java.util.Arrays.asList(accountId,accountId,orderId,orderId,start,start,end,end,
                environment,environment,provider,provider,merchant,merchant,providerRef,providerRef,providerRef,status,status));
        String filtered="SELECT * FROM ("+ORDER_VIEW+ORDER_FILTER+") matched WHERE (?::text IS NULL OR status=?)";
        Long total=includeTotal?db.queryForObject("SELECT count(*) FROM ("+filtered+") counted",Long.class,args.toArray()):null;
        args.add(cursor);args.add(cursor);args.add(limit+1);args.add(window.offset());
        var rows=db.query(filtered+" AND (?::uuid IS NULL OR id>?::uuid) ORDER BY id LIMIT ? OFFSET ?",(row,index)->order(row),args.toArray());
        var items=List.copyOf(rows.subList(0,Math.min(rows.size(),limit)));
        return privateResponse(new Page(items,rows.size()>items.size()?items.getLast().id():null,total));
    }

    @GetMapping("/admin/orders/{id}")
    ResponseEntity<Details> details(HttpServletRequest request, @PathVariable UUID id) {
        owner(request);
        var order = db.query(ORDER_VIEW + " WHERE o.id=?", (row, index) -> order(row), id)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        var attempts = db.query("""
                SELECT id, provider, merchant, environment, provider_order_ref, provider_attempt_ref, created_at FROM iqra.billing_attempts
                WHERE order_id=? ORDER BY created_at DESC, id DESC LIMIT 51
                """, (row, index) -> new Attempt(row.getObject(1, UUID.class), row.getString(2), row.getString(3), row.getString(4), row.getString(5),
                row.getString(6), row.getTimestamp(7).toInstant()), id);
        var effects = db.query("""
                SELECT id, attempt_id, kind, amount_minor, occurred_at FROM iqra.billing_effects
                WHERE order_id=? ORDER BY occurred_at DESC, id DESC LIMIT 51
                """, (row, index) -> new Effect(row.getObject(1, UUID.class), row.getObject(2, UUID.class),
                row.getString(3), row.getString(4), row.getTimestamp(5).toInstant()), id);
        return privateResponse(new Details(order, List.copyOf(attempts.subList(0, Math.min(50, attempts.size()))),
                List.copyOf(effects.subList(0, Math.min(50, effects.size()))), attempts.size() > 50 || effects.size() > 50));
    }

    private static Order order(java.sql.ResultSet row) throws java.sql.SQLException {
        return new Order(row.getObject("id", UUID.class), row.getObject("account_id", UUID.class),
                row.getString("plan_code"), row.getString("environment"), row.getString("currency"),
                row.getString("amount_minor"), row.getTimestamp("created_at").toInstant(), row.getString("masked_email"),
                row.getString("last_country"), row.getString("provider"), row.getString("provider_order_ref"), row.getString("status"));
    }

    private static void owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
