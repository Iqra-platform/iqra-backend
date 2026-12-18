package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.util.UUID;
import org.iqra.controlplane.gateway.GatewayClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Profile("service")
class AdminAccountAccessController {
    record Access(long revision, UUID operationId, boolean blocked, boolean confirmed) {}
    record Change(long expectedRevision, UUID operationId, Boolean blocked, String reason) {}
    record Delivery(String rk, Access access) {}
    record StateChange(String state, Integer durationHours, String reason) {}
    record StateResult(String state, Long until) {}
    record AccountRef(String rk, String state) {}

    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final ObjectProvider<GatewayClient> gateway;
    private final ObjectMapper json;

    AdminAccountAccessController(JdbcTemplate db, TransactionTemplate tx, ObjectProvider<GatewayClient> gateway, ObjectMapper json) {
        this.db = db;
        this.tx = tx;
        this.gateway = gateway;
        this.json = json;
    }

    @GetMapping("/admin/customers/{id}/access")
    ResponseEntity<Access> detail(HttpServletRequest request, @PathVariable UUID id) {
        owner(request);
        account(id, false);
        return response(read(id));
    }

    @PutMapping("/admin/customers/{id}/access")
    ResponseEntity<Access> change(HttpServletRequest request, @PathVariable UUID id, @RequestBody Change change) {
        String actor = owner(request);
        if (change.operationId() == null || change.blocked() == null || change.expectedRevision() < 0
                || change.reason() == null || change.reason().isBlank() || change.reason().length() > 500)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        Delivery delivery = tx.execute(status -> {
            String rk = account(id, true);
            Access previous = read(id);
            if (change.operationId().equals(previous.operationId())) {
                if (change.blocked() != previous.blocked() || change.expectedRevision() != previous.revision() - 1)
                    throw new ResponseStatusException(HttpStatus.CONFLICT);
                return new Delivery(rk, previous);
            }
            if (!previous.confirmed() || change.expectedRevision() != previous.revision())
                throw new ResponseStatusException(HttpStatus.CONFLICT);
            long next = previous.revision() + 1;
            db.update("""
                INSERT INTO iqra.admin_account_access(account_id, revision, operation_id, blocked)
                VALUES (?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision,
                  operation_id=excluded.operation_id, blocked=excluded.blocked, confirmed=false, updated_at=CURRENT_TIMESTAMP
                """, id, next, change.operationId(), change.blocked());
            db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, before, after)
                VALUES (?, ?, 'customer.access.request', 'account', ?, ?, ?::jsonb, ?::jsonb)
                """, change.operationId(), actor, id.toString(), change.reason().trim(),
                json.createObjectNode().put("blocked", previous.blocked()).put("revision", previous.revision()).toString(),
                json.createObjectNode().put("blocked", change.blocked()).put("revision", next).toString());
            return new Delivery(rk, new Access(next, change.operationId(), change.blocked(), false));
        });
        if (delivery.access().confirmed()) return response(delivery.access());

        GatewayClient client = gateway.getIfAvailable();
        if (client == null) return response(delivery.access());
        try {
            byte[] body = json.writeValueAsBytes(json.createObjectNode().put("accountId", id.toString())
                    .put("revision", delivery.access().revision()).put("blocked", delivery.access().blocked()));
            var result = client.send("PUT", "/internal/readers/" + delivery.rk() + "/access", body);
            if (result.statusCode() == 204) {
                tx.executeWithoutResult(status -> {
                    int updated = db.update("""
                        UPDATE iqra.admin_account_access SET confirmed=true, updated_at=CURRENT_TIMESTAMP
                        WHERE account_id=? AND operation_id=? AND NOT confirmed
                        """, id, change.operationId());
                    if (updated > 0) db.update("""
                        INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                        VALUES (?, ?, 'customer.access.confirm', 'account', ?, 'Gateway acknowledged the exact revision')
                        """, UUID.randomUUID(), actor, id.toString());
                });
                return response(read(id));
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (IOException failed) {
            // The request may have been applied remotely; the same operation can be retried.
        }
        return response(delivery.access());
    }

    @PostMapping("/admin/customers/{id}/state")
    ResponseEntity<StateResult> changeState(HttpServletRequest request, @PathVariable UUID id, @RequestBody StateChange change) {
        String actor = owner(request);
        if (change.state() == null || !java.util.Set.of("active", "suspended").contains(change.state())
                || change.reason() == null || change.reason().isBlank() || change.reason().length() > 500)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        Long until = null;
        if ("suspended".equals(change.state())) {
            if (change.durationHours() == null || change.durationHours() < 1 || change.durationHours() > 2160)
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            until = java.time.Instant.now().plusSeconds(change.durationHours().longValue() * 3600L).toEpochMilli();
        }
        String trimmedReason = change.reason().trim();
        AccountRef target = db.query(
                "SELECT rk, state FROM iqra.accounts WHERE id=? AND identity_observed AND deleted_at IS NULL AND state<>'deleting'",
                (row, index) -> new AccountRef(row.getString(1), row.getString(2)), id)
                .stream().filter(ref -> ref.rk().matches("[A-Za-z0-9_-]{22}")).findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (read(id).blocked()) throw new ResponseStatusException(HttpStatus.CONFLICT, "Unblock account first");
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        try {
            var payload = json.createObjectNode().put("state", change.state()).put("reason", trimmedReason);
            if (until != null) payload.put("until", until);
            else payload.putNull("until");
            var result = client.send("POST", "/internal/readers/" + target.rk() + "/state", json.writeValueAsBytes(payload));
            if (result.statusCode() == 409) throw new ResponseStatusException(HttpStatus.CONFLICT);
            if (result.statusCode() == 404) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            if (result.statusCode() != 204) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        } catch (IOException failed) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        }
        Long finalUntil = until;
        tx.executeWithoutResult(status -> {
            db.update("UPDATE iqra.accounts SET state=? WHERE id=?", change.state(), id);
            var after = json.createObjectNode().put("state", change.state());
            if (finalUntil != null) after.put("until", finalUntil);
            else after.putNull("until");
            db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, before, after)
                VALUES (?, ?, 'customer.state.change', 'account', ?, ?, ?::jsonb, ?::jsonb)
                """, UUID.randomUUID(), actor, id.toString(), trimmedReason,
                json.createObjectNode().put("state", target.state()).toString(),
                after.toString());
        });
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new StateResult(change.state(), until));
    }

    private String account(UUID id, boolean lock) {
        return db.query("SELECT rk FROM iqra.accounts WHERE id=? AND identity_observed AND deleted_at IS NULL AND state<>'deleting'"
                        + (lock ? " FOR UPDATE" : ""), (row, index) -> row.getString(1), id)
                .stream().filter(rk -> rk.matches("[A-Za-z0-9_-]{22}")).findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    private Access read(UUID id) {
        return db.query("SELECT revision, operation_id, blocked, confirmed FROM iqra.admin_account_access WHERE account_id=?",
                (row, index) -> new Access(row.getLong(1), row.getObject(2, UUID.class), row.getBoolean(3), row.getBoolean(4)), id)
                .stream().findFirst().orElse(new Access(0, null, false, true));
    }

    private static String owner(HttpServletRequest request) {
        if (!"owner".equals(request.getAttribute("iqra.admin.role"))) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return (String) request.getAttribute("iqra.admin.email");
    }

    private static ResponseEntity<Access> response(Access access) {
        return ResponseEntity.status(access.confirmed() ? HttpStatus.OK : HttpStatus.ACCEPTED).cacheControl(CacheControl.noStore()).body(access);
    }
}
