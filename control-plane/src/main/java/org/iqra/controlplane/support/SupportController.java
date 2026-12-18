package org.iqra.controlplane.support;

import static org.iqra.controlplane.support.SupportInput.*;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.time.Instant;
import java.time.OffsetDateTime;
import org.iqra.controlplane.admin.CouponDelivery;
import org.iqra.controlplane.admin.CouponService;
import org.springframework.beans.factory.annotation.Value;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.TransactionException;
import org.springframework.web.bind.annotation.*;

@RestController
@Profile("service")
class SupportController {
    private static final int BODY_LIMIT = 25 * 1024;
    private static final HttpHeaders PRIVATE_HEADERS = new HttpHeaders();
    static {
        PRIVATE_HEADERS.setCacheControl("no-store");
    }
    private final ObjectReader reader;
    private final SupportTickets tickets;
    private final StaffSupport staff;
    private final SupportInbox inbox;
    private final SupportPolicy policy;
    private final NotificationPreferences preferences;
    private final CouponService coupons;
    private final CouponDelivery couponDelivery;
    private final boolean couponRedemptionEnabled;

    SupportController(ObjectMapper json, SupportTickets tickets, StaffSupport staff, SupportInbox inbox,
                      SupportPolicy policy, NotificationPreferences preferences, CouponService coupons,
                      CouponDelivery couponDelivery, @Value("${IQRA_COUPON_REDEMPTION_ENABLED:false}") boolean couponRedemptionEnabled) {
        this.reader = json.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                .with(JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
        this.tickets = tickets;
        this.staff = staff;
        this.inbox = inbox;
        this.policy = policy;
        this.preferences = preferences;
        this.coupons = coupons;
        this.couponDelivery = couponDelivery;
        this.couponRedemptionEnabled = couponRedemptionEnabled;
    }

    @PostMapping(path = "/internal/support/{action}", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> internal(@PathVariable String action, HttpServletRequest request) throws IOException {
        ObjectNode envelope = body(request);
        var identity = reader(envelope);
        ObjectNode input = object(envelope.path("input"));
        return switch (action) {
            case "redeem-coupon" -> {
                if (!couponRedemptionEnabled) throw new SupportException(404, "not_found");
                fields(input, "code");
                String code = plain(input, "code", 64, false, true);
                var grant = coupons.redeemAuthenticated(identity.id(), identity.routingKey(), code, Instant.now());
                yield ok(couponDelivery.deliver(identity.id(), grant));
            }
            case "create" -> ResponseEntity.status(201).headers(PRIVATE_HEADERS).body(tickets.create(identity, create(input)));
            case "follow-up" -> ok(tickets.followUp(identity, followUp(input)));
            case "detail" -> {
                fields(input, "id");
                yield ok(tickets.detail(identity, id(input, "id")));
            }
            case "list" -> {
                fields(input, "cursor", "limit");
                var limit = input.path("limit");
                if (!limit.isMissingNode() && (!limit.isIntegralNumber() || !limit.canConvertToInt())) throw invalid();
                yield ok(tickets.list(identity, cursor(plain(input, "cursor", 128, true, true)), size(limit.asInt(20))));
            }
            case "inbox" -> {
                fields(input, "cursor", "limit", "unread", "locale");
                var unread = input.path("unread");
                if (!unread.isMissingNode() && !unread.isBoolean()) throw invalid();
                String locale = input.has("locale") ? literal(input, "locale", Set.of("ar", "en")) : "en";
                yield ok(inbox.list(identity, cursor(plain(input, "cursor", 128, true, true)),
                        pageSize(input), unread.asBoolean(false), locale));
            }
            case "preferences" -> {
                fields(input);
                yield ok(preferences.read(identity));
            }
            case "set-preferences" -> {
                fields(input, "newsEnabled", "revision", "locale");
                var enabled = input.path("newsEnabled");
                if (!enabled.isBoolean()) throw invalid();
                preferences.write(identity, enabled.asBoolean(), literal(input, "locale", Set.of("ar", "en")), revision(input));
                yield ResponseEntity.noContent().headers(PRIVATE_HEADERS).build();
            }
            case "read-inbox" -> {
                markInbox(identity, input);
                yield ResponseEntity.noContent().headers(PRIVATE_HEADERS).build();
            }
            default -> throw new SupportException(404, "not_found");
        };
    }

    @GetMapping("/admin/support/policy")
    ResponseEntity<?> supportPolicy(HttpServletRequest request) {
        owner(request);
        return ok(policy.current());
    }

    @PutMapping(path = "/admin/support/policy", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> updateSupportPolicy(HttpServletRequest request) throws IOException {
        String actor = owner(request);
        var input = body(request);
        fields(input, "revision", "reason", "cooldownSeconds", "perHour", "perDay");
        var revision = input.path("revision");
        if (!revision.isIntegralNumber() || !revision.canConvertToLong()
                || revision.asLong() < 0 || revision.asLong() > 9_007_199_254_740_991L) throw invalid();
        String reason = plain(input, "reason", 500, false, true);
        SupportTickets.Limits limits;
        try {
            limits = new SupportTickets.Limits(requiredInteger(input, "cooldownSeconds"),
                    requiredInteger(input, "perHour"), requiredInteger(input, "perDay"));
        } catch (IllegalArgumentException error) {
            throw invalid();
        }
        return ok(policy.replace(actor, reason, revision.asLong(), limits));
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new SupportException(403, "forbidden");
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static int requiredInteger(ObjectNode input, String field) {
        var value = input.path(field);
        if (!value.isIntegralNumber() || !value.canConvertToInt()) throw invalid();
        return value.asInt();
    }

    @GetMapping("/admin/tickets")
    ResponseEntity<?> staffList(HttpServletRequest request,
                                @RequestParam(required = false) String kind,
                                @RequestParam(required = false) String status,
                                @RequestParam(required = false) Long reference,
                                @RequestParam(required = false) String cursor,
                                @RequestParam(defaultValue = "20") int limit, @RequestParam(required = false) Integer page,
                                @RequestParam(defaultValue = "false") boolean includeTotal,
                                @RequestParam(required = false) java.time.LocalDate from,@RequestParam(required = false) java.time.LocalDate through) {
        requireStaff(request);
        if (kind != null && !Set.of("idea", "bug").contains(kind)) throw invalid();
        if (status != null && !StaffSupport.STATES.contains(status)) throw invalid();
        if (reference != null && reference < 1) throw invalid();
        return ok(staff.list(kind, status, reference, cursor(cursor), size(limit),page,includeTotal,from,through));
    }

    @GetMapping("/admin/tickets/{id}")
    ResponseEntity<?> staffDetail(HttpServletRequest request, @PathVariable UUID id) {
        requireStaff(request);
        return ok(staff.detail(id));
    }

    @GetMapping("/admin/tickets/{id}/customer")
    ResponseEntity<?> staffCustomer(HttpServletRequest request, @PathVariable UUID id) {
        requireStaff(request);
        return ok(staff.customer(id));
    }

    @PostMapping(path = "/admin/tickets/{id}/updates", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> staffUpdate(HttpServletRequest request, @PathVariable UUID id) throws IOException {
        requireStaff(request);
        String actor = (String) request.getAttribute("iqra.admin.email");
        ObjectNode input = body(request);
        fields(input, "revision", "status", "body", "reason");
        var keys = request.getHeaders("Idempotency-Key");
        if (!keys.hasMoreElements()) throw invalid();
        String key = keys.nextElement();
        if (keys.hasMoreElements() || !key.matches("[A-Za-z0-9_-]{1,128}")) throw invalid();
        String status = input.has("status") ? literal(input, "status", StaffSupport.STATES) : null;
        return ok(staff.update(id, actor, key, revision(input), status, plain(input, "body", 2000, true, false),
                plain(input, "reason", 500, true, true)));
    }

    private static void requireStaff(HttpServletRequest request) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && !"support".equals(role)) throw new SupportException(403, "feature_disabled");
    }

    private ObjectNode body(HttpServletRequest request) throws IOException {
        if (request.getContentLengthLong() > BODY_LIMIT) throw new SupportException(413, "too_large");
        byte[] bytes = request.getInputStream().readNBytes(BODY_LIMIT + 1);
        if (bytes.length > BODY_LIMIT) throw new SupportException(413, "too_large");
        try {
            return object(reader.readTree(bytes));
        } catch (com.fasterxml.jackson.core.JsonProcessingException ignored) {
            throw invalid();
        }
    }

    private void markInbox(SupportInput.Reader identity, ObjectNode input) {
        fields(input, "ids", "through");
        if (input.has("ids") == input.has("through")) throw invalid();
        if (input.has("through")) {
            inbox.mark(identity, java.util.List.of(), plain(input, "through", 128, false, true));
            return;
        }
        var ids = input.path("ids");
        if (!ids.isArray() || ids.isEmpty() || ids.size() > 50) throw invalid();
        var values = new java.util.ArrayList<UUID>();
        for (var value : ids) values.add(id(input.objectNode().set("id", value), "id"));
        inbox.mark(identity, values, null);
    }

    private static int pageSize(ObjectNode input) {
        var limit = input.path("limit");
        if (!limit.isMissingNode() && (!limit.isIntegralNumber() || !limit.canConvertToInt())) throw invalid();
        return size(limit.asInt(20));
    }

    private static int size(int limit) {
        if (limit < 1 || limit > 50) throw invalid();
        return limit;
    }

    private static SupportTickets.Cursor cursor(String value) {
        if (value == null) return null;
        if (value.length() > 128) throw invalid();
        try {
            String[] parts = value.split("/", -1);
            if (parts.length != 2) throw invalid();
            return new SupportTickets.Cursor(OffsetDateTime.parse(parts[0]), UUID.fromString(parts[1]));
        } catch (IllegalArgumentException | java.time.DateTimeException ignored) {
            throw invalid();
        }
    }

    private static ResponseEntity<?> ok(Object body) {
        return ResponseEntity.ok().headers(PRIVATE_HEADERS).body(body);
    }

    @ExceptionHandler(SupportException.class)
    ResponseEntity<?> rejected(SupportException failure) {
        var response = ResponseEntity.status(failure.status).headers(PRIVATE_HEADERS);
        if (failure.retryAt == null) return response.body(Map.of("error", failure.code));
        return response.header("Retry-After", Long.toString(failure.retryAfter))
                .body(Map.of("error", failure.code, "retryAt", failure.retryAt.toString()));
    }

    @ExceptionHandler({DataAccessException.class, TransactionException.class})
    ResponseEntity<?> unavailable() {
        return ResponseEntity.status(503).headers(PRIVATE_HEADERS).body(Map.of("error", "support_unavailable"));
    }
}
