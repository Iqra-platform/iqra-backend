package org.iqra.controlplane.support;

import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("service")
class NotificationPreferences {
    private final JdbcTemplate db;
    private final SupportTickets tickets;

    NotificationPreferences(JdbcTemplate db, SupportTickets tickets) {
        this.db = db;
        this.tickets = tickets;
    }

    record View(boolean newsEnabled, long revision) {}

    @Transactional
    public View read(SupportInput.Reader reader) {
        tickets.lockAccount(reader);
        return current(reader);
    }

    @Transactional
    public void write(SupportInput.Reader reader, boolean enabled, String locale, long revision) {
        tickets.lockAccount(reader);
        if (current(reader).revision() != revision || revision >= 9_007_199_254_740_991L) {
            throw new SupportException(409, "notification_preferences_conflict");
        }
        db.update("""
                INSERT INTO iqra.notification_preferences(account_id, news_enabled, locale, revision) VALUES (?, ?, ?, ?)
                ON CONFLICT (account_id) DO UPDATE SET news_enabled = excluded.news_enabled,
                  locale = excluded.locale, revision = excluded.revision
                """, reader.id(), enabled, locale, revision + 1);
    }

    private View current(SupportInput.Reader reader) {
        return db.query("SELECT news_enabled, revision FROM iqra.notification_preferences WHERE account_id = ?",
                (row, index) -> new View(row.getBoolean("news_enabled"), row.getLong("revision")), reader.id())
                .stream().findFirst().orElse(new View(false, 1));
    }
}
