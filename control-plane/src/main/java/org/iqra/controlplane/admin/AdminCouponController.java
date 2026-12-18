package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminCouponController {
    private final CouponService coupons;
    private final CouponDelivery delivery;

    AdminCouponController(CouponService coupons, CouponDelivery delivery) { this.coupons = coupons; this.delivery = delivery; }

    record Page(List<CouponService.Campaign> items, UUID nextCursor, Long total) {}
    record Create(String code, String label, String planCode, JsonNode durationMonths,
                  Instant claimBefore, JsonNode redemptionCap, String reason) {}
    record Pause(Long revision, Boolean paused, String reason) {}

    @GetMapping("/admin/coupons")
    ResponseEntity<Page> list(HttpServletRequest request, @RequestParam(required = false) UUID cursor,
                              @RequestParam(required = false) LocalDate from, @RequestParam(required = false) LocalDate through,
                              @RequestParam(defaultValue = "20") int limit, @RequestParam(required = false) Integer page,
                              @RequestParam(defaultValue = "false") boolean includeTotal) {
        requireOwner(request);
        if (limit < 1 || limit > 49) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        var window = new AdminPageWindow(page, includeTotal, cursor, limit);
        var rows = coupons.list(cursor, limit + 1, from, through, window.offset());
        Long total = includeTotal ? coupons.count(from, through) : null;
        var items = List.copyOf(rows.subList(0, Math.min(limit, rows.size())));
        return privateResponse(new Page(items, rows.size() > items.size() ? items.getLast().id() : null, total));
    }

    @PostMapping("/admin/coupons")
    ResponseEntity<CouponService.Campaign> create(HttpServletRequest request, @RequestBody Create body) {
        String actor = requireOwner(request);
        if (!validInteger(body.durationMonths()) || !validInteger(body.redemptionCap())) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return privateResponse(coupons.create(actor, body.code(), body.label(), body.planCode(), body.durationMonths().asInt(),
                body.claimBefore(), body.redemptionCap().asInt(), body.reason(), Instant.now()));
    }

    @PutMapping("/admin/coupons/{id}/pause")
    ResponseEntity<CouponService.Campaign> pause(HttpServletRequest request, @PathVariable UUID id, @RequestBody Pause body) {
        String actor = requireOwner(request);
        if (body.revision() == null || body.paused() == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return privateResponse(coupons.setPaused(actor, id, body.revision(), body.paused(), body.reason()));
    }

    @PostMapping("/admin/coupons/deliveries/retry")
    ResponseEntity<CouponDelivery.RetrySummary> retry(HttpServletRequest request) {
        return privateResponse(delivery.retryDue(2, requireOwner(request)));
    }

    private static boolean validInteger(JsonNode value) { return value != null && value.isIntegralNumber() && value.canConvertToInt() && value.asInt() > 0; }

    private static String requireOwner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static <T> ResponseEntity<T> privateResponse(T value) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(value);
    }
}
