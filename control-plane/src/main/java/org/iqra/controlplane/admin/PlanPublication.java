package org.iqra.controlplane.admin;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.Normalizer;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

final class PlanPublication {
    private static final int MAX_DYNAMIC = 16;
    private static final int MAX_REVISION_BYTES = 32_768;
    private static final long MAX_REVISION = 9_007_199_254_740_991L;
    private static final Set<String> BASE = Set.of("free", "subscriber");
    private static final Set<String> RESERVED = Set.of("all", "constructor", "prototype", "tostring",
            "valueof", "hasownproperty", "isprototypeof", "propertyisenumerable", "tolocalestring");

    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final ControlPatch patch;

    record Change(String action, String code, ObjectNode input, long revision, String reason, String digest) {}
    record Modification(ObjectNode settings, ObjectNode mutation, ObjectNode previousTier) {}
    record Plan(String nameAr, String nameEn, boolean active, boolean archived) {}
    static final class PlanConflict extends RuntimeException {}
    static final class PlanMissing extends RuntimeException {}

    PlanPublication(JdbcTemplate db, ObjectMapper json, ControlPatch patch) {
        this.db = db;
        this.json = json.copy().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        this.patch = patch;
    }

    static UUID operationId(String actor, String key) {
        if (key == null || !key.matches("[A-Za-z0-9_-]{1,128}")) throw new ControlPatch.InvalidPatch();
        return UUID.nameUUIDFromBytes(("plan-catalog\n" + actor + "\n" + key).getBytes(StandardCharsets.UTF_8));
    }

    Change parse(String action, String pathCode, byte[] raw) {
        if (raw.length > MAX_REVISION_BYTES) throw invalid();
        ObjectNode input;
        try {
            if (!(json.readTree(raw) instanceof ObjectNode object)) throw invalid();
            input = object;
        } catch (IOException e) {
            throw invalid();
        }
        String code = action.equals("create") ? input.path("code").textValue() : pathCode;
        if (!validCode(code)) throw invalid();
        var revision = input.path("revision");
        if (!revision.isIntegralNumber() || !revision.canConvertToLong()
                || revision.longValue() < 0 || revision.longValue() >= MAX_REVISION) throw invalid();
        String reason = input.path("reason").textValue();
        if (reason == null || reason.isBlank() || reason.length() > 2000) throw invalid();
        Set<String> fields = switch (action) {
            case "create" -> Set.of("revision", "reason", "code", "nameAr", "nameEn", "templateCode");
            case "edit" -> input.has("active") ? Set.of("revision", "reason", "active")
                    : Set.of("revision", "reason", "nameAr", "nameEn");
            case "limits" -> Set.of("revision", "reason", "limits");
            case "archive" -> Set.of("revision", "reason", "confirmed");
            default -> throw invalid();
        };
        input.fieldNames().forEachRemaining(name -> {
            if (!fields.contains(name)) throw invalid();
        });
        if (input.size() != fields.size()) throw invalid();
        if (fields.contains("nameAr")) {
            input.put("nameAr", name(input.path("nameAr")));
            input.put("nameEn", name(input.path("nameEn")));
        }
        if (action.equals("create") && !validCode(input.path("templateCode").textValue())) throw invalid();
        if (fields.contains("active") && !input.path("active").isBoolean()) throw invalid();
        if (action.equals("archive") && !input.path("confirmed").equals(json.getNodeFactory().booleanNode(true)))
            throw invalid();
        if (action.equals("limits")) patch.validatePlanLimits(object(input.path("limits")));
        String digest = sha256(action + '\n' + code + '\n' + input);
        return new Change(action, code, input, revision.longValue(), reason.strip(), digest);
    }

    Modification stage(ObjectNode current, Change change) {
        String code = change.code();
        var input = change.input();
        var target = patch.withoutRetiredReadingLimits(current).put("planCatalog", true);
        var tierLimits = object(target.path("limits"));
        var previousTier = json.createObjectNode().put("code", code);
        var mutation = json.createObjectNode().put("action", change.action()).put("code", code);
        if (change.action().equals("create")) {
            if (find(code) != null) throw new PlanConflict();
            long count = Objects.requireNonNull(db.queryForObject("""
                    SELECT count(*) FROM iqra.plans WHERE archived_at IS NULL AND code NOT IN ('free','subscriber')
                    """, Long.class));
            if (count >= MAX_DYNAMIC) throw new PlanConflict();
            String templateCode = input.path("templateCode").asText();
            var template = find(templateCode);
            if (template == null || template.archived()) throw new PlanMissing();
            var resolved = BASE.contains(templateCode) ? patch.defaultPlanLimits(templateCode) : json.createObjectNode();
            if (tierLimits.get(templateCode) instanceof ObjectNode overrides) {
                overrides.properties().forEach(entry -> {
                    if (patch.isPlanLimit(entry.getKey())) resolved.set(entry.getKey(), entry.getValue().deepCopy());
                });
            }
            patch.validatePlanLimits(resolved);
            patch.validatePlanOrdering(resolved);
            tierLimits.set(code, resolved);
            setNames(code, mutation, input);
        } else {
            var existing = find(code);
            if (existing == null || existing.archived()) throw new PlanMissing();
            previousTier.put("nameAr", existing.nameAr()).put("nameEn", existing.nameEn())
                    .put("active", existing.active());
            switch (change.action()) {
                case "edit" -> {
                    if (input.has("active")) {
                        boolean active = input.path("active").asBoolean();
                        if (BASE.contains(code) && !active) throw new PlanConflict();
                        mutation.put("active", active);
                    } else {
                        setNames(code, mutation, input);
                    }
                }
                case "limits" -> {
                    var updates = (ObjectNode) input.get("limits");
                    var values = tierLimits.withObjectProperty(code);
                    values.setAll(updates);
                    var merged = BASE.contains(code) ? patch.defaultPlanLimits(code) : json.createObjectNode();
                    values.properties().forEach(entry -> {
                        if (patch.isPlanLimit(entry.getKey())) merged.set(entry.getKey(), entry.getValue().deepCopy());
                    });
                    patch.validatePlanOrdering(merged);
                }
                case "archive" -> {
                    verifyPending(mutation);
                    tierLimits.remove(code);
                }
                default -> throw invalid();
            }
        }
        var wire = target.deepCopy().put("reason", change.reason()).put("controlRevision", change.revision() + 1);
        if (wire.toString().getBytes(StandardCharsets.UTF_8).length > MAX_REVISION_BYTES) throw new PlanConflict();
        return new Modification(target, mutation, previousTier);
    }

