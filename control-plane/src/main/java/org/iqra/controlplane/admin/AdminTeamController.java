package org.iqra.controlplane.admin;

import jakarta.servlet.http.HttpServletRequest;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Set;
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
class AdminTeamController {
    private static final Set<String> ASSIGNABLE_ROLES = Set.of("support", "viewer");
    private final JdbcTemplate db;

    AdminTeamController(JdbcTemplate db) { this.db = db; }

    record Caller(String email, String role) {}
    record Member(String email, String role, Instant lastActiveAt) {}
    record TeamList(List<Member> items) {}
    record InviteRequest(String email, String role) {}
    record RoleRequest(String role) {}

    @GetMapping("/admin/me")
    @Transactional
    ResponseEntity<Caller> me(HttpServletRequest request) {
        String email = (String) request.getAttribute("iqra.admin.email");
        String role = (String) request.getAttribute("iqra.admin.role");
        if (email == null || role == null) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        db.update("UPDATE iqra.admin_users SET last_active_at = CURRENT_TIMESTAMP WHERE email = ?", email);
        return noStore(new Caller(email, role));
    }

    @GetMapping("/admin/team")
    ResponseEntity<TeamList> list(HttpServletRequest request) {
        owner(request);
        var rows = db.query("""
                SELECT email, role, last_active_at FROM iqra.admin_users
                ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'support' THEN 1 ELSE 2 END, email
                """, (row, index) -> {
            Timestamp ts = row.getTimestamp(3);
            return new Member(row.getString(1), row.getString(2), ts == null ? null : ts.toInstant());
        });
        return noStore(new TeamList(rows));
    }

    @PostMapping("/admin/team")
    @Transactional
    ResponseEntity<Member> invite(HttpServletRequest request, @RequestBody InviteRequest body) {
        String actor = owner(request);
        String email = normalizeEmail(body.email());
        String role = requireAssignableRole(body.role());
        int inserted = db.update("""
                INSERT INTO iqra.admin_users(email, role) VALUES (?, ?)
                ON CONFLICT (email) DO NOTHING
                """, email, role);
        if (inserted == 0) throw new ResponseStatusException(HttpStatus.CONFLICT);
        audit(actor, "admin.team.invite", email, "Invited as " + role);
        return ResponseEntity.status(HttpStatus.CREATED).cacheControl(CacheControl.noStore())
                .body(new Member(email, role, null));
    }

    @PatchMapping("/admin/team/{email}")
    @Transactional
    ResponseEntity<Member> updateRole(HttpServletRequest request, @PathVariable String email, @RequestBody RoleRequest body) {
        String actor = owner(request);
        String target = normalizeEmail(email);
        String nextRole = requireAssignableRole(body.role());
        var existing = db.queryForList("SELECT role FROM iqra.admin_users WHERE email = ?", String.class, target);
        if (existing.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        if ("owner".equals(existing.getFirst())) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        db.update("UPDATE iqra.admin_users SET role = ? WHERE email = ?", nextRole, target);
        audit(actor, "admin.team.role", target, existing.getFirst() + " -> " + nextRole);
        return noStore(new Member(target, nextRole, null));
    }

    @DeleteMapping("/admin/team/{email}")
    @Transactional
    ResponseEntity<Void> remove(HttpServletRequest request, @PathVariable String email) {
        String actor = owner(request);
        String target = normalizeEmail(email);
        var existing = db.queryForList("SELECT role FROM iqra.admin_users WHERE email = ?", String.class, target);
        if (existing.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        if ("owner".equals(existing.getFirst())) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        db.update("DELETE FROM iqra.admin_users WHERE email = ?", target);
        audit(actor, "admin.team.remove", target, "Removed " + existing.getFirst() + " member");
        return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
    }

    private void audit(String actor, String action, String targetEmail, String reason) {
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                VALUES (?, ?, ?, 'admin_user', ?, ?)
                """, UUID.randomUUID(), actor, action, targetEmail, reason);
    }

    private static String normalizeEmail(String raw) {
        if (raw == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        String email = raw.trim().toLowerCase();
        if (email.length() < 3 || email.length() > 254 || !email.contains("@")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return email;
    }

    private static String requireAssignableRole(String role) {
        if (role == null || !ASSIGNABLE_ROLES.contains(role)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return role;
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
