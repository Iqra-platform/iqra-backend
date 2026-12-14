package org.iqra.controlplane.admin;

import java.util.List;
import java.util.Map;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("service")
class AdminPlanCatalogController {
    private final JdbcTemplate db;

    AdminPlanCatalogController(JdbcTemplate db) {
        this.db = db;
    }

    record Plan(String code, String nameAr, String nameEn, boolean active, long accounts, boolean archiveBlocked) {}
    record Catalog(long revision, boolean writable, List<Plan> plans) {}
    private record Row(long revision, Plan plan) {}

    @GetMapping("/admin/plans")
    ResponseEntity<?> list(@RequestAttribute("iqra.admin.role") String role) {
        if (!"owner".equals(role)) return error(403, "feature_disabled");
        try {
            var rows = db.query("""
                    WITH plan_counts AS (
                      SELECT plan_code, count(*) AS readers FROM iqra.accounts
                      WHERE deleted_at IS NULL AND identity_observed GROUP BY plan_code
                    ), referenced AS (
                      SELECT DISTINCT plan_code FROM iqra.subscriptions
                    )
                    SELECT settings.revision, plan.code, coalesce(plan.name_ar, plan.name) AS name_ar,
                        coalesce(plan.name_en, plan.name) AS name_en, plan.active,
                        coalesce(plan_counts.readers, 0) AS readers,
                        (plan.code IN ('free', 'subscriber') OR coalesce(plan_counts.readers, 0) > 0
                          OR referenced.plan_code IS NOT NULL OR settings.pending IS NOT NULL) AS blocked
                    FROM iqra.plans AS plan CROSS JOIN iqra.admin_control_settings AS settings
                    LEFT JOIN plan_counts ON plan_counts.plan_code = plan.code
                    LEFT JOIN referenced ON referenced.plan_code = plan.code
                    ORDER BY plan.code <> 'free', plan.code
                    """, (row, index) -> new Row(row.getLong("revision"), new Plan(row.getString("code"),
                    row.getString("name_ar"), row.getString("name_en"), row.getBoolean("active"),
                    row.getLong("readers"), row.getBoolean("blocked"))));
            if (rows.isEmpty()) return error(503, "busy");
            return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                    .body(new Catalog(rows.getFirst().revision(), false, rows.stream().map(Row::plan).toList()));
        } catch (DataAccessException error) {
            return error(503, "busy");
        }
    }

    private static ResponseEntity<?> error(int status, String code) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore())
                .body(Map.of("error", code, "message", code));
    }
}
