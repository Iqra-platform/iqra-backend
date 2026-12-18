package org.iqra.controlplane.admin;

import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
@Profile("service")
public class CouponService {
    private final JdbcTemplate db;
    private final String configuredKey;

    CouponService(JdbcTemplate db, @Value("${IQRA_COUPON_HMAC_KEY:}") String configuredKey) {
        this.db = db;
        this.configuredKey = configuredKey;
    }

    public record Campaign(UUID id, String label, int durationMonths, Instant claimBefore, int cap,
                           int redeemed, boolean paused, long revision) {}
    public record Grant(UUID id, Instant startsAt, Instant expiresAt, String planCode) {}
    private record Claim(Campaign campaign, String planCode) {}

    @Transactional
    public Campaign create(String actor, String code, String label, String planCode, int months,
                           Instant deadline, int cap, String reason, Instant now) {
        if (!"subscriber".equals(planCode) || label == null || label.isBlank()
                || label.length() > 100 || cap <= 0 || deadline == null || !deadline.isAfter(now)) throw invalid();
        validateReason(reason);
        expiry(deadline, months);
        byte[] digest = digest(code);
        // Avoid storing the credential itself in campaign display text or audit metadata.
        String canonical = code.trim().toUpperCase(Locale.ROOT);
        if (label.toUpperCase(Locale.ROOT).contains(canonical) || reason.toUpperCase(Locale.ROOT).contains(canonical)) throw invalid();
        UUID id = UUID.randomUUID();
        try {
            db.update("""
                    INSERT INTO iqra.coupon_campaigns
                    (id, code_digest, label, plan_code, duration_months, claim_before, redemption_cap, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """, id, digest, label, planCode, months, Timestamp.from(deadline), cap, Timestamp.from(now));
        } catch (DuplicateKeyException collision) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Coupon code exists");
        }
        audit(actor, id, "coupon.create", reason);
        return new Campaign(id, label, months, deadline, cap, 0, false, 1);
    }

    public List<Campaign> list(UUID after, int size, LocalDate from, LocalDate through) {
        return list(after, size, from, through, 0);
    }

    public List<Campaign> list(UUID after, int size, LocalDate from, LocalDate through, long offset) {
        if (size < 1 || size > 50) throw invalid();
        if ((from == null) != (through == null) || from != null && through.isBefore(from)) throw invalid();
        var zone = ZoneId.of("Africa/Cairo");
        Timestamp start = from == null ? null : Timestamp.from(from.atStartOfDay(zone).toInstant());
        Timestamp end = through == null ? null : Timestamp.from(through.plusDays(1).atStartOfDay(zone).toInstant());
        return db.query("""
                SELECT id, label, duration_months, claim_before, redemption_cap, redeemed, paused, revision, plan_code
                FROM iqra.coupon_campaigns
                WHERE (?::uuid IS NULL OR id > ?::uuid)
                  AND (?::timestamptz IS NULL OR created_at>=?::timestamptz)
                  AND (?::timestamptz IS NULL OR created_at<?::timestamptz) ORDER BY id LIMIT ? OFFSET ?
                """, (row, index) -> campaign(row), after, after, start, start, end, end, size, offset);
    }

    public Long count(LocalDate from, LocalDate through) {
        if ((from == null) != (through == null) || from != null && through.isBefore(from)) throw invalid();
        var zone = ZoneId.of("Africa/Cairo");
        Timestamp start = from == null ? null : Timestamp.from(from.atStartOfDay(zone).toInstant());
        Timestamp end = through == null ? null : Timestamp.from(through.plusDays(1).atStartOfDay(zone).toInstant());
        return db.queryForObject("""
                SELECT count(*) FROM iqra.coupon_campaigns
                WHERE (?::timestamptz IS NULL OR created_at>=?::timestamptz)
                  AND (?::timestamptz IS NULL OR created_at<?::timestamptz)
                """, Long.class, start, start, end, end);
    }

    @Transactional
    public Campaign setPaused(String actor, UUID id, long revision, boolean paused, String reason) {
        validateReason(reason);
        int count = db.update("""
                UPDATE iqra.coupon_campaigns SET paused=?, revision=revision+1 WHERE id=? AND revision=?
                """, paused, id, revision);
        if (count != 1) throw new ResponseStatusException(HttpStatus.CONFLICT, "Coupon changed");
        audit(actor, id, paused ? "coupon.pause" : "coupon.resume", reason);
        return db.queryForObject("SELECT * FROM iqra.coupon_campaigns WHERE id=?", (row, i) -> campaign(row), id);
    }

    @Transactional
    public Grant redeemAuthenticated(UUID accountId, String routingKey, String code, Instant now) {
        var verified = db.query("SELECT id FROM iqra.accounts WHERE id=? AND rk=? AND identity_observed AND deleted_at IS NULL",
                (row, index) -> row.getObject(1, UUID.class), accountId, routingKey);
        if (verified.isEmpty()) throw unavailable();
        return redeem(accountId, code, now);
    }

    /** Invoked only with the authenticated account resolved by the trusted reader path. */
    @Transactional
    public Grant redeem(UUID accountId, String code, Instant now) {
        byte[] digest = digest(code);
        var claim = db.query("SELECT * FROM iqra.coupon_campaigns WHERE code_digest=? FOR UPDATE",
                (row, index) -> new Claim(campaign(row), row.getString("plan_code")), digest)
                .stream().findFirst().orElseThrow(CouponService::unavailable);
        UUID campaignId = claim.campaign().id();
        var account = db.query("""
                SELECT plan_code, state FROM iqra.accounts
                WHERE id=? AND identity_observed AND deleted_at IS NULL FOR UPDATE
                """, (row, index) -> List.of(row.getString("plan_code"), row.getString("state")), accountId)
                .stream().findFirst().orElseThrow(CouponService::unavailable);
        if (!"active".equals(account.get(1))) throw unavailable();
        var prior = db.query("""
                SELECT g.id, g.starts_at, g.expires_at, g.plan_code
                FROM iqra.coupon_redemptions r JOIN iqra.entitlement_grants g ON g.id=r.grant_id
                WHERE r.campaign_id=? AND r.account_id=?
                """, (row, index) -> new Grant(row.getObject(1, UUID.class),
                row.getTimestamp(2).toInstant(), row.getTimestamp(3).toInstant(), row.getString(4)), campaignId, accountId);
        if (!prior.isEmpty()) return prior.getFirst();

        var campaign = claim.campaign();
        if (campaign.paused() || !now.isBefore(campaign.claimBefore()) || campaign.redeemed() >= campaign.cap()
                || !"free".equals(account.getFirst())) throw unavailable();
        var existing = db.queryForObject("""
                SELECT count(*) FROM iqra.entitlement_grants g
                WHERE account_id=? AND starts_at<=? AND (expires_at IS NULL OR expires_at>?)
                  AND NOT EXISTS (SELECT 1 FROM iqra.entitlement_revocations r WHERE r.grant_id=g.id AND r.revoked_at<=?)
                """, Long.class, accountId, Timestamp.from(now), Timestamp.from(now), Timestamp.from(now));
        if (existing != null && existing > 0) throw unavailable();

        Instant end = expiry(now, campaign.durationMonths());
        UUID redemption = UUID.randomUUID();
        UUID grant = UUID.randomUUID();
        db.update("UPDATE iqra.coupon_campaigns SET redeemed=redeemed+1, revision=revision+1 WHERE id=?", campaignId);
        db.update("""
                INSERT INTO iqra.entitlement_grants(id, account_id, plan_code, source, source_id, starts_at, expires_at)
                VALUES (?, ?, ?, 'coupon', ?, ?, ?)
                """, grant, accountId, claim.planCode(), redemption, Timestamp.from(now), Timestamp.from(end));
        db.update("""
                INSERT INTO iqra.coupon_redemptions(id, campaign_id, account_id, grant_id, redeemed_at)
                VALUES (?, ?, ?, ?, ?)
                """, redemption, campaignId, accountId, grant, Timestamp.from(now));
        Long revision = db.queryForObject("""
                INSERT INTO iqra.account_entitlement_revisions(account_id, revision) VALUES (?, 1)
                ON CONFLICT (account_id) DO UPDATE SET revision=iqra.account_entitlement_revisions.revision+1
                RETURNING revision
                """, Long.class, accountId);
        db.update("""
                INSERT INTO iqra.entitlement_deliveries(id, grant_id, account_id, revision, state, next_attempt_at)
                VALUES (?, ?, ?, ?, 'pending', ?)
                """, UUID.randomUUID(), grant, accountId, revision, Timestamp.from(now));
        return new Grant(grant, now, end, claim.planCode());
    }

    public static Instant expiry(Instant start, int months) {
        if (months <= 0) throw invalid();
        try {
            var target = start.atOffset(ZoneOffset.UTC).plusMonths(months);
            if (target.getYear() > 9999) throw invalid();
            return target.toInstant();
        } catch (DateTimeException | ArithmeticException overflow) {
            throw invalid();
        }
    }

    private byte[] digest(String code) {
        String canonical = code == null ? "" : code.trim().toUpperCase(Locale.ROOT);
        if (!canonical.matches("[A-Z0-9-]{3,64}")) throw invalid();
        try {
            byte[] key = Base64.getDecoder().decode(configuredKey);
            if (key.length < 32) throw new IllegalArgumentException();
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(canonical.getBytes(StandardCharsets.US_ASCII));
        } catch (Exception failed) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Coupon capability unavailable");
        }
    }

    private static Campaign campaign(java.sql.ResultSet row) throws java.sql.SQLException {
        return new Campaign(row.getObject("id", UUID.class), row.getString("label"), row.getInt("duration_months"),
                row.getTimestamp("claim_before").toInstant(), row.getInt("redemption_cap"), row.getInt("redeemed"),
                row.getBoolean("paused"), row.getLong("revision"));
    }

    private static void validateReason(String reason) {
        if (reason == null || reason.isBlank() || reason.length() > 500) throw invalid();
    }

    private void audit(String actor, UUID id, String action, String reason) {
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason)
                VALUES (?, ?, ?, 'coupon_campaign', ?, ?)
                """, UUID.randomUUID(), actor, action, id.toString(), reason);
    }

    private static ResponseStatusException invalid() { return new ResponseStatusException(HttpStatus.BAD_REQUEST); }
    private static ResponseStatusException unavailable() { return new ResponseStatusException(HttpStatus.CONFLICT, "Coupon unavailable"); }
}
