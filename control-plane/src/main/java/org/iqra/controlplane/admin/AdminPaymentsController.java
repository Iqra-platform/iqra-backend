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
                 String amountMinor, Instant createdAt) {}
    record Attempt(UUID id, String provider, String merchant, String environment, String providerOrderRef, String providerAttemptRef, Instant createdAt) {}
    record Effect(UUID id, UUID attemptId, String kind, String amountMinor, Instant occurredAt) {}
    record Page(List<Order> items, UUID nextCursor) {}
    record Details(Order order, List<Attempt> attempts, List<Effect> effects, boolean truncated) {}

    @GetMapping("/admin/orders")
    ResponseEntity<Page> list(HttpServletRequest request, @RequestParam(required = false) UUID accountId,
            @RequestParam(required = false) UUID orderId, @RequestParam(required = false) UUID cursor,
            @RequestParam(required = false) LocalDate from, @RequestParam(required = false) LocalDate through,
            @RequestParam(required = false) String provider, @RequestParam(required = false) String merchant,
            @RequestParam(required = false) String environment, @RequestParam(required = false) String providerRef,
            @RequestParam(defaultValue = "20") int limit) {
        owner(request);
        if (limit < 1 || limit > 50) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if ((from == null) != (through == null) || from != null && through.isBefore(from))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if (providerRef != null) {
            if (providerRef.isBlank() || providerRef.length() > 256 || provider == null || merchant == null
                    || provider.isBlank() || merchant.isBlank() || provider.length() > 256 || merchant.length() > 256
                    || !("test".equals(environment) || "live".equals(environment)))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        } else if (provider != null || merchant != null || environment != null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        var zone = ZoneId.of("Africa/Cairo");
        Timestamp start = from == null ? null : Timestamp.from(from.atStartOfDay(zone).toInstant());
        Timestamp end = through == null ? null : Timestamp.from(through.plusDays(1).atStartOfDay(zone).toInstant());
        var rows = db.query("""
                SELECT o.* FROM iqra.billing_orders o
                WHERE (?::uuid IS NULL OR account_id=?::uuid) AND (?::uuid IS NULL OR id=?::uuid)
                  AND (?::uuid IS NULL OR id>?::uuid)
                  AND (?::timestamptz IS NULL OR created_at>=?::timestamptz)
                  AND (?::timestamptz IS NULL OR created_at<?::timestamptz)
                  AND (?::text IS NULL OR EXISTS (
                      SELECT 1 FROM iqra.billing_attempts a
                      WHERE a.order_id=o.id AND a.provider=? AND a.merchant=? AND a.environment=?
                        AND (a.provider_order_ref=? OR a.provider_attempt_ref=?)))
                ORDER BY id LIMIT ?
                """, (row, index) -> order(row), accountId, accountId, orderId, orderId, cursor, cursor, start, start, end, end, providerRef, provider, merchant, environment, providerRef, providerRef, limit + 1);
        var items = List.copyOf(rows.subList(0, Math.min(rows.size(), limit)));
        return privateResponse(new Page(items, rows.size() > items.size() ? items.getLast().id() : null));
    }

    @GetMapping("/admin/orders/{id}")
    ResponseEntity<Details> details(HttpServletRequest request, @PathVariable UUID id) {
        owner(request);
        var order = db.query("SELECT * FROM iqra.billing_orders WHERE id=?", (row, index) -> order(row), id)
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
                row.getString("amount_minor"), row.getTimestamp("created_at").toInstant());
    }

    private static void owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
