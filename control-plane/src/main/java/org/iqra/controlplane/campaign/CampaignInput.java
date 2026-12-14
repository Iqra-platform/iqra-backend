package org.iqra.controlplane.campaign;

import java.text.Normalizer;
import java.util.Set;

record CampaignInput(String titleAr, String bodyAr, String titleEn, String bodyEn,
                     String channel, String planCode, String accountAge, String destination, Long revision) {
    CampaignInput normalized() {
        requireChoice(channel, Set.of("in_app", "push", "both"));
        requireChoice(accountAge, Set.of("all", "under_7_days", "days_7_to_29", "at_least_30_days"));
        requireChoice(destination, Set.of("library", "badges", "support"));
        if (planCode != null && !planCode.matches("[a-z][a-z0-9_]{1,39}")) throw new Invalid();
        return new CampaignInput(text(titleAr, 60, false), text(bodyAr, 240, true), text(titleEn, 60, false),
                text(bodyEn, 240, true), channel, planCode, accountAge, destination, revision);
    }

    private static void requireChoice(String value, Set<String> options) {
        if (value == null || !options.contains(value)) throw new Invalid();
    }

    private static String text(String raw, int limit, boolean multiline) {
        if (raw == null || raw.codePoints().anyMatch(cp -> disallowed(cp, multiline))) throw new Invalid();
        String result = Normalizer.normalize(raw.strip(), Normalizer.Form.NFC);
        if (result.isBlank() || result.codePointCount(0, result.length()) > limit) throw new Invalid();
        return result;
    }

    private static boolean disallowed(int cp, boolean multiline) {
        if (Character.getType(cp) == Character.SURROGATE) return true;
        if (!multiline && (cp == 0x2028 || cp == 0x2029)) return true;
        return Character.isISOControl(cp) && (!multiline || (cp != '\r' && cp != '\n' && cp != '\t'));
    }

    record Preview(Long revision) {}

    static final class Disabled extends RuntimeException {}
    static final class Invalid extends RuntimeException {}
    static final class Conflict extends RuntimeException {}
    static final class Missing extends RuntimeException {}
}
