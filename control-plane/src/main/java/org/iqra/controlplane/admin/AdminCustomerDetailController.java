package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.UUID;
import org.iqra.controlplane.gateway.GatewayClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminCustomerDetailController {
    private final JdbcTemplate db;
    private final ObjectProvider<GatewayClient> gateway;
    private final ObjectMapper json;
    private static final List<String> COUNTERS = List.of("driveUnits", "syncReads", "syncWrites", "syncChecks", "syncConflicts",
            "otherRequests", "downCount", "downBytes", "restoreBytes", "upCount", "upBytes", "calendarCalls", "shardBytesUp");

    AdminCustomerDetailController(JdbcTemplate db, ObjectProvider<GatewayClient> gateway, ObjectMapper json) {
        this.db = db;
        this.gateway = gateway;
        this.json = json;
    }

    record EmailRequest(String reason) {}
    record Email(String email) {}
    record Search(String email) {}
    record Match(UUID id, String maskedEmail) {}

    @PostMapping("/admin/customers/{id}/email")
    @Transactional
    public ResponseEntity<Email> reveal(HttpServletRequest request, @PathVariable UUID id, @RequestBody EmailRequest body) {
        String actor = owner(request);
        String reason = body.reason();
        if (reason == null || !java.util.Set.of("support", "billing", "identity-review").contains(reason))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        var rows = db.query("""
                SELECT email FROM iqra.accounts WHERE id=? AND identity_observed AND deleted_at IS NULL AND state<>'deleting'
                """, (row,index) -> new Email(row.getString(1)), id);
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        // The reason is a fixed category, with no free text that could include the email.
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                VALUES (?, ?, 'customer.email.reveal', 'account', ?, ?)
                """, UUID.randomUUID(), actor, id.toString(), reason);
        return privateResponse(rows.getFirst());
    }

    @PostMapping("/admin/customers/search")
    ResponseEntity<List<Match>> search(HttpServletRequest request, @RequestBody Search body) {
        owner(request);
        String email = body.email();
        if (email == null || email.isBlank() || email.length() > 254 || !email.contains("@"))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return privateResponse(db.query("""
                SELECT id, CASE WHEN position('@' IN email)>1 THEN left(email,1)||'•••@'||split_part(email,'@',2) END
                FROM iqra.accounts WHERE lower(email)=lower(?) AND identity_observed AND deleted_at IS NULL AND state<>'deleting'
                ORDER BY id LIMIT 20
                """, (row,index) -> new Match(row.getObject(1, UUID.class),row.getString(2)), email.trim()));
    }

    @GetMapping("/admin/customers/{id}/errors")
    ResponseEntity<JsonNode> errors(HttpServletRequest request, @PathVariable UUID id) {
        requireStaff(request);
        String rk = db.query("""
                SELECT rk FROM iqra.accounts WHERE id=? AND identity_observed AND deleted_at IS NULL AND state<>'deleting'
                """, (row, index) -> row.getString(1), id).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (!rk.matches("[A-Za-z0-9_-]{22}")) throw unavailable();
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) throw unavailable();
        try {
            var response = client.send("GET", "/internal/readers/" + rk + "/errors/" + id, new byte[0]);
            if (response.statusCode() == 404) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            if (response.statusCode() != 200 || response.body().length > 32_768) throw unavailable();
            return privateResponse(json.readTree(response.body()));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (java.io.IOException failed) {
            throw unavailable();
        }
    }

    @GetMapping("/admin/customers/{id}/usage")
    ResponseEntity<JsonNode> usage(HttpServletRequest request, @PathVariable UUID id) {
        requireStaff(request);
        String rk = db.query("""
                SELECT rk FROM iqra.accounts WHERE id=? AND identity_observed AND deleted_at IS NULL AND state<>'deleting'
                """, (row,index)->row.getString(1), id).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (!rk.matches("[A-Za-z0-9_-]{22}")) throw unavailable();
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) throw unavailable();
        try {
            var response = client.send("GET", "/internal/readers/" + rk + "/usage/" + id, new byte[0]);
            if (response.statusCode() == 404) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            if (response.statusCode() != 200 || response.body().length > 16_384) throw unavailable();
            var body = json.readTree(response.body());
            if (!id.toString().equals(body.path("accountId").asText()) || !body.path("asOf").isIntegralNumber()) throw unavailable();
            var result = json.createObjectNode().put("accountId", id.toString()).put("asOf", body.path("asOf").asLong());
            for (String window : List.of("today","week","month")) {
                var source = body.path(window);
                if (!source.isObject()) throw unavailable();
                var target = result.putObject(window);
                for (String metric : COUNTERS) {
                    var value = source.path(metric);
                    if (!value.isMissingNode()) {
                        if (!value.isIntegralNumber() || !value.canConvertToLong() || value.asLong() < 0
                                || value.asLong() > 9007199254740991L) throw unavailable();
                        target.put(metric, value.asLong());
                    }
                }
            }
            return privateResponse(result);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (java.io.IOException failed) {
            throw unavailable();
        }
    }

    private static void requireStaff(HttpServletRequest request) {
        Object role = request.getAttribute("iqra.admin.role");
        if (!"owner".equals(role) && !"support".equals(role)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static ResponseStatusException unavailable() { return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE); }
    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
