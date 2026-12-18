package org.iqra.controlplane.admin;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.UUID;
import org.iqra.controlplane.gateway.GatewayClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

@Service
@Profile("service")
public class CouponDelivery {
    private final JdbcTemplate db;
    private final TransactionTemplate transactions;
    private final ObjectProvider<GatewayClient> gateway;
    private final ObjectMapper json;

    CouponDelivery(JdbcTemplate db, TransactionTemplate transactions, ObjectProvider<GatewayClient> gateway, ObjectMapper json) {
        this.db = db;
        this.transactions = transactions;
        this.gateway = gateway;
        this.json = json;
    }

    private record Work(UUID id, UUID account, String rk, long revision, String plan, Instant expiration, int attempt) {}
    public record Result(UUID grantId, Instant expiresAt, String status) {}

    record Pending(UUID account, CouponService.Grant grant) {}
    public record RetrySummary(int examined, int applied, int pending, int expired) {}

    public RetrySummary retryDue(int limit, String actor) {
        if (limit < 1 || limit > 10) throw new IllegalArgumentException("Invalid retry batch size");
        var due = db.query("""
                SELECT d.account_id, g.id, g.starts_at, g.expires_at, g.plan_code
                FROM iqra.entitlement_deliveries d JOIN iqra.entitlement_grants g ON d.grant_id=g.id
                JOIN iqra.account_entitlement_revisions r ON r.account_id=d.account_id AND r.revision=d.revision
                JOIN iqra.accounts a ON a.id=d.account_id
                WHERE d.state IN ('pending','failed') AND d.next_attempt_at<=CURRENT_TIMESTAMP
                  AND a.deleted_at IS NULL AND a.state='active'
                  AND NOT EXISTS (SELECT 1 FROM iqra.entitlement_revocations x WHERE x.grant_id=g.id)
                ORDER BY d.next_attempt_at,d.id LIMIT ?
                """, (row,index) -> new Pending(row.getObject(1,UUID.class), new CouponService.Grant(row.getObject(2,UUID.class),
                row.getTimestamp(3).toInstant(),row.getTimestamp(4).toInstant(),row.getString(5))), limit);
        int applied=0, pending=0, expired=0;
        for (var item : due) {
            switch (deliver(item.account(), item.grant()).status()) {
                case "applied" -> applied++;
                case "expired" -> expired++;
                default -> pending++;
            }
        }
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                VALUES (?, ?, 'coupon.delivery.retry', 'entitlement_delivery', 'due', 'Manual retry of due coupon claims')
                """, UUID.randomUUID(), actor);
        return new RetrySummary(due.size(),applied,pending,expired);
    }

    public Result deliver(UUID account, CouponService.Grant grant) {
        Work work = transactions.execute(transaction -> lease(account, grant.id()));
        if (work != null) {
            boolean confirmed = send(work);
            transactions.executeWithoutResult(transaction -> db.update("""
                    UPDATE iqra.entitlement_deliveries SET state=?,
                      next_attempt_at=CURRENT_TIMESTAMP+(? * INTERVAL '1 second')
                      WHERE id=? AND attempts=? AND state='pending'
                    """, confirmed ? "confirmed" : "failed", Math.min(3600, 30L << Math.min(7, work.attempt()-1)), work.id(), work.attempt()));
        }
        String state = db.query("""
                SELECT state FROM iqra.entitlement_deliveries WHERE grant_id=? AND account_id=?
                """, (row, index) -> row.getString(1), grant.id(), account).stream().findFirst().orElse("pending");
        String status = "confirmed".equals(state)
                ? (Instant.now().isBefore(grant.expiresAt()) ? "applied" : "expired")
                : "pending";
        return new Result(grant.id(), grant.expiresAt(), status);
    }

    private Work lease(UUID account, UUID grant) {
        var rows = db.query("""
                SELECT d.id, a.rk, d.revision, g.plan_code, g.expires_at, d.attempts
                FROM iqra.entitlement_deliveries d
                JOIN iqra.entitlement_grants g ON d.grant_id=g.id AND d.account_id=g.account_id
                JOIN iqra.accounts a ON a.id=d.account_id
                JOIN iqra.account_entitlement_revisions r ON r.account_id=d.account_id AND r.revision=d.revision
                WHERE d.account_id=? AND d.grant_id=? AND d.state IN ('pending','failed')
                  AND d.next_attempt_at <= CURRENT_TIMESTAMP AND a.deleted_at IS NULL AND a.state='active'
                  AND NOT EXISTS (SELECT 1 FROM iqra.entitlement_revocations x WHERE x.grant_id=g.id)
                FOR UPDATE OF d SKIP LOCKED
                """, (row, index) -> new Work(row.getObject(1, UUID.class), account, row.getString(2),
                row.getLong(3), row.getString(4), row.getTimestamp(5).toInstant(), row.getInt(6) + 1), account, grant);
        if (rows.isEmpty()) return null;
        Work work = rows.getFirst();
        // Commit the short lease before making a network request.
        db.update("""
                UPDATE iqra.entitlement_deliveries SET attempts=?, state='pending',
                  next_attempt_at=CURRENT_TIMESTAMP+INTERVAL '30 seconds' WHERE id=?
                """, work.attempt(), work.id());
        return work;
    }

    private boolean send(Work work) {
        GatewayClient client = gateway.getIfAvailable();
        if (client == null || !work.rk().matches("[A-Za-z0-9_-]{22}")) return false;
        try {
            var body = json.createObjectNode().put("accountId", work.account().toString()).put("revision", work.revision())
                    .put("plan", work.plan()).put("until", work.expiration().toEpochMilli());
            var response = client.send("PUT", "/internal/readers/" + work.rk() + "/entitlement", json.writeValueAsBytes(body));
            return response.statusCode() == 204;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (java.io.IOException unavailable) {
            return false;
        }
    }
}
