package org.iqra.controlplane.admin;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.Arrays;
import java.util.Set;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

/** Provider adapters must verify authenticity before constructing an event. Initially test events only. */
@Service
@Profile("service")
public class VerifiedPaymentLedger {
    private final JdbcTemplate db;

    VerifiedPaymentLedger(JdbcTemplate db) { this.db = db; }

    public record Event(String provider, String merchant, String environment, String eventRef, byte[] digest,
                        UUID orderId, UUID attemptId, String effectRef, String kind, String currency,
                        long amountMinor, Instant occurredAt) {}
    private record Order(UUID account, String currency, long amount) {}

    @Transactional
    public boolean acceptTestEvent(Event event) {
        if (event.orderId() == null || event.attemptId() == null || event.occurredAt() == null
                || event.kind() == null || !validRef(event.provider()) || !validRef(event.merchant())
                || !validRef(event.eventRef()) || !validRef(event.effectRef()) || event.currency() == null
                || !"test".equals(event.environment()) || event.digest() == null || event.digest().length != 32
                || !Set.of("capture", "refund", "failed").contains(event.kind())
                || event.amountMinor() < 0 || ("failed".equals(event.kind()) && event.amountMinor() != 0)
                || (!"failed".equals(event.kind()) && event.amountMinor() == 0)) throw invalid();
        // Serialize immutable order effects without granting UPDATE privileges to the ledger.
        db.query("SELECT pg_advisory_xact_lock(hashtextextended(?, 713013))", row -> {}, event.orderId().toString());
        Order order = db.query("""
                SELECT o.account_id, o.currency, o.amount_minor FROM iqra.billing_orders o
                JOIN iqra.billing_attempts a ON a.order_id=o.id
                WHERE o.id=? AND a.id=? AND a.provider=? AND a.merchant=? AND a.environment=?
                """, (row, i) -> new Order(row.getObject(1, UUID.class), row.getString(2), row.getLong(3)),
                event.orderId(), event.attemptId(), event.provider(), event.merchant(), event.environment())
                .stream().findFirst().orElseThrow(VerifiedPaymentLedger::invalid);
        if (!order.currency().equals(event.currency())) throw invalid();

        UUID eventId = UUID.randomUUID();
        int inserted = db.update("""
                INSERT INTO iqra.billing_events(id, provider, merchant, environment, external_event_id, payload_digest, verified_at)
                VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT (provider, merchant, environment, external_event_id) DO NOTHING
                """, eventId, event.provider(), event.merchant(), event.environment(), event.eventRef(), event.digest());
        if (inserted == 0) {
            byte[] existing = db.queryForObject("""
                    SELECT payload_digest FROM iqra.billing_events
                    WHERE provider=? AND merchant=? AND environment=? AND external_event_id=?
                    """, byte[].class, event.provider(), event.merchant(), event.environment(), event.eventRef());
            if (!Arrays.equals(existing, event.digest())) throw conflict();
            return false;
        }

        var prior = db.query("""
                SELECT attempt_id, order_id, currency, amount_minor FROM iqra.billing_effects
                WHERE provider=? AND merchant=? AND environment=? AND kind=? AND provider_effect_ref=?
                """, (row, i) -> row.getObject(1, UUID.class).equals(event.attemptId())
                && row.getObject(2, UUID.class).equals(event.orderId())
                && row.getString(3).equals(event.currency()) && row.getLong(4) == event.amountMinor(),
                event.provider(), event.merchant(), event.environment(), event.kind(), event.effectRef());
        if (!prior.isEmpty()) {
            if (!prior.getFirst()) throw conflict();
            return false;
        }

        long captures = total(event.orderId(), "capture");
        long refunds = total(event.orderId(), "refund");
        if ("capture".equals(event.kind()) && event.amountMinor() > order.amount() - captures) throw conflict();
        if ("refund".equals(event.kind()) && event.amountMinor() > captures - refunds) throw conflict();
        db.update("""
                INSERT INTO iqra.billing_effects(id, event_id, attempt_id, order_id, account_id, currency, provider,
                    merchant, environment, provider_effect_ref, kind, amount_minor, occurred_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, UUID.randomUUID(), eventId, event.attemptId(), event.orderId(), order.account(), event.currency(),
                event.provider(), event.merchant(), event.environment(), event.effectRef(), event.kind(),
                event.amountMinor(), Timestamp.from(event.occurredAt()));
        return true;
    }

    private long total(UUID order, String kind) {
        Long value = db.queryForObject("SELECT coalesce(sum(amount_minor),0) FROM iqra.billing_effects WHERE order_id=? AND kind=?",
                Long.class, order, kind);
        return value == null ? 0 : value;
    }

    private static boolean validRef(String value) { return value != null && !value.isBlank() && value.length() <= 256; }

    private static ResponseStatusException invalid() { return new ResponseStatusException(HttpStatus.BAD_REQUEST); }
    private static ResponseStatusException conflict() { return new ResponseStatusException(HttpStatus.CONFLICT, "Payment requires reconciliation"); }
}
