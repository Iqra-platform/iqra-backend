package org.iqra.controlplane.support;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.text.Normalizer;
import java.util.Set;
import java.util.UUID;

final class SupportInput {
    private static final Set<String> CLASSES = Set.of("phone", "tablet", "desktop", "unknown");
    private static final Set<String> PLATFORMS = Set.of("android", "web", "unknown");

    record Reader(UUID id, String routingKey) {}
    record Create(String key, String kind, String subject, String body, String steps, String diagnostics) {}
    record FollowUp(String key, UUID id, long revision, String body) {}

    static Reader reader(ObjectNode entity) {
        fields(entity, "accountId", "rk", "input");
        return new Reader(id(entity, "accountId"), plain(entity, "rk", 128, false, true));
    }

    static Create create(ObjectNode input) {
        fields(input, "key", "kind", "subject", "body", "steps", "diagnostics");
        String kind = literal(input, "kind", Set.of("idea", "bug"));
        String diagnostics = null;
        String steps = null;
        if (kind.equals("idea")) {
            if (input.has("steps") || input.has("diagnostics")) throw invalid();
        } else {
            steps = plain(input, "steps", 1000, true, false);
            ObjectNode diag = object(input.path("diagnostics"));
            fields(diag, "appVersion", "deviceClass", "platform", "osVersion");
            String appVersion = version(diag, "appVersion");
            String deviceClass = literal(diag, "deviceClass", CLASSES);
            String platform = literal(diag, "platform", PLATFORMS);
            String osVersion = version(diag, "osVersion");
            // Build a canonical object after validating the allowed alphabets.
            diagnostics = diag.objectNode().put("appVersion", appVersion).put("deviceClass", deviceClass)
                    .put("platform", platform).put("osVersion", osVersion).toString();
        }
        return new Create(key(input), kind, plain(input, "subject", 80, false, true),
                plain(input, "body", 2000, false, false), steps, diagnostics);
    }

    static FollowUp followUp(ObjectNode input) {
        fields(input, "key", "id", "revision", "body");
        return new FollowUp(key(input), id(input, "id"), revision(input), plain(input, "body", 2000, false, false));
    }

    static String key(ObjectNode input) {
        String key = plain(input, "key", 128, false, true);
        if (!key.matches("[A-Za-z0-9_-]{1,128}")) throw invalid();
        return key;
    }

    static long revision(ObjectNode input) {
        var value = input.path("revision");
        if (!value.isIntegralNumber() || !value.canConvertToLong() || value.longValue() < 1) throw invalid();
        return value.longValue();
    }

    static UUID id(ObjectNode input, String field) {
        String value = plain(input, field, 36, false, true);
        try {
            UUID id = UUID.fromString(value);
            if (id.toString().equalsIgnoreCase(value)) return id;
        } catch (IllegalArgumentException ignored) {
            // Malformed reference.
        }
        throw invalid();
    }

    static String version(ObjectNode input, String field) {
        String value = plain(input, field, 32, false, true);
        if (!value.matches("unknown|[0-9][0-9A-Za-z.+_-]*")) throw invalid();
        return value;
    }

    static String literal(ObjectNode input, String field, Set<String> options) {
        String value = plain(input, field, 32, false, true);
        if (!options.contains(value)) throw invalid();
        return value;
    }

    static String plain(ObjectNode input, String field, int max, boolean optional, boolean singleLine) {
        JsonNode raw = input.path(field);
        if (optional && raw.isMissingNode()) return null;
        if (!raw.isTextual()) throw invalid();
        String text = raw.textValue();
        if (text.codePoints().anyMatch(cp -> invalidCharacter(cp, singleLine))) throw invalid();
        String value = Normalizer.normalize(text.strip(), Normalizer.Form.NFC);
        if (value.codePointCount(0, value.length()) > max || !optional && value.isBlank()) throw invalid();
        return value.isEmpty() ? null : value;
    }

    private static boolean invalidCharacter(int cp, boolean singleLine) {
        if (Character.getType(cp) == Character.SURROGATE) return true;
        if (singleLine && (cp == 0x2028 || cp == 0x2029)) return true;
        return Character.isISOControl(cp) && (singleLine || cp != '\n' && cp != '\r' && cp != '\t');
    }

    static ObjectNode object(JsonNode value) {
        if (value instanceof ObjectNode object) return object;
        throw invalid();
    }

    static void fields(ObjectNode input, String... names) {
        var permitted = Set.of(names);
        input.fieldNames().forEachRemaining(field -> {
            if (!permitted.contains(field)) throw invalid();
        });
    }

    static SupportException invalid() {
        return new SupportException(422, "invalid_support_request");
    }
}
