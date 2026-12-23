package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.iqra.controlplane.gateway.GatewayClient;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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
class AdminDevUsageController {
    private static final Logger log = LoggerFactory.getLogger(AdminDevUsageController.class);
    private final JdbcTemplate db;
    private final ObjectProvider<GatewayClient> gateway;
    private final ObjectMapper json;
    private final ConcurrentHashMap<UUID, NeonCounter> neonCounters = new ConcurrentHashMap<>();

    private static final class NeonCounter {
        final AtomicLong queries = new AtomicLong();
        final AtomicLong rowsWritten = new AtomicLong();
    }

    AdminDevUsageController(JdbcTemplate db, ObjectProvider<GatewayClient> gateway, ObjectMapper json) {
        this.db = db;
        this.gateway = gateway;
        this.json = json;
    }

    @GetMapping("/admin/customers/{id}/dev-usage")
    ResponseEntity<JsonNode> getDevUsage(HttpServletRequest request, @PathVariable UUID id) {
        owner(request);
        String rk = lookupReaderKey(id);
        NeonCounter counter = neonCounters.computeIfAbsent(id, ignored -> new NeonCounter());
        long estQueries = counter.queries.incrementAndGet();
        GatewayClient client = requireGateway();
        try {
            var response = client.send("GET", "/internal/readers/" + rk + "/dev-usage/" + id, new byte[0]);
            if (response.statusCode() == 404) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            if (response.statusCode() != 200 || response.body().length > 131_072) {
                log.warn("dev_usage_read_unexpected_status status={}", response.statusCode());
                throw unavailable();
            }
            var parsed = json.readTree(response.body());
            if (!parsed.isObject() || !id.toString().equals(parsed.path("accountId").asText())) throw unavailable();
            ObjectNode result = (ObjectNode) parsed;
            ObjectNode cp = result.putObject("controlPlane");
            cp.put("estNeonQueries", estQueries);
            cp.put("estNeonRowsWritten", counter.rowsWritten.get());
            return privateResponse(result);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (java.io.IOException failed) {
            throw unavailable();
        }
    }

    @PostMapping("/admin/customers/{id}/dev-usage/reset")
    @Transactional
    public ResponseEntity<JsonNode> resetDevUsage(HttpServletRequest request, @PathVariable UUID id) {
        String actor = owner(request);
        String rk = lookupReaderKey(id);
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                VALUES (?, ?, 'dev_usage.reset', 'account', ?, 'dev-usage-lab-reset')
                """, UUID.randomUUID(), actor, id.toString());
        GatewayClient client = requireGateway();
        try {
            var response = client.send("POST", "/internal/readers/" + rk + "/dev-usage/" + id + "/reset", new byte[0]);
            if (response.statusCode() == 404) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            if (response.statusCode() != 200 || response.body().length > 16_384) {
                log.warn("dev_usage_reset_unexpected_status status={}", response.statusCode());
                throw unavailable();
            }
            neonCounters.remove(id);
            return privateResponse(json.readTree(response.body()));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (java.io.IOException failed) {
            throw unavailable();
        }
    }

    private String lookupReaderKey(UUID id) {
        String rk = db.query("""
                SELECT rk FROM iqra.accounts WHERE id=? AND identity_observed AND deleted_at IS NULL AND state<>'deleting'
                """, (row, index) -> row.getString(1), id).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (!rk.matches("[A-Za-z0-9_-]{22}")) throw unavailable();
        return rk;
    }

    private GatewayClient requireGateway() {
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) throw unavailable();
        return client;
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static ResponseStatusException unavailable() {
        return new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
    }

    private static <T> ResponseEntity<T> privateResponse(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
