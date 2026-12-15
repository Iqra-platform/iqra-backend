package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import org.iqra.controlplane.gateway.GatewayClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("service")
class AdminCheckpointController {
    private static final String GATEWAY_PATH = "/internal/checkpoint";
    private final ObjectProvider<GatewayClient> gateway;
    private final JdbcTemplate db;
    private final ObjectMapper json;

    AdminCheckpointController(ObjectProvider<GatewayClient> gateway, JdbcTemplate db, ObjectMapper json) {
        this.gateway = gateway;
        this.db = db;
        this.json = json;
    }

    @GetMapping("/admin/checkpoint")
    ResponseEntity<?> status(@RequestAttribute("iqra.admin.role") String role) {
        if (!"owner".equals(role)) return error(403, "owner_required");
        return exchange("GET", new byte[0], null, null, null);
    }

    @PostMapping(path = "/admin/checkpoint", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> request(@RequestAttribute("iqra.admin.role") String role,
                              @RequestAttribute("iqra.admin.email") String actor,
                              @RequestHeader("Idempotency-Key") String key,
                              @RequestBody JsonNode request) {
        if (!"owner".equals(role)) return error(403, "owner_required");
        if (!key.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}") || !request.isObject()
                || request.size() != 1 || !request.path("reason").isTextual()) return error(400, "bad_request");
        String reason = request.path("reason").asText();
        if (reason.isBlank() || reason.length() > 500 || !reason.equals(reason.strip())) return error(400, "bad_request");
        UUID operation = operationId("checkpoint:" + actor + ":" + key);
        try {
            audit(operation, operation, actor, "checkpoint.requested", reason, null);
            var previous = db.queryForObject("SELECT reason FROM iqra.audit_log WHERE id=?", String.class, operation);
            if (!reason.equals(previous)) return error(409, "idempotency_conflict");
            byte[] body = json.writeValueAsBytes(Map.of("id", operation, "reason", reason));
            return exchange("POST", body, operation, actor, reason);
        } catch (IOException | DataAccessException error) {
            return error(503, "busy");
        }
    }

    private ResponseEntity<?> exchange(String method, byte[] body, UUID operation, String actor, String reason) {
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) return error(503, "busy");
        try {
            var response = client.send(method, GATEWAY_PATH, body);
            int status = response.statusCode();
            if (status == 404) return error(404, "checkpoint_unavailable");
            if (status == 403 || status == 409) return error(status, "checkpoint_rejected");
            if (status != 200 && status != 202) return error(503, "busy");
            JsonNode data = json.readTree(response.body());
            if (data == null || !data.path("revision").canConvertToLong() || !data.path("backedUpRevision").canConvertToLong()
                    || !data.path("failures").canConvertToInt() || (operation != null && !data.path("outcome").isTextual())) {
                return error(503, "busy");
            }
            var result = json.createObjectNode();
            for (String field : new String[] { "revision", "backedUpRevision", "nextRunAt", "failures", "outcome" }) {
                if (data.has(field)) result.set(field, data.get(field));
            }
            if (operation != null) audit(operationId(operation + ":response"), operation, actor,
                    "checkpoint.acknowledged", reason, result.toString());
            return ResponseEntity.status(status).cacheControl(CacheControl.noStore()).body(result);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return error(503, "busy");
        } catch (IOException | DataAccessException error) {
            return error(503, "busy");
        }
    }

    private void audit(UUID id, UUID operation, String actor, String action, String reason, String result) {
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, after)
                VALUES (?, ?, ?, 'reading_checkpoint', ?, ?, ?::jsonb) ON CONFLICT (id) DO NOTHING
                """, id, actor, action, operation.toString(), reason, result);
    }

    private static UUID operationId(String input) {
        return UUID.nameUUIDFromBytes(input.getBytes(StandardCharsets.UTF_8));
    }

    private static ResponseEntity<?> error(int status, String code) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore()).body(Map.of("error", code));
    }
}
