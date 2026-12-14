package org.iqra.controlplane.campaign;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class CampaignDrafts {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final Clock clock;

    @Autowired
    CampaignDrafts(JdbcTemplate db, ObjectMapper json) {
        this(db, json, Clock.systemUTC());
    }

    CampaignDrafts(JdbcTemplate db, ObjectMapper json, Clock clock) {
        this.db = db;
        this.json = json;
        this.clock = clock;
    }

    record Draft(UUID id, long revision, Instant updatedAt, String titleAr, String bodyAr, String titleEn, String bodyEn,
                 String channel, String planCode, String accountAge, String destination) {}
    record Page(List<Draft> items, String nextCursor) {}
    record Cursor(OffsetDateTime at, UUID id) {}
    record Audience(long revision, Instant cutoff, long matchingAccounts, boolean deliveryEstimateAvailable) {}
    private record Creation(UUID id, String hash, Instant createdAt) {}

    Page list(Cursor cursor, int limit) {
        var rows = db.query("""
                SELECT * FROM iqra.campaign_drafts WHERE (?::timestamptz IS NULL OR (updated_at, id) < (?, ?))
                ORDER BY updated_at DESC, id DESC LIMIT ?
                """, (row, index) -> row(row), cursor == null ? null : cursor.at(),
                cursor == null ? null : cursor.at(), cursor == null ? null : cursor.id(), limit + 1);
        if (rows.size() <= limit) return new Page(rows, null);
        var tail = rows.get(limit - 1);
        return new Page(rows.subList(0, limit), tail.updatedAt() + "/" + tail.id());
    }

    @Transactional
    public Draft create(String actor, String key, CampaignInput input) {
        if (input.revision() != null) throw new CampaignInput.Invalid();
        UUID id = UUID.randomUUID();
        String hash = createHash(input);
        Instant now = clock.instant().truncatedTo(ChronoUnit.MICROS);
        checkPlan(input.planCode());
        int rows = db.update("""
                INSERT INTO iqra.campaign_drafts(id, created_by, create_key, create_hash, title_ar, body_ar,
                  title_en, body_en, channel, plan_code, account_age, destination, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (created_by, create_key) DO NOTHING
                """, id, actor, key, hash, input.titleAr(), input.bodyAr(), input.titleEn(), input.bodyEn(),
                input.channel(), input.planCode(), input.accountAge(), input.destination(), ts(now), ts(now));
        if (rows == 0) {
            Creation first = db.queryForObject("""
                    SELECT id, create_hash, created_at FROM iqra.campaign_drafts WHERE created_by = ? AND create_key = ?
                    """, (row, index) -> new Creation(row.getObject("id", UUID.class), row.getString("create_hash"),
                    row.getObject("created_at", OffsetDateTime.class).toInstant()), actor, key);
            if (!hash.equals(first.hash())) throw new CampaignInput.Conflict();
            return draft(first.id(), 1, first.createdAt(), input);
        }
        audit(actor, id, "campaign.draft.created", 1);
        return draft(id, 1, now, input);
    }

    @Transactional
    public Draft update(UUID id, String actor, CampaignInput input) {
        if (input.revision() == null || input.revision() < 1 || input.revision() >= 9_007_199_254_740_991L) {
            throw new CampaignInput.Invalid();
        }
        Draft previous = load(id, true);
        if (previous.revision() != input.revision()) throw new CampaignInput.Conflict();
        checkPlan(input.planCode());
        long revision = previous.revision() + 1;
        Instant now = clock.instant().truncatedTo(ChronoUnit.MICROS);
        db.update("""
                UPDATE iqra.campaign_drafts SET title_ar = ?, body_ar = ?, title_en = ?, body_en = ?, channel = ?,
                  plan_code = ?, account_age = ?, destination = ?, revision = ?, updated_at = ? WHERE id = ?
                """, input.titleAr(), input.bodyAr(), input.titleEn(), input.bodyEn(), input.channel(),
                input.planCode(), input.accountAge(), input.destination(), revision, ts(now), id);
        audit(actor, id, "campaign.draft.updated", revision);
        return draft(id, revision, now, input);
    }

    @Transactional
    public Audience preview(UUID id, long revision) {
        Draft draft = load(id, true);
        if (draft.revision() != revision) throw new CampaignInput.Conflict();
        Instant cutoff = clock.instant().truncatedTo(ChronoUnit.MICROS);
        OffsetDateTime at = ts(cutoff);
        String filter = switch (draft.accountAge()) {
            case "under_7_days" -> " AND created_at > (?::timestamptz - interval '168 hours')";
            case "days_7_to_29" -> " AND created_at <= (?::timestamptz - interval '168 hours')"
                    + " AND created_at > (?::timestamptz - interval '720 hours')";
            case "at_least_30_days" -> " AND created_at <= (?::timestamptz - interval '720 hours')";
            default -> "";
        };
        var args = new java.util.ArrayList<>(java.util.Arrays.asList(at, draft.planCode(), draft.planCode()));
        if (!filter.isEmpty()) args.add(at);
        if ("days_7_to_29".equals(draft.accountAge())) args.add(at);
        long count = db.queryForObject("""
                SELECT count(*) FROM iqra.accounts WHERE identity_observed AND deleted_at IS NULL
                  AND state IN ('active', 'throttled') AND created_at <= ?
                  AND (?::text IS NULL OR plan_code = ?)
                """ + filter, Long.class, args.toArray());
        return new Audience(revision, cutoff, count, false);
    }

    private void checkPlan(String code) {
        if (code == null) return;
        if (!Boolean.TRUE.equals(db.queryForObject("SELECT EXISTS(SELECT FROM iqra.plans WHERE code = ?)",
                Boolean.class, code))) throw new CampaignInput.Invalid();
    }

    private Draft load(UUID id, boolean lock) {
        return db.query("SELECT * FROM iqra.campaign_drafts WHERE id = ?" + (lock ? " FOR UPDATE" : ""),
                (row, index) -> row(row), id).stream().findFirst().orElseThrow(CampaignInput.Missing::new);
    }

    private static Draft row(java.sql.ResultSet row) throws java.sql.SQLException {
        return new Draft(row.getObject("id", UUID.class), row.getLong("revision"),
                row.getObject("updated_at", OffsetDateTime.class).toInstant(), row.getString("title_ar"),
                row.getString("body_ar"), row.getString("title_en"), row.getString("body_en"), row.getString("channel"),
                row.getString("plan_code"), row.getString("account_age"), row.getString("destination"));
    }

    private static Draft draft(UUID id, long revision, Instant at, CampaignInput input) {
        return new Draft(id, revision, at, input.titleAr(), input.bodyAr(), input.titleEn(), input.bodyEn(),
                input.channel(), input.planCode(), input.accountAge(), input.destination());
    }

    private static OffsetDateTime ts(Instant at) {
        return at.atOffset(ZoneOffset.UTC);
    }

    private String createHash(CampaignInput input) {
        try {
            byte[] payload = json.valueToTree(input).toString().getBytes(StandardCharsets.UTF_8);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(payload));
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException("SHA-256 unavailable", failure);
        }
    }

    private void audit(String actor, UUID id, String action, long revision) {
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, after)
                VALUES (?, ?, ?, 'campaign_draft', ?, 'Edit campaign draft', jsonb_build_object('revision', ?::bigint))
                """, UUID.randomUUID(), actor, action, id.toString(), revision);
    }
}
