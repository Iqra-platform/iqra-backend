package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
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
class AdminProfilesController {
    private final JdbcTemplate db;
    private final ObjectMapper json;

    AdminProfilesController(JdbcTemplate db, ObjectMapper json) {
        this.db = db;
        this.json = json;
    }

    record ProfileDto(String id, String nameEn, String nameAr, String descriptionEn, String descriptionAr,
                      JsonNode planOverrides, JsonNode switches, Instant updatedAt) {}
    record ProfileList(List<ProfileDto> items) {}
    record ProfileRequest(String id, String nameEn, String nameAr, String descriptionEn, String descriptionAr,
                          JsonNode planOverrides, JsonNode switches) {}

    @GetMapping("/admin/profiles")
    ResponseEntity<ProfileList> list(HttpServletRequest request) {
        owner(request);
        var items = db.query("""
                SELECT id, name_en, name_ar, description_en, description_ar, plan_overrides::text, switches::text, updated_at
                FROM iqra.admin_settings_profiles ORDER BY updated_at DESC, id
                """, (row, index) -> {
            try {
                return new ProfileDto(
                        row.getString(1), row.getString(2), row.getString(3),
                        row.getString(4), row.getString(5),
                        json.readTree(row.getString(6)), json.readTree(row.getString(7)),
                        row.getTimestamp(8).toInstant());
            } catch (java.io.IOException e) {
                throw new ResponseStatusException(HttpStatus.INTERNAL_SERVER_ERROR);
            }
        });
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new ProfileList(items));
    }

    @PostMapping("/admin/profiles")
    @Transactional
    ResponseEntity<ProfileDto> create(HttpServletRequest request, @RequestBody ProfileRequest body) {
        String actor = owner(request);
        String id = validateId(body.id());
        validatePayload(body);
        int inserted = db.update("""
                INSERT INTO iqra.admin_settings_profiles(id, name_en, name_ar, description_en, description_ar, plan_overrides, switches, updated_by)
                VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?)
                ON CONFLICT (id) DO NOTHING
                """, id, body.nameEn().trim(), body.nameAr().trim(),
                safeDesc(body.descriptionEn()), safeDesc(body.descriptionAr()),
                body.planOverrides().toString(), body.switches().toString(), actor);
        if (inserted == 0) throw new ResponseStatusException(HttpStatus.CONFLICT);
        audit(actor, "admin.profile.create", id, "Created profile " + body.nameEn().trim());
        return ResponseEntity.status(HttpStatus.CREATED).cacheControl(CacheControl.noStore())
                .body(new ProfileDto(id, body.nameEn().trim(), body.nameAr().trim(),
                        safeDesc(body.descriptionEn()), safeDesc(body.descriptionAr()),
                        body.planOverrides(), body.switches(), Instant.now()));
    }

    @PutMapping("/admin/profiles/{id}")
    @Transactional
    ResponseEntity<ProfileDto> update(HttpServletRequest request, @PathVariable String id, @RequestBody ProfileRequest body) {
        String actor = owner(request);
        String cleanId = validateId(id);
        validatePayload(body);
        int updated = db.update("""
                UPDATE iqra.admin_settings_profiles
                SET name_en = ?, name_ar = ?, description_en = ?, description_ar = ?,
                    plan_overrides = ?::jsonb, switches = ?::jsonb,
                    updated_at = CURRENT_TIMESTAMP, updated_by = ?
                WHERE id = ?
                """, body.nameEn().trim(), body.nameAr().trim(),
                safeDesc(body.descriptionEn()), safeDesc(body.descriptionAr()),
                body.planOverrides().toString(), body.switches().toString(), actor, cleanId);
        if (updated == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        audit(actor, "admin.profile.update", cleanId, "Updated profile " + body.nameEn().trim());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new ProfileDto(cleanId, body.nameEn().trim(), body.nameAr().trim(),
                        safeDesc(body.descriptionEn()), safeDesc(body.descriptionAr()),
                        body.planOverrides(), body.switches(), Instant.now()));
    }

    @DeleteMapping("/admin/profiles/{id}")
    @Transactional
    ResponseEntity<Void> delete(HttpServletRequest request, @PathVariable String id) {
        String actor = owner(request);
        String cleanId = validateId(id);
        int deleted = db.update("DELETE FROM iqra.admin_settings_profiles WHERE id = ?", cleanId);
        if (deleted == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        audit(actor, "admin.profile.delete", cleanId, "Deleted profile");
        return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
    }

    private void audit(String actor, String action, String id, String reason) {
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                VALUES (?, ?, ?, 'settings_profile', ?, ?)
                """, UUID.randomUUID(), actor, action, id, reason);
    }

    private static String validateId(String id) {
        if (id == null || !id.matches("^[a-z0-9_-]{2,64}$")) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return id;
    }

    private static void validatePayload(ProfileRequest body) {
        if (body.nameEn() == null || body.nameEn().isBlank() || body.nameEn().length() > 100
                || body.nameAr() == null || body.nameAr().isBlank() || body.nameAr().length() > 100
                || body.planOverrides() == null || !body.planOverrides().isObject()
                || body.switches() == null || !body.switches().isObject()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (body.planOverrides().toString().length() > 65_536 || body.switches().toString().length() > 16_384) {
            throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE);
        }
    }

    private static String safeDesc(String value) {
        if (value == null) return "";
        String trimmed = value.trim();
        return trimmed.length() > 500 ? trimmed.substring(0, 500) : trimmed;
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }
}