    private void setNames(String code, ObjectNode mutation, ObjectNode input) {
        String ar = input.path("nameAr").asText();
        String en = input.path("nameEn").asText();
        boolean duplicate = db.query("""
                SELECT coalesce(name_ar,name), coalesce(name_en,name)
                FROM iqra.plans WHERE archived_at IS NULL AND code<>?
                """, (row, index) -> sameName(row.getString(1), ar) || sameName(row.getString(2), en), code)
                .contains(Boolean.TRUE);
        if (duplicate) throw new PlanConflict();
        mutation.put("nameAr", ar).put("nameEn", en);
    }

    private Plan find(String code) {
        return db.query("""
                SELECT coalesce(name_ar,name), coalesce(name_en,name), active, archived_at IS NOT NULL
                FROM iqra.plans WHERE code=?
                """, (row, index) -> new Plan(row.getString(1), row.getString(2),
                row.getBoolean(3), row.getBoolean(4)), code).stream().findFirst().orElse(null);
    }

    void verifyPending(ObjectNode mutation) {
        if (!"archive".equals(mutation.path("action").asText())) return;
        String code = mutation.path("code").asText();
        if (BASE.contains(code)) throw new PlanConflict();
        db.queryForObject("SELECT code FROM iqra.plans WHERE code=? FOR UPDATE", String.class, code);
        boolean blocked = Boolean.TRUE.equals(db.queryForObject("""
                SELECT EXISTS(SELECT FROM iqra.accounts WHERE plan_code=? AND deleted_at IS NULL)
                    OR EXISTS(SELECT FROM iqra.subscriptions WHERE plan_code=?)
                    OR EXISTS(SELECT FROM iqra.campaign_drafts WHERE plan_code=?)
                """, Boolean.class, code, code, code));
        if (blocked) throw new PlanConflict();
    }

    void apply(ObjectNode mutation) {
        String code = mutation.path("code").asText();
        switch (mutation.path("action").asText()) {
            case "create" -> db.update("""
                    INSERT INTO iqra.plans(code,name,name_ar,name_en) VALUES (?,?,?,?)
                    """, code, mutation.path("nameEn").asText(), mutation.path("nameAr").asText(),
                    mutation.path("nameEn").asText());
            case "edit" -> {
                if (mutation.has("active")) {
                    db.update("UPDATE iqra.plans SET active=? WHERE code=?", mutation.path("active").asBoolean(), code);
                } else {
                    db.update("UPDATE iqra.plans SET name=?,name_ar=?,name_en=? WHERE code=?",
                            mutation.path("nameEn").asText(), mutation.path("nameAr").asText(),
                            mutation.path("nameEn").asText(), code);
                }
            }
            case "archive" -> db.update("""
                    UPDATE iqra.plans SET active=false,archived_at=CURRENT_TIMESTAMP WHERE code=?
                    """, code);
            case "limits" -> { /* Effective limits live only in the acknowledged settings. */ }
            default -> throw new IllegalStateException("Unsupported staged catalog change");
        }
    }

    private static boolean validCode(String code) {
        return code != null && code.matches("[a-z][a-z0-9_]{1,39}") && !RESERVED.contains(code);
    }

    private static String name(JsonNode node) {
        if (!node.isTextual()) throw invalid();
        String name = Normalizer.normalize(node.textValue().strip(), Normalizer.Form.NFC);
        if (name.isBlank() || name.codePointCount(0, name.length()) > 40
                || name.codePoints().anyMatch(cp -> Character.isISOControl(cp)
                        || Character.getType(cp) == Character.SURROGATE)) throw invalid();
        return name;
    }

    private static boolean sameName(String first, String second) {
        return Normalizer.normalize(first, Normalizer.Form.NFC).toLowerCase(Locale.ROOT)
                .equals(second.toLowerCase(Locale.ROOT));
    }

    private static ObjectNode object(JsonNode value) {
        if (value instanceof ObjectNode object) return object;
        throw invalid();
    }

    private static String sha256(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static ControlPatch.InvalidPatch invalid() {
        return new ControlPatch.InvalidPatch();
    }
}
