package org.iqra.controlplane.admin;

import jakarta.servlet.http.HttpServletRequest;
import java.sql.Timestamp;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminCustomersController {
    private static final ZoneId REPORTING_ZONE = ZoneId.of("Africa/Cairo");
    private static final String OBSERVED = "a.identity_observed AND a.deleted_at IS NULL AND a.state <> 'deleting'";
    private static final String MASKED_EMAIL = """
            CASE WHEN position('@' IN a.email) > 1
                 THEN left(a.email, 1) || '•••@' || split_part(a.email, '@', 2)
            END AS masked_email
            """;
    private static final String EFFECTIVE = "CASE WHEN a.plan_code='free' THEN COALESCE(c.plan_code,a.plan_code) ELSE a.plan_code END";
    private static final String FROM_ACCOUNTS = " LEFT JOIN iqra.confirmed_coupon_access c ON c.account_id=a.id ";
    private static final String CUSTOMER_FIELDS = "a.id AS account_id, a.created_at AS joined_at, " + EFFECTIVE
            + " AS account_plan, a.state, " + MASKED_EMAIL
            + ", CASE WHEN a.plan_code='free' AND c.plan_code IS NOT NULL THEN 'coupon' WHEN a.plan_code='free' THEN 'free' ELSE 'unknown' END AS access_source"
            + ", CASE WHEN a.plan_code='free' THEN c.expires_at END AS access_expires_at, a.last_country, a.country_observed_on";
    private final JdbcTemplate db;

    AdminCustomersController(JdbcTemplate db) {
        this.db = db;
    }

    record Account(UUID id, Instant joinedAt, String planCode, String state, String maskedEmail, String accessSource, Instant accessExpiresAt, String country, LocalDate countryObservedOn) {}
    record Subscription(UUID id, Account account, String planCode, String source, String status,
                        Instant startedAt, Instant periodEnd) {}
    record Page<T>(List<T> items, UUID nextCursor, Long total) {}

    @org.springframework.transaction.annotation.Transactional(readOnly = true)
    @GetMapping("/admin/customers")
    ResponseEntity<Page<Account>> customers(HttpServletRequest request,
            @RequestParam(required = false) UUID accountId,
            @RequestParam(required = false) String plan,
            @RequestParam(required = false) String state,
            @RequestParam(required = false) String from,
            @RequestParam(required = false) String through,
            @RequestParam(required = false) UUID cursor,
            @RequestParam(required = false) String limitKey, @RequestParam(required = false) Integer threshold,
            @RequestParam(defaultValue = "20") int limit, @RequestParam(required = false) Integer page,
            @RequestParam(defaultValue = "false") boolean includeTotal) {
        requireStaff(request);
        db.execute("SET LOCAL statement_timeout = '5s'");
        var filters = new Filters("a.id", "a.created_at", accountId, plan, state, null, from, through, cursor, limit, new AdminPageWindow(page, includeTotal, cursor, limit), limitKey, threshold);
        return privateResponse(fetchPage("SELECT " + CUSTOMER_FIELDS + " FROM iqra.accounts a" + FROM_ACCOUNTS,
                "a.id", filters, (row, index) -> account(row), Account::id));
    }

    @org.springframework.transaction.annotation.Transactional(readOnly = true)
    @GetMapping("/admin/customer-subscriptions")
    ResponseEntity<Page<Subscription>> subscriptions(HttpServletRequest request,
            @RequestParam(required = false) UUID accountId,
            @RequestParam(required = false) String plan,
            @RequestParam(required = false) String state,
            @RequestParam(required = false) String source,
            @RequestParam(required = false) String from,
            @RequestParam(required = false) String through,
            @RequestParam(required = false) UUID cursor,
            @RequestParam(defaultValue = "20") int limit, @RequestParam(required = false) Integer page,
            @RequestParam(defaultValue = "false") boolean includeTotal) {
        requireStaff(request);
        db.execute("SET LOCAL statement_timeout = '5s'");
        var filters = new Filters("s.id", "s.created_at", accountId, plan, state, source, from, through, cursor, limit, new AdminPageWindow(page, includeTotal, cursor, limit), null, null);
        var sql = "SELECT " + CUSTOMER_FIELDS
                + ", s.id, s.plan_code, s.source, s.status, s.created_at, s.current_period_end"
                + " FROM iqra.subscriptions s JOIN iqra.accounts a ON a.id = s.account_id" + FROM_ACCOUNTS;
        return privateResponse(fetchPage(sql, "s.id", filters, (row, index) -> {
            var end = row.getTimestamp("current_period_end");
            return new Subscription(row.getObject("id", UUID.class), account(row), row.getString("plan_code"),
                    row.getString("source"), row.getString("status"), row.getTimestamp("created_at").toInstant(),
                    end == null ? null : end.toInstant());
        }, Subscription::id));
    }

    private record Filters(String order, String date, UUID account, String plan, String state, String source,
                           String from, String through, UUID cursor, int limit, AdminPageWindow window, String limitKey, Integer threshold) {}

    private <T> Page<T> fetchPage(String select, String order, Filters filters,
            RowMapper<T> mapper, java.util.function.Function<T, UUID> id) {
        if (filters.limit() < 1 || filters.limit() > 50
                || (filters.plan() != null && !filters.plan().matches("[a-z0-9_]{1,40}"))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        var sql = new StringBuilder(select).append(" WHERE ").append(OBSERVED);
        var args = new ArrayList<>();
        if (filters.account() != null) {
            sql.append(" AND a.id = ?");
            args.add(filters.account());
        }
        if (filters.plan() != null) {
            sql.append(filters.order().equals("s.id") ? " AND s.plan_code = ?" : " AND (" + EFFECTIVE + ") = ?");
            args.add(filters.plan());
        }
        if (filters.state() != null) {
            if (!java.util.Set.of("active", "throttled", "suspended", "blocked").contains(filters.state()))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            sql.append(" AND a.state = ?");
            args.add(filters.state());
        }
        if (filters.source() != null) {
            if (!java.util.Set.of("play", "web", "manual").contains(filters.source()))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            sql.append(" AND s.source = ?");
            args.add(filters.source());
        }
        if ((filters.limitKey()==null)!=(filters.threshold()==null)
                || filters.limitKey()!=null && (!filters.limitKey().matches("[A-Za-z0-9.]{1,60}") || filters.threshold()<1 || filters.threshold()>100))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if (filters.limitKey()!=null) {
            sql.append(" AND EXISTS (SELECT 1 FROM iqra.reader_usage_daily u CROSS JOIN LATERAL jsonb_array_elements(u.measurements) m WHERE u.account_id=a.id AND m->>'limitKey'=? AND m->'reached' @> jsonb_build_array(?::integer)");
            args.add(filters.limitKey()); args.add(filters.threshold());
            if (filters.from()!=null || filters.through()!=null) {
                var from=date(filters.from()); var through=date(filters.through());
                if(through.isBefore(from)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
                sql.append(" AND u.day BETWEEN ? AND ?"); args.add(java.sql.Date.valueOf(from));args.add(java.sql.Date.valueOf(through));
            }
            sql.append(")");
        } else if (filters.from() != null || filters.through() != null) {
            var from = date(filters.from());
            var through = date(filters.through());
            if (through.isBefore(from)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            sql.append(" AND ").append(filters.date()).append(" >= ? AND ").append(filters.date()).append(" < ?");
            args.add(Timestamp.from(from.atStartOfDay(REPORTING_ZONE).toInstant()));
            args.add(Timestamp.from(through.plusDays(1).atStartOfDay(REPORTING_ZONE).toInstant()));
        }
        Long total = filters.window().includeTotal() ? db.queryForObject("SELECT count(*) FROM (" + sql + ") matches", Long.class, args.toArray()) : null;
        if (filters.cursor() != null) {
            sql.append(" AND ").append(order).append(" > ?");
            args.add(filters.cursor());
        }
        sql.append(" ORDER BY ").append(order).append(" LIMIT ? OFFSET ?");
        args.add(filters.limit() + 1);
        args.add(filters.window().offset());
        var rows = db.query(sql.toString(), mapper, args.toArray());
        var shown = List.copyOf(rows.subList(0, Math.min(rows.size(), filters.limit())));
        return new Page<>(shown, rows.size() > shown.size() ? id.apply(shown.getLast()) : null, total);
    }

    private static Account account(java.sql.ResultSet row) throws java.sql.SQLException {
        var expires = row.getTimestamp("access_expires_at");
        return new Account(row.getObject("account_id", UUID.class), row.getTimestamp("joined_at").toInstant(),
                row.getString("account_plan"), row.getString("state"), row.getString("masked_email"),
                row.getString("access_source"), expires == null ? null : expires.toInstant(), row.getString("last_country"), row.getObject("country_observed_on", LocalDate.class));
    }

    private static LocalDate date(String value) {
        if (value == null || !value.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}"))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        try {
            return LocalDate.parse(value);
        } catch (DateTimeException invalid) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }

    private static void requireStaff(HttpServletRequest request) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && !"support".equals(role)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
