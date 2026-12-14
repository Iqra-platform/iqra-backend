package org.iqra.controlplane.admin;

import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.TransactionException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("service")
class AdminPlanCatalogController {
    private final JdbcTemplate db;

    private final AdminSettings settings;
    private final boolean writesEnabled;

    AdminPlanCatalogController(JdbcTemplate db, AdminSettings settings,
                               @Value("${iqra.plans.writes-enabled:false}") boolean writesEnabled) {
        this.db = db;
        this.settings = settings;
        this.writesEnabled = writesEnabled;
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
                      SELECT plan_code FROM iqra.subscriptions
                      UNION SELECT plan_code FROM iqra.campaign_drafts WHERE plan_code IS NOT NULL
                    )
                    SELECT settings.revision, plan.code, coalesce(plan.name_ar, plan.name) AS name_ar,
                        coalesce(plan.name_en, plan.name) AS name_en, plan.active,
                        coalesce(plan_counts.readers, 0) AS readers,
                        (plan.code IN ('free', 'subscriber') OR coalesce(plan_counts.readers, 0) > 0
                          OR referenced.plan_code IS NOT NULL OR settings.pending IS NOT NULL) AS blocked
                    FROM iqra.plans AS plan CROSS JOIN iqra.admin_control_settings AS settings
                    LEFT JOIN plan_counts ON plan_counts.plan_code = plan.code
                    LEFT JOIN referenced ON referenced.plan_code = plan.code
                    WHERE plan.archived_at IS NULL
                    ORDER BY plan.code <> 'free', plan.code
                    """, (row, index) -> new Row(row.getLong("revision"), new Plan(row.getString("code"),
                    row.getString("name_ar"), row.getString("name_en"), row.getBoolean("active"),
                    row.getLong("readers"), row.getBoolean("blocked"))));
            if (rows.isEmpty()) return error(503, "busy");
            return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                    .body(new Catalog(rows.getFirst().revision(), writesEnabled && settings.planPublisherAvailable(), rows.stream().map(Row::plan).toList()));
        } catch (DataAccessException error) {
            return error(503, "busy");
        }
    }

    @PostMapping(path = "/admin/plans", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> create(@RequestAttribute("iqra.admin.role") String role,
                             @RequestAttribute("iqra.admin.email") String actor,
                             @RequestHeader(name = "Idempotency-Key", required = false) String key,
                             @RequestBody byte[] raw) {
        return mutate(role, actor, key, "create", null, raw);
    }

    @PatchMapping(path = "/admin/plans/{code}", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> edit(@RequestAttribute("iqra.admin.role") String role,
                             @RequestAttribute("iqra.admin.email") String actor,
                             @RequestHeader(name = "Idempotency-Key", required = false) String key,
                             @PathVariable String code, @RequestBody byte[] raw) {
        return mutate(role, actor, key, "edit", code, raw);
    }

    @PutMapping(path = "/admin/plans/{code}/limits", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> limits(@RequestAttribute("iqra.admin.role") String role,
                             @RequestAttribute("iqra.admin.email") String actor,
                             @RequestHeader(name = "Idempotency-Key", required = false) String key,
                             @PathVariable String code, @RequestBody byte[] raw) {
        return mutate(role, actor, key, "limits", code, raw);
    }

    @DeleteMapping(path = "/admin/plans/{code}", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<?> archive(@RequestAttribute("iqra.admin.role") String role,
                             @RequestAttribute("iqra.admin.email") String actor,
                             @RequestHeader(name = "Idempotency-Key", required = false) String key,
                             @PathVariable String code, @RequestBody byte[] raw) {
        return mutate(role, actor, key, "archive", code, raw);
    }

    private ResponseEntity<?> mutate(String role, String actor, String key, String action, String code, byte[] raw) {
        if (!"owner".equals(role)) return error(403, "feature_disabled");
        if (!writesEnabled) return error(503, "busy");
        try {
            AdminSettings.CatalogResult result = settings.savePlan(actor, key, action, code, raw);
            if (result.stale()) return error(409, "conflict");
            return switch (result.outcome()) {
                case APPLIED -> action.equals("create") ? ResponseEntity.status(201).cacheControl(CacheControl.noStore())
                        .body(Map.of("operationId", result.operationId()))
                        : ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
                case UNCONFIRMED -> result.operationId() == null ? error(503, "busy")
                        : ResponseEntity.accepted().cacheControl(CacheControl.noStore())
                        .body(Map.of("operationId", result.operationId()));
                case REJECTED -> error(400, "bad_request");
            };
        } catch (PlanPublication.PlanConflict ignored) {
            return error(409, "conflict");
        } catch (PlanPublication.PlanMissing ignored) {
            return error(404, "not_found");
        } catch (ControlPatch.InvalidPatch ignored) {
            return error(400, "bad_request");
        } catch (DataAccessException | TransactionException ignored) {
            return error(503, "busy");
        }
    }

    private static ResponseEntity<?> error(int status, String code) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore())
                .body(Map.of("error", code, "message", code));
    }
}
