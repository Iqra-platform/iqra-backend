package org.iqra.controlplane.campaign;

import java.time.Clock;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class CampaignDelivery {
    private static final int HARD_MAX_RECIPIENTS = 200;
    private final JdbcTemplate db;
    private final CampaignDrafts drafts;
    private final boolean enabled;
    private final int maxRecipients;
    private final Clock clock = Clock.systemUTC();

    CampaignDelivery(JdbcTemplate db, CampaignDrafts drafts,
                     @Value("${iqra.campaign.in-app-delivery-enabled:false}") boolean enabled,
                     @Value("${iqra.campaign.max-in-app-recipients:200}") int maxRecipients) {
        if (maxRecipients < 1 || maxRecipients > HARD_MAX_RECIPIENTS) {
            throw new IllegalArgumentException("Campaign audience limit must be between 1 and 200");
        }
        this.db = db;
        this.drafts = drafts;
        this.enabled = enabled;
        this.maxRecipients = maxRecipients;
    }

    record Preview(long revision, Instant cutoff, long matchingAccounts, boolean deliveryEstimateAvailable,
                   UUID confirmation, long eligibleAccounts, boolean withinLimit) {}
    record Result(int deliveredAccounts) {}
    private record Candidate(UUID accountId, long eligibleAccounts) {}
    private record Prepared(UUID id, long revision, String actor, OffsetDateTime cutoff, Instant expiresAt) {}
    private record Receipt(UUID confirmation, long revision, String actor, boolean confirmAll, int count) {}
    private record Filter(String predicate, List<Object> parameters) {}

    @Transactional
    public Preview preview(UUID id, long revision, String actor) {
        var draft = drafts.load(id, true);
        if (draft.revision() != revision) throw new CampaignInput.Conflict();
        Instant cutoff = clock.instant().truncatedTo(ChronoUnit.MICROS);
        Filter filter = filter(draft, ts(cutoff));
        long matching = db.queryForObject("SELECT count(*) FROM iqra.accounts a WHERE " + filter.predicate(),
                Long.class, filter.parameters().toArray());
        db.update("DELETE FROM iqra.campaign_previews WHERE campaign_id = ?", id);
        db.update("""
                DELETE FROM iqra.campaign_previews WHERE id IN (
                    SELECT id FROM iqra.campaign_previews WHERE expires_at <= ?
                    ORDER BY expires_at, id LIMIT 20)
                """, ts(cutoff));
        if (!draft.channel().equals("in_app") || receipt(id) != null) {
            return new Preview(revision, cutoff, matching, false, null, 0, true);
        }
        var candidates = db.query("""
                SELECT a.id, count(*) OVER () AS eligible FROM iqra.accounts a
                JOIN iqra.notification_preferences p ON p.account_id = a.id
                WHERE p.news_enabled AND
                """ + filter.predicate() + " ORDER BY a.id LIMIT " + maxRecipients,
                (row, index) -> new Candidate(row.getObject("id", UUID.class), row.getLong("eligible")),
                filter.parameters().toArray());
        long eligible = candidates.isEmpty() ? 0 : candidates.getFirst().eligibleAccounts();
        if (!enabled || eligible == 0 || eligible > maxRecipients) {
            return new Preview(revision, cutoff, matching, false, null, eligible, eligible <= maxRecipients);
        }
        UUID confirmation = UUID.randomUUID();
        db.update("""
                INSERT INTO iqra.campaign_previews(id, campaign_id, revision, actor, cutoff, expires_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """, confirmation, id, revision, actor, ts(cutoff), ts(cutoff.plusSeconds(300)));
        db.batchUpdate("INSERT INTO iqra.campaign_preview_accounts(preview_id, account_id) VALUES (?, ?)",
                candidates.stream().map(candidate -> new Object[] { confirmation, candidate.accountId() }).toList());
        return new Preview(revision, cutoff, matching, false, confirmation, candidates.size(), true);
    }

    @Transactional
    public Result send(UUID id, long revision, UUID confirmation, boolean confirmAll, String actor) {
        if (!enabled) throw new CampaignInput.Disabled();
        var draft = drafts.load(id, true);
        Receipt existing = receipt(id);
        if (existing != null) {
            if (existing.revision() != revision || !existing.actor().equals(actor)
                    || !existing.confirmation().equals(confirmation) || existing.confirmAll() != confirmAll) {
                throw new CampaignInput.Conflict();
            }
            return new Result(existing.count());
        }
        if (draft.revision() != revision || !draft.channel().equals("in_app")) throw new CampaignInput.Conflict();
        if (draft.planCode() == null && draft.accountAge().equals("all") && !confirmAll) throw new CampaignInput.Invalid();

        var prepared = db.query("""
                SELECT id, revision, actor, cutoff, expires_at FROM iqra.campaign_previews WHERE campaign_id = ?
                """, (row, index) -> new Prepared(row.getObject("id", UUID.class), row.getLong("revision"),
                row.getString("actor"), row.getObject("cutoff", OffsetDateTime.class),
                row.getObject("expires_at", OffsetDateTime.class).toInstant()), id).stream()
                .findFirst().orElseThrow(CampaignInput.Conflict::new);
        if (!confirmation.equals(prepared.id()) || prepared.revision() != revision || !actor.equals(prepared.actor())
                || !prepared.expiresAt().isAfter(clock.instant())) throw new CampaignInput.Conflict();

        // The same account lock also protects preferences, cutoff reads and account deletion.
        db.queryForList("""
                SELECT a.id FROM iqra.accounts a JOIN iqra.campaign_preview_accounts p ON p.account_id = a.id
                WHERE p.preview_id = ? ORDER BY a.id FOR UPDATE OF a
                """, UUID.class, confirmation);
        Instant now = clock.instant();
        if (!prepared.expiresAt().isAfter(now)) throw new CampaignInput.Conflict();
        Filter filter = filter(draft, prepared.cutoff());
        var args = new ArrayList<Object>();
        args.add(confirmation);
        args.addAll(filter.parameters());
        var recipients = db.queryForList("""
                SELECT a.id FROM iqra.accounts a
                JOIN iqra.campaign_preview_accounts snapshot ON snapshot.account_id = a.id
                JOIN iqra.notification_preferences p ON p.account_id = a.id
                WHERE snapshot.preview_id = ? AND p.news_enabled AND
                """ + filter.predicate(), UUID.class, args.toArray());
        if (recipients.isEmpty() || recipients.size() > maxRecipients) throw new CampaignInput.Conflict();

        db.update("""
                INSERT INTO iqra.campaign_dispatches(campaign_id, confirmation, revision, actor, confirm_all,
                    delivered_accounts, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                """, id, confirmation, revision, actor, confirmAll, recipients.size(), ts(now));
        db.batchUpdate("INSERT INTO iqra.campaign_inbox(id, account_id, campaign_id, created_at) VALUES (?, ?, ?, ?)",
                recipients.stream().map(account -> new Object[] {UUID.randomUUID(), account, id, ts(now)}).toList());
        db.update("DELETE FROM iqra.campaign_previews WHERE id = ?", confirmation);
        db.update("""
                INSERT INTO iqra.audit_log(id, actor, action, target_type, target_id, reason, after)
                VALUES (?, ?, 'campaign.sent', 'campaign_draft', ?, 'Confirmed in-app campaign',
                    jsonb_build_object('revision', ?::bigint, 'deliveredAccounts', ?::integer))
                """, UUID.randomUUID(), actor, id.toString(), revision, recipients.size());
        return new Result(recipients.size());
    }

    private Receipt receipt(UUID id) {
        return db.query("""
                SELECT confirmation, revision, actor, confirm_all, delivered_accounts FROM iqra.campaign_dispatches
                WHERE campaign_id = ?
                """, (row, index) -> new Receipt(row.getObject("confirmation", UUID.class), row.getLong("revision"),
                row.getString("actor"), row.getBoolean("confirm_all"), row.getInt("delivered_accounts")), id)
                .stream().findFirst().orElse(null);
    }

    private static Filter filter(CampaignDrafts.Draft draft, OffsetDateTime at) {
        var args = new ArrayList<Object>();
        args.add(at);
        var predicate = new StringBuilder("""
                a.identity_observed AND a.deleted_at IS NULL AND a.state IN ('active', 'throttled') AND a.created_at <= ?
                """);
        if (draft.planCode() != null) {
            predicate.append(" AND a.plan_code = ?");
            args.add(draft.planCode());
        }
        switch (Objects.requireNonNull(draft.accountAge())) {
            case "under_7_days" -> {
                predicate.append(" AND a.created_at > (?::timestamptz - interval '168 hours')");
                args.add(at);
            }
            case "days_7_to_29" -> {
                predicate.append(" AND a.created_at <= (?::timestamptz - interval '168 hours')")
                        .append(" AND a.created_at > (?::timestamptz - interval '720 hours')");
                args.add(at);
                args.add(at);
            }
            case "at_least_30_days" -> {
                predicate.append(" AND a.created_at <= (?::timestamptz - interval '720 hours')");
                args.add(at);
            }
            case "all" -> { }
            default -> throw new CampaignInput.Invalid();
        }
        return new Filter(predicate.toString(), args);
    }

    private static OffsetDateTime ts(Instant at) {
        return at.atOffset(ZoneOffset.UTC);
    }
}
