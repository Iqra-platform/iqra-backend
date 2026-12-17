package org.iqra.controlplane;

import java.util.Map;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.dao.DataAccessException;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcOperations;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
class HealthController {
    private final ObjectProvider<JdbcOperations> jdbc;

    HealthController(ObjectProvider<JdbcOperations> jdbc) {
        this.jdbc = jdbc;
    }

    @GetMapping("/v1/health")
    Map<String, Boolean> health() {
        return Map.of("ok", true);
    }

    @GetMapping("/v1/ready")
    ResponseEntity<Map<String, Boolean>> ready() {
        JdbcOperations db = jdbc.getIfAvailable();
        if (db != null) {
            try {
                Boolean appRole = db.queryForObject("""
                        SELECT pg_has_role(current_user, 'iqra_app', 'USAGE')
                           AND NOT pg_has_role(current_user, 'iqra_migrator', 'MEMBER')
                        """, Boolean.class);
                if (Boolean.TRUE.equals(appRole)) {
                    db.execute("SELECT 1 FROM iqra.admin_users WHERE false");
                    db.execute("SELECT 1 FROM iqra.processed_events WHERE false");
                    db.execute("SELECT 1 FROM iqra.admin_control_settings WHERE false");
                    return ResponseEntity.ok(Map.of("ok", true));
                }
            } catch (DataAccessException ignored) {
                // Expose readiness without disclosing database configuration.
            }
        }
        return ResponseEntity.status(503).body(Map.of("ok", false));
    }
}
