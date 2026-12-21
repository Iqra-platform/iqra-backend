package org.iqra.controlplane.admin;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.iqra.controlplane.gateway.GatewayClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

@Service
@Profile("service")
class AdminSettings {
    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final ObjectMapper json;
    private final ObjectProvider<GatewayClient> gateway;
    private final ControlPatch patch;
    private final PlanPublication plans;

    enum Outcome { APPLIED, REJECTED, UNCONFIRMED }
    private record State(ObjectNode applied, ObjectNode pending, long revision) {}
    private record Stage(UUID id, Outcome outcome) {}

    AdminSettings(JdbcTemplate db, TransactionTemplate tx, ObjectMapper json, ObjectProvider<GatewayClient> gateway) {
        this.db = db;
        this.tx = tx;
        this.json = json;
        this.gateway = gateway;
        this.patch = new ControlPatch(json);
        this.plans = new PlanPublication(db, json, patch);
    }

    ObjectNode get() {
        var response = patch.withoutRetiredReadingLimits(state(false).applied());
        response.remove("planCatalog");
        return response;
    }

    Outcome save(String actor, byte[] raw) {
        ControlPatch.Change change = patch.parse(raw);
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) return Outcome.UNCONFIRMED;
        // A failed delivery can leave a durable pending update. Reconcile it before staging a different edit.
        Outcome previous = tx.execute(status -> publish(state(true), client));
        if (previous == Outcome.UNCONFIRMED) return previous;
        Stage staged = tx.execute(status -> stage(actor, change));
        if (staged.id() == null) return staged.outcome();
        return tx.execute(status -> finish(staged.id(), client));
    }

    boolean planPublisherAvailable() {
        return gateway.getIfAvailable() != null;
    }

    record CatalogResult(UUID operationId, Outcome outcome, boolean stale) {}

    CatalogResult savePlan(String actor, String key, String action, String code, byte[] raw) {
        var change = plans.parse(action, code, raw);
        UUID id = PlanPublication.operationId(actor, key);
        GatewayClient client = gateway.getIfAvailable();
        if (client == null) return new CatalogResult(null, Outcome.UNCONFIRMED, false);
        var staged = tx.execute(status -> {
            State state = state(true);
            var existing = db.queryForList("""
                    SELECT after->>'planRequestHash' FROM iqra.audit_log WHERE target_type='control_settings'
                    AND target_id=? AND action='control_settings.requested'
                    """, String.class, id.toString());
            if (!existing.isEmpty()) {
                if (!change.digest().equals(existing.getFirst())) return new CatalogResult(id, null, true);
                return new CatalogResult(id, finish(id, client), false);
            }
            if (state.pending() != null) {
                if (publish(state, client) == Outcome.UNCONFIRMED) return new CatalogResult(null, Outcome.UNCONFIRMED, false);
                state = state(true);
            }
            if (state.revision() != change.revision()) return new CatalogResult(id, null, true);
            var modification = plans.stage(state.applied(), change);
            var pending = json.createObjectNode().put("id", id.toString()).put("actor", actor)
                    .put("reason", change.reason()).put("revision", state.revision() + 1);
            pending.set("target", modification.settings());
            pending.set("planMutation", modification.mutation());
            pending.set("previousTier", modification.previousTier());
            db.update("UPDATE iqra.admin_control_settings SET pending=?::jsonb WHERE id", pending.toString());
            var future = auditSnapshot(modification.settings(), modification.mutation())
                    .put("planRequestHash", change.digest());
            audit(id, actor, "control_settings.requested", change.reason(),
                    auditSnapshot(state.applied(), modification.previousTier()), future);
            return new CatalogResult(id, null, false);
        });
        if (staged == null || staged.stale() || staged.outcome() != null) return staged;
        return new CatalogResult(id, tx.execute(status -> finish(id, client)), false);
    }

    private Stage stage(String actor, ControlPatch.Change change) {
        State state = state(true);
        if (state.pending() != null) return new Stage(null, Outcome.UNCONFIRMED);
        ObjectNode target = patch.apply(state.applied(), change);
        if (target.equals(state.applied())) return new Stage(null, Outcome.APPLIED);
        UUID id = UUID.randomUUID();
        var pending = json.createObjectNode().put("id", id.toString()).put("actor", actor)
                .put("reason", change.reason()).put("revision", state.revision() + 1);
        pending.set("target", target);
        db.update("UPDATE iqra.admin_control_settings SET pending=?::jsonb WHERE id", pending.toString());
        audit(id, actor, "control_settings.requested", change.reason(), state.applied(), target);
        return new Stage(id, null);
    }

    private Outcome finish(UUID id, GatewayClient client) {
        State state = state(true);
        if (state.pending() != null && state.pending().path("id").asText().equals(id.toString())) {
            return publish(state, client);
        }
        // Another request may have reconciled this ID while it was acquiring the lock.
        var resolved = db.queryForList("""
                SELECT action FROM iqra.audit_log WHERE target_type='control_settings' AND target_id=?
                AND action IN ('control_settings.applied', 'control_settings.rejected')
                """, String.class, id.toString());
        if (resolved.contains("control_settings.applied")) return Outcome.APPLIED;
        return resolved.contains("control_settings.rejected") ? Outcome.REJECTED : Outcome.UNCONFIRMED;
    }

    private Outcome publish(State state, GatewayClient client) {
        if (state.pending() == null) return Outcome.APPLIED;
        var pending = state.pending();
        UUID id = UUID.fromString(pending.path("id").asText());
        String actor = pending.path("actor").asText();
        String reason = pending.path("reason").asText();
        var target = (ObjectNode) pending.get("target");
        var before = auditSnapshot(state.applied(), pending.get("previousTier"));
        var after = auditSnapshot(target, pending.get("planMutation"));
        long revision = pending.path("revision").asLong();
        var payload = target.deepCopy().put("reason", reason).put("controlRevision", revision);
        int status;
        try {
            if (pending.get("planMutation") instanceof ObjectNode mutation) plans.verifyPending(mutation);
            status = client.send("PUT", "/internal/switches", payload.toString().getBytes(StandardCharsets.UTF_8)).statusCode();
        } catch (PlanPublication.PlanConflict error) {
            status = 400;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            status = 0;
        } catch (IOException error) {
            status = 0;
        }
        if (status == 204) {
            if (pending.get("planMutation") instanceof ObjectNode mutation) plans.apply(mutation);
            db.update("UPDATE iqra.admin_control_settings SET applied=?::jsonb, revision=?, pending=NULL WHERE id", target.toString(), revision);
            audit(id, actor, "control_settings.applied", reason, before, after);
            return Outcome.APPLIED;
        }
        if (status == 400) {
            db.update("UPDATE iqra.admin_control_settings SET pending=NULL WHERE id");
            audit(id, actor, "control_settings.rejected", reason, before, after);
            return Outcome.REJECTED;
        }
        audit(id, actor, "control_settings.unconfirmed", reason, before, after);
        return Outcome.UNCONFIRMED;
    }

    private ObjectNode auditSnapshot(ObjectNode settings, JsonNode tier) {
        if (tier == null) return settings;
        var snapshot = settings.deepCopy();
        snapshot.set("tier", tier);
        return snapshot;
    }

    private void audit(UUID id, String actor, String action, String reason, ObjectNode before, ObjectNode after) {
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, before, after)
                VALUES (?, ?, ?, 'control_settings', ?, ?, ?::jsonb, ?::jsonb)
                """, UUID.randomUUID(), actor, action, id.toString(), reason, before.toString(), after.toString());
    }

    private State state(boolean lock) {
        return db.queryForObject("SELECT applied::text, pending::text, revision FROM iqra.admin_control_settings WHERE id"
                + (lock ? " FOR UPDATE" : ""), (row, index) -> {
            String pending = row.getString(2);
            return new State(parse(row.getString(1)), pending == null ? null : parse(pending), row.getLong(3));
        });
    }

    private ObjectNode parse(String data) {
        try {
            return (ObjectNode) json.readTree(data);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Stored Control Plane settings are invalid", error);
        }
    }
}
